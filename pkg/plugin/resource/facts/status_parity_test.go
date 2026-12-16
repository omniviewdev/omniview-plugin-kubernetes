package facts

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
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

// Unlike a bounded list of parts, a single state word can depend on any
// report. Run the same long-list examples through Go and the list rows.
type statusBoundary struct {
	key        groupResource
	body       map[string]any
	word, role string
}

func statusBoundaries() []statusBoundary {
	conditions := func(last string) []any {
		list := make([]any, 65)
		for i := range list {
			list[i] = condition("Gate"+strconv.Itoa(i), "True")
		}
		list[len(list)-1] = condition(last, "True")
		return list
	}
	initSpec := make([]any, 257)
	reports := make([]any, len(initSpec))
	regular := make([]any, len(initSpec))
	for i := range initSpec {
		name := "step-" + strconv.Itoa(i)
		initSpec[i] = map[string]any{"name": name}
		reports[i] = map[string]any{"name": name, "state": map[string]any{"terminated": map[string]any{"exitCode": 0}}}
		regular[i] = map[string]any{"name": name, "ready": true, "state": map[string]any{"running": map[string]any{}}}
	}
	waiting := func(name string) map[string]any {
		return map[string]any{"name": name, "state": map[string]any{"waiting": map[string]any{"reason": "ErrImagePull"}}}
	}
	reports[len(reports)-1] = waiting("step-256")
	regular[len(regular)-1] = waiting("step-256")
	initializing := func(statuses []any) map[string]any {
		pod := podWithStatus(map[string]any{"phase": "Pending", "initContainerStatuses": statuses}, "")
		pod["spec"].(map[string]any)["initContainers"] = initSpec
		return pod
	}
	return []statusBoundary{
		{pods, podWithStatus(map[string]any{"phase": "Running", "conditions": conditions("Ready")}, ""), "Running", "running"},
		{pods, initializing([]any{waiting("step-0")}), "Init:ErrImagePull", "error"},
		{pods, initializing(reports), "Init:ErrImagePull", "error"},
		{pods, podWithStatus(map[string]any{"phase": "Running", "containerStatuses": regular}, ""), "ErrImagePull", "error"},
		{groupResource{"", "nodes"}, node(conditions("Ready")...), "Ready", "healthy"},
		{groupResource{"batch", "jobs"}, map[string]any{
			"apiVersion": "batch/v1", "kind": "Job", "metadata": map[string]any{"name": "batch"}, "spec": map[string]any{},
			"status": map[string]any{"conditions": conditions("Failed")},
		}, "Failed", "error"},
		{groupResource{"autoscaling", "horizontalpodautoscalers"}, map[string]any{
			"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler", "metadata": map[string]any{"name": "web"},
			"status": map[string]any{"conditions": conditions("ScalingLimited")},
		}, "Limited", "attention"},
	}
}

func TestStatusBeyondListBounds(t *testing.T) {
	for _, tc := range statusBoundaries() {
		obj := object(t, tc.body)
		got := derive(t, tc.key.group, tc.key.resource, obj.GetKind(), obj)
		checkStatus(t, obj.GetKind()+" "+tc.word, got.Facts, tc.word, tc.role)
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
	compare := func(key groupResource, raw json.RawMessage) {
		t.Helper()
		var obj unstructured.Unstructured
		if err := obj.UnmarshalJSON(raw); err != nil {
			t.Fatal(err)
		}
		facts := derive(t, key.group, key.resource, obj.GetKind(), &obj).Facts
		cases = append(cases, comparison{"k8s:" + key.group + "/" + key.resource, raw, facts[Status].String, facts[StatusRole].String})
	}
	for _, key := range listKinds {
		for _, capture := range statusCaptures(t, key.resource) {
			if len(capture.Rows) == 0 {
				t.Fatalf("empty %s capture", key.resource)
			}
			for _, row := range capture.Rows {
				compare(key, row.Object)
			}
		}
	}
	for _, tc := range statusBoundaries() {
		raw, err := json.Marshal(tc.body)
		if err != nil {
			t.Fatal(err)
		}
		compare(tc.key, raw)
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
