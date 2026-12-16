package facts

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

var statusParity = flag.Bool("status-parity", false, "run the TypeScript list rows against the Go facts (requires the UI dependencies)")

// The same server captures used by ui/src/kinds/*/golden.test.ts. No generated
// snapshot of either implementation: the two readers see the same objects.
type capturedStatus struct {
	Columns []string
	Rows    []struct {
		Object json.RawMessage
		Cells  []any
	}
}

func statusCaptures(t *testing.T, kind string) []capturedStatus {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "ui", "src", "kinds", kind, "fixtures", kind+"-table.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var file struct{ Captures []capturedStatus }
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Captures) == 0 {
		t.Fatalf("no captures in %s", path)
	}
	return file.Captures
}

// kubectl prints a Status column for these kinds. This oracle runs without a
// JavaScript toolchain. The one difference is the list's single word for a
// cordoned, Ready Node.
func TestStatusMatchesKubectl(t *testing.T) {
	for _, key := range []groupResource{pods, {"", "nodes"}, {"batch", "jobs"}, {"", "namespaces"}, {"", "persistentvolumes"}, {"", "persistentvolumeclaims"}} {
		for _, capture := range statusCaptures(t, key.resource) {
			column := slices.Index(capture.Columns, "Status")
			if column < 0 || len(capture.Rows) == 0 {
				t.Fatalf("%s has no status cells", key.resource)
			}
			for _, row := range capture.Rows {
				var obj unstructured.Unstructured
				if err := obj.UnmarshalJSON(row.Object); err != nil {
					t.Fatal(err)
				}
				want := row.Cells[column].(string)
				if want == "Ready,SchedulingDisabled" {
					want = "Scheduling disabled"
				}
				got := derive(t, key.group, key.resource, obj.GetKind(), &obj)
				if word, ok := factString(t, got.Facts, Status); !ok || word != want {
					t.Errorf("%s %s: got %q, want %q", obj.GetKind(), obj.GetName(), word, want)
				}
			}
		}
	}
}

var listKinds = []groupResource{
	pods, {"", "nodes"}, {"batch", "jobs"}, {"batch", "cronjobs"}, {"apps", "deployments"}, {"apps", "statefulsets"},
	{"apps", "daemonsets"}, {"apps", "replicasets"}, {"autoscaling", "horizontalpodautoscalers"},
	{"", "namespaces"}, {"", "persistentvolumes"}, {"", "persistentvolumeclaims"},
}

func TestStatusTracking(t *testing.T) {
	for _, key := range listKinds {
		descriptor := resource.ResourceType{Facts: Fields(key.group, key.resource), History: History(key.group, key.resource)}
		if descriptor.FactTracking(Status) != resource.FactTrackLatest || descriptor.FactTracking(StatusRole) != resource.FactTrackChanges {
			t.Errorf("%s: the word must be last known and a change of role must open a version", key.resource)
		}
	}
}

// Run by hand while both readers exist:
// go test ./pkg/plugin/resource/facts -run '^TestStatusParity$' -args -status-parity
func TestStatusParity(t *testing.T) {
	if !*statusParity {
		t.Skip("use -status-parity with UI dependencies installed")
	}
	type comparison struct {
		Type   string          `json:"type"`
		Object json.RawMessage `json:"object"`
		Word   *string         `json:"word,omitempty"`
		Role   *string         `json:"role,omitempty"`
	}
	var cases []comparison
	for _, key := range listKinds {
		for _, capture := range statusCaptures(t, key.resource) {
			if len(capture.Rows) == 0 {
				t.Fatalf("empty %s capture", key.resource)
			}
			for _, row := range capture.Rows {
				var obj unstructured.Unstructured
				if err := obj.UnmarshalJSON(row.Object); err != nil {
					t.Fatal(err)
				}
				facts := derive(t, key.group, key.resource, obj.GetKind(), &obj).Facts
				cases = append(cases, comparison{"k8s:" + key.group + "/" + key.resource, row.Object, facts[Status].String, facts[StatusRole].String})
			}
		}
	}
	var input bytes.Buffer
	if err := json.NewEncoder(&input).Encode(cases); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "node", "testdata/status-parity.mjs", t.TempDir())
	cmd.Stdin = &input
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("TypeScript status parity: %v\n%s", err, strings.TrimSpace(string(output)))
	}
	t.Logf("Matched the word and role of %d TypeScript rows across %d kinds", len(cases), len(listKinds))
}
