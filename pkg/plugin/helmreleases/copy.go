package helmreleases

import (
	"context"
	"slices"
	"strconv"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/operate"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

// copyAction says which values of a release go into a new one, before anything is planned.
const copyAction = "helm.release.copy.plan"

// copied is a release that a new one is made after.
type copied struct {
	*operate.Arranged
	source operate.CopySource
	from   releases.Release
	uid    string
}

func (c copied) answer() map[string]any {
	out := c.Answer()
	out["from"] = map[string]any{"namespace": c.source.Namespace, "name": c.source.Name, "revision": int64(c.from.Revision), "chart": c.from.Chart, "chartVersion": c.from.ChartVersion, "status": c.from.Status, "uid": c.uid}
	return out
}

// asksCopy says that an input is about a copy, also where it lacks the ticket.
func asksCopy(given map[string]any) bool {
	return slices.ContainsFunc([]string{"copy", "leave", "leaveUnnamed"}, func(name string) bool { _, there := given[name]; return there })
}

// copyOf reads the release of a ticket through the connection that lent it, and sorts its values. asked has the chart of the new
// release and what was typed.
func (c *Client) copyOf(ctx context.Context, connection string, given map[string]any, asked operate.Upgrade) (copied, error) {
	ticket, _ := given["copy"].(string)
	if ticket == "" { // Without one it would be an install that says nothing of a copy.
		return copied{}, &resource.ResourceOperationError{Code: "INVALID_INPUT", Message: "Choose the release to copy.", Fields: map[string]string{"/copy": "Choose the release to copy."}}
	}
	var original releases.Original
	it, err := c.borrow(ctx, borrower{connection: connection}, ticket, func(theirs, _ context.Context, one releases.One) (err error) {
		if original, err = one.Original(theirs); err != nil {
			return &releases.OtherError{Err: err}
		}
		return nil
	})
	if err != nil {
		return copied{}, err
	}
	if original.Problem != "" {
		return copied{}, resource.NewError("UNSUPPORTED", original.Problem)
	}
	ask := operate.Copy{Values: original.Values, Secrets: original.Secrets}
	ask.LeaveUnnamed, _ = given["leaveUnnamed"].(bool)
	names, _ := given["leave"].([]any)
	for _, name := range names {
		if text, _ := name.(string); text != "" {
			ask.Leave = append(ask.Leave, text)
		}
	}
	arranged, err := operate.ArrangeCopy(ctx, c.from, asked, ask)
	return copied{arranged, operate.CopySource{Connection: it.from, Namespace: it.what.Key.Namespace, Name: it.what.Key.Name}, original.Row, original.UID}, err
}

// decided refuses a copy with values that wait for a person.
func (c copied) decided() error {
	if c.Open == 0 {
		return nil
	}
	text := "1 value is open."
	if c.Open != 1 {
		text = strconv.Itoa(c.Open) + " values are open."
	}
	return &resource.ResourceOperationError{Code: "INVALID_INPUT", Message: text, Fields: map[string]string{"/leave": text}}
}

// sameChart says that the plan used the package whose names the values were judged by.
func (c copied) sameChart(plan map[string]any) error {
	if chart, _ := plan["chart"].(map[string]any); chart != nil && chart["digest"] != "" && chart["digest"] != c.Digest {
		return resource.NewError("CONFLICT", "The package of the chart changed while the install was planned. Try again.")
	}
	return nil
}
