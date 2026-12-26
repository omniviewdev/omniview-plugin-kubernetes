package operate

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v4/pkg/chart/v2/loader"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/copying"
)

// toCopy has the process say which values of a release go into a new one of a chart. Nothing is rendered.
const toCopy = "copy"

// maxCopied is how many places a person can look through.
const maxCopied = 2000

// Copy is a release that a new one is made after, and what a person decided about its values.
type Copy struct {
	Values json.RawMessage
	// Secrets are the texts of the Secrets of the release.
	Secrets []string
	// Leave names places that stay behind: those that are left out are decided by it, and those that go over do not.
	Leave []string
	// LeaveUnnamed decides about the values whose names are not told.
	LeaveUnnamed bool
}

// Arranged is what becomes of the values of a release in a new one.
type Arranged struct {
	Copied, Left []arranged
	Unnamed      int
	// Open is how many of those that were left out wait for a person.
	Open int
	// Merged are the values of the new release, as JSON: those that go over with those that were typed on top.
	Merged string
	// Emptied are the places that a person left empty, and where the release has a value.
	Emptied [][]string
	// Digest is that of the package whose names these are.
	Digest string
	// UnnamedDecided says that a person left out what has no name.
	UnnamedDecided bool
}

type arranged struct {
	Path, Why, Decided string
	Entries            int
}

const (
	decidedTyped   = "typed"
	decidedDefault = "default"
	decidedEmpty   = "empty"
)

func (a *Arranged) Answer() map[string]any {
	list := func(from []arranged) []any {
		out := make([]any, len(from))
		for i, v := range from {
			out[i] = map[string]any{"path": v.Path, "why": v.Why, "decided": v.Decided, "entries": int64(v.Entries)}
		}
		return out
	}
	return map[string]any{"copied": list(a.Copied), "left": list(a.Left), "unnamed": int64(a.Unnamed), "unnamedDecided": a.UnnamedDecided, "open": int64(a.Open)}
}

// ArrangeCopy fetches the chart of a new release and says which values of another one go into it. It asks no cluster.
func ArrangeCopy(ctx context.Context, charts host.Charts, asked Upgrade, c Copy) (*Arranged, error) {
	if asked.Source.Kind == FromRelease {
		return nil, invalid("source", "Choose where the chart comes from: a repository or a registry.")
	}
	if err := asked.valid(); err != nil {
		return nil, err
	}
	w := &work{ctx: ctx, op: installs, upgrade: &upgrade{Upgrade: asked, charts: charts}}
	data, ok, err := w.fetch()
	if err != nil {
		return nil, err
	}
	if !ok {
		at := slices.IndexFunc(w.checks, func(c check) bool { return c.state == fail })
		return nil, sdk.NewError("CONFLICT", w.checks[at].text)
	}
	out, err := alone(ctx, &task{Do: toCopy, Package: data, Source: asked.Source, Values: asked.Values, Copy: &c})
	if err != nil {
		return nil, err
	}
	out.Arranged.Digest = w.upgrade.chart.digest
	return out.Arranged, nil
}

func (m *maker) copies() {
	made := m.unpack()
	if made == nil {
		return
	}
	if text := tooLargeToOpen(made); text != "" {
		m.say(check{id: "limits", state: fail, text: text})
		return
	}
	typed, err := loader.LoadValues(strings.NewReader(m.task.Values))
	if err != nil {
		m.say(check{id: "values", state: fail, text: "The values are no valid YAML."})
		return
	}
	given := map[string]any{}
	if len(m.Copy.Values) != 0 {
		decoder := json.NewDecoder(bytes.NewReader(m.Copy.Values))
		decoder.UseNumber()
		if decoder.Decode(&given) != nil {
			m.say(check{id: "values", state: fail, text: "The values of the release cannot be read."})
			return
		}
	}
	if entries(given) > maxEntries {
		m.say(check{id: "limits", state: fail, text: "The values have more than " + strconv.Itoa(maxEntries) + " entries."})
		return
	}
	sorted := copying.Sort(given, defaultsOf(made), m.Copy.Secrets)
	if len(sorted.Copied)+len(sorted.Left) > maxCopied {
		m.say(check{id: "limits", state: fail, text: "The release has more than " + strconv.Itoa(maxCopied) + " values of its own. Use the Helm client."})
		return
	}
	out := &Arranged{Unnamed: sorted.Unnamed, UnnamedDecided: m.Copy.LeaveUnnamed, Emptied: emptiedIn(typed, given)}
	decided := func(v copying.Value) string {
		if by := typedAt(typed, v.Path); by != "" {
			return by
		}
		if slices.Contains(m.Copy.Leave, v.Told()) {
			return decidedDefault
		}
		return ""
	}
	for _, v := range sorted.Copied {
		it := arranged{Path: v.Told(), Decided: decided(v), Entries: v.Entries}
		if it.Decided == decidedDefault {
			drop(sorted.Values, v.Path)
		}
		out.Copied = append(out.Copied, it)
	}
	for _, v := range sorted.Left {
		it := arranged{Path: v.Told(), Why: v.Why, Decided: decided(v), Entries: v.Entries}
		if it.Decided == "" {
			out.Open++
		}
		out.Left = append(out.Left, it)
	}
	if out.Unnamed != 0 && !out.UnnamedDecided {
		out.Open++
	}
	merged, err := json.Marshal(over(typed, sorted.Values))
	if err != nil {
		m.say(check{id: "values", state: fail, text: "The values cannot be written."})
		return
	}
	out.Merged = string(merged)
	m.Arranged = out
}

// typedAt says what a person wrote at a place, or over all of it: a value, nothing, or no word of it.
func typedAt(typed map[string]any, path []string) string {
	for i := range path {
		value, ok := typed[path[i]]
		if !ok {
			return ""
		}
		if value == nil {
			return decidedEmpty
		}
		if typed, ok = value.(map[string]any); !ok {
			return decidedTyped
		}
	}
	return decidedTyped
}

// emptiedIn finds the places that were left empty and had a value.
func emptiedIn(typed, given map[string]any) (out [][]string) {
	for joined, value := range leavesOf(typed) {
		path := strings.Split(joined, "\x00")
		if had, _ := at(given, path); value == nil && !isBlank(had) {
			out = append(out, path)
		}
	}
	return out
}

func drop(values map[string]any, path []string) {
	for _, name := range path[:len(path)-1] {
		values, _ = values[name].(map[string]any)
	}
	delete(values, path[len(path)-1])
}

// over lays what was typed over what is copied. Unlike Helm's own merge it keeps a null, which takes a default away.
func over(typed, copied map[string]any) map[string]any {
	for name, value := range typed {
		inner, isGroup := value.(map[string]any)
		below, both := copied[name].(map[string]any)
		if isGroup && both {
			copied[name] = over(inner, below)
		} else {
			copied[name] = value
		}
	}
	return copied
}
