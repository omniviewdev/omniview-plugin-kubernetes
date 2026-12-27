package releases

import (
	"cmp"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Helm writes one sentence for a revision. A person can replace it, and a failure quotes whatever a
// server answered, so only the wording of Helm and Kubernetes themselves is told.
var (
	helmSentence = regexp.MustCompile(`^(?:Install complete|Upgrade complete|Dry run complete|Uninstallation complete|Preparing upgrade|` +
		`Initial install underway|Deletion in progress \(or silently failed\)|Rollback to [0-9]{1,9})$`)
	helmFailure = regexp.MustCompile(`(?s)^(Release|Upgrade|Rollback|Uninstall) "([^"]*)" failed: (.*)$`)
	// What a failure is about, the most telling first.
	failures = []string{
		// What Omniview itself stores of a rollback that it ended.
		"stopped in Omniview", "the connection was closed in Omniview", "marked as failed in Omniview", "a hook failed",
		"context deadline exceeded", "context canceled", "timed out waiting for the condition", "BackoffLimitExceeded", "DeadlineExceeded",
		"another operation (install/upgrade/rollback) is in progress", "cannot re-use a name that is still in use", "has no deployed releases",
		"invalid ownership metadata", "exceeded quota", "admission webhook", "field is immutable", "is forbidden", "already exists",
		"no matches for kind", "failed calling webhook", "connection refused",
		"values don't meet the specifications of the schema", "execution error at", "release: not found",
	}
)

// NoteLabel stands on the record of a revision that a person gave a note in Omniview, with the NoteMark of it. Helm copies the
// labels of a record to the next one, so the label alone says nothing of the text beside it.
const NoteLabel = "omniview.dev/note"

// NoteMark binds the label to one text.
func NoteMark(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:16])
}

var rolledBack = regexp.MustCompile(`(?s)^(Rollback to [0-9]{1,9}): (.*)$`)

// noteIn answers the note of a revision and the sentence of Helm. Whatever else stands there, such as the message of a commit
// that a pipeline passed, can hold a login, and is not told.
func noteIn(text, mark, release string) (note, said string) {
	if mark == "" || NoteMark(text) != mark {
		return "", sentence(text, release)
	}
	if parts := rolledBack.FindStringSubmatch(text); parts != nil {
		said, text = parts[1], parts[2]
	}
	return manifests.Clip(manifests.Plain(text), maxDescription), said
}

func sentence(text string, release string) string {
	text = strings.TrimSpace(text)
	if text == "" || helmSentence.MatchString(text) {
		return text
	}
	failed := helmFailure.FindStringSubmatch(text)
	if failed == nil {
		return manifests.Withheld
	}
	out := failed[1] + " failed: "
	if failed[2] == release {
		out = failed[1] + ` "` + release + `" failed: `
	}
	return out + cmp.Or(waited(failed[3]), ended(Failure(failed[3])))
}

// Helm writes one line for each object that a wait gave up on. Kinds and names are told, and nothing of the message.
var unready = regexp.MustCompile(`resource ([A-Z][A-Za-z0-9]{0,62})/[a-z0-9.-]{0,253}/([a-z0-9][a-z0-9.:-]{0,252}) not ready\. status: ([A-Za-z]{1,20})\b`)

const maxWaited = 4

// waited says what a wait gave up on, or nothing when Helm does not name it.
func waited(text string) string {
	var open, broken []string
	for _, found := range unready.FindAllStringSubmatch(text, -1) {
		if what := found[1] + " " + found[2]; found[3] == "Failed" {
			broken = append(broken, what)
		} else {
			open = append(open, what)
		}
	}
	list := func(names []string) string {
		if more := len(names) - maxWaited; more > 0 {
			return strings.Join(names[:maxWaited], ", ") + " and " + strconv.Itoa(more) + " more"
		}
		return strings.Join(names, ", ")
	}
	switch {
	case len(broken) != 0:
		return list(broken) + " failed"
	case len(open) == 0:
		return ""
	case strings.Contains(text, "context canceled"):
		return "stopped before it was ready: " + list(open)
	}
	return "not ready in time: " + list(open)
}

// ended says in plain words that a wait was over.
func ended(text string) string {
	for _, known := range []string{"context deadline exceeded", "timed out waiting for the condition"} {
		if rest, ok := strings.CutPrefix(text, known); ok {
			return "timed out" + rest
		}
	}
	return text
}

// Failure tells what an error of Helm or of a server is about, in words that it always uses, and nothing else of it.
func Failure(text string) string {
	for _, known := range failures {
		if text == known {
			return known
		}
		if strings.Contains(text, known) {
			return known + ". " + manifests.Withheld
		}
	}
	return manifests.Withheld
}

const (
	maxNoteLines = 500
	hole         = "\x00"
)

var templateAction = regexp.MustCompile(`(?s)\{\{.*?\}\}`)

// Notes masks notes that no record has yet. template is the text of their NOTES.txt.
func Notes(rendered string, template []byte) string {
	type file struct {
		Name string `json:"name"`
		Data []byte `json:"data"`
	}
	body, err := json.Marshal(map[string]any{"chart": map[string]any{"templates": []file{{"templates/NOTES.txt", template}}}})
	if err != nil {
		return ""
	}
	text, _ := notes(manifests.Clip(rendered, maxNotes), body)
	return text
}

// notes answers the release notes as far as the chart wrote them. Every told character comes from the
// template that is stored with the release, never from its rendering: what an action put in is hidden.
func notes(rendered string, body []byte) (text string, hidden int) {
	if rendered = manifests.Plain(rendered); strings.TrimSpace(rendered) == "" {
		return "", 0
	}
	var chart struct {
		Chart struct {
			Templates []struct{ Name, Data string }
		}
	}
	_ = json.Unmarshal(body, &chart) // Without its template nothing of the notes is told.
	var lines []string
	for _, template := range chart.Chart.Templates {
		if path.Base(template.Name) != "NOTES.txt" || len(template.Data) > 4*maxNotes {
			continue
		}
		source, err := base64.StdEncoding.DecodeString(template.Data)
		if err == nil {
			literal := templateAction.ReplaceAllString(manifests.Plain(string(source)), hole)
			lines = append(lines, strings.Split(literal, "\n")...)
		}
		break
	}
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	// A line that starts with an action can match any line by its end, so it would tell how a value ends.
	lines = slices.DeleteFunc(lines, func(line string) bool { return line == "" || strings.HasPrefix(line, hole) })
	lines = lines[:min(len(lines), maxNoteLines)]
	// The line with the most text of its own explains a rendered one best.
	slices.SortStableFunc(lines, func(a, b string) int {
		return len(strings.ReplaceAll(b, hole, "")) - len(strings.ReplaceAll(a, hole, ""))
	})
	var out []string
	told, last := false, -1 // where a run of hidden lines is, which is told once: its length is that of a value
	for i, line := range strings.Split(rendered, "\n") {
		if line = strings.TrimSpace(line); line == "" {
			out = append(out, "")
			continue
		}
		at := -1
		if i < maxNoteLines {
			at = slices.IndexFunc(lines, func(template string) bool { return renders(template, line) })
		}
		if at < 0 {
			if last >= 0 {
				out = out[:last+1]
				continue
			}
			hidden++
			last = len(out)
			out = append(out, manifests.HiddenText)
			continue
		}
		told, last = true, -1
		hidden += strings.Count(lines[at], hole)
		out = append(out, strings.ReplaceAll(lines[at], hole, manifests.HiddenText))
	}
	if !told {
		return manifests.Withheld, hidden
	}
	return strings.TrimSpace(strings.Join(out, "\n")), hidden
}

// renders says that a line is a template line with something, or nothing, in each hole.
func renders(template, line string) bool {
	parts := strings.Split(template, hole)
	rest, ok := strings.CutPrefix(line, parts[0])
	if !ok || len(parts) == 1 {
		return ok && rest == ""
	}
	last := parts[len(parts)-1]
	if rest, ok = strings.CutSuffix(rest, last); !ok {
		return false
	}
	for _, part := range parts[1 : len(parts)-1] {
		if _, rest, ok = strings.Cut(rest, part); !ok {
			return false
		}
	}
	return true
}
