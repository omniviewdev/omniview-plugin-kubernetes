package facts

import (
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func factNumber(t testing.TB, facts map[string]resource.FactValue, name string) (float64, bool) {
	t.Helper()
	value, ok := facts[name]
	if !ok {
		return 0, false
	}
	if value.Number == nil {
		t.Fatalf("%s is not a number fact: %+v", name, value)
	}
	return *value.Number, true
}

func factBool(t testing.TB, facts map[string]resource.FactValue, name string) (value, ok bool) {
	t.Helper()
	fact, ok := facts[name]
	if !ok {
		return false, false
	}
	if fact.Bool == nil {
		t.Fatalf("%s is not a bool fact: %+v", name, fact)
	}
	return *fact.Bool, true
}

func podWithStatus(status map[string]any, deletionTimestamp string) map[string]any {
	metadata := map[string]any{"name": "web-0", "namespace": "shop", "uid": "pod-uid"}
	if deletionTimestamp != "" {
		metadata["deletionTimestamp"] = deletionTimestamp
	}
	pod := map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": metadata, "spec": map[string]any{"containers": []any{map[string]any{"name": "app", "image": "nginx"}}}}
	if status != nil {
		pod["status"] = status
	}
	return pod
}

func containerStatuses(restarts ...any) []any {
	statuses := make([]any, len(restarts))
	for i, count := range restarts {
		statuses[i] = map[string]any{"name": string(rune('a' + i)), "ready": true, "restartCount": count}
	}
	return statuses
}

// The phase is the one the Pods table shows, and the restarts are the ones it sums.
func TestPodStatusFacts(t *testing.T) {
	cases := []struct {
		name        string
		pod         map[string]any
		phase       string // "" when no phase fact is derived
		restarts    float64
		hasRestarts bool
	}{
		{name: "running", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(3, 4)}, ""), phase: "Running", restarts: 7, hasRestarts: true},
		{name: "pending before any container reports", pod: podWithStatus(map[string]any{"phase": "Pending"}, ""), phase: "Pending"},
		{name: "succeeded", pod: podWithStatus(map[string]any{"phase": "Succeeded", "containerStatuses": containerStatuses(0)}, ""), phase: "Succeeded", restarts: 0, hasRestarts: true},
		{name: "failed", pod: podWithStatus(map[string]any{"phase": "Failed", "containerStatuses": containerStatuses(12)}, ""), phase: "Failed", restarts: 12, hasRestarts: true},
		{name: "unknown", pod: podWithStatus(map[string]any{"phase": "Unknown"}, ""), phase: "Unknown"},
		{name: "terminating hides the phase it is in", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(1)}, "2026-12-07T10:00:00Z"), phase: "Terminating", restarts: 1, hasRestarts: true},
		{name: "terminating while pending", pod: podWithStatus(map[string]any{"phase": "Pending"}, "2026-12-07T10:00:00Z"), phase: "Terminating"},
		{name: "a phase a newer API adds", pod: podWithStatus(map[string]any{"phase": "Evicted"}, ""), phase: "Evicted"},
		{name: "no status at all", pod: podWithStatus(nil, "")},
		{name: "an empty status", pod: podWithStatus(map[string]any{}, "")},
		{name: "an empty phase", pod: podWithStatus(map[string]any{"phase": ""}, "")},
		{name: "a phase that is not text", pod: podWithStatus(map[string]any{"phase": 3}, "")},
		{name: "a phase too long to be one", pod: podWithStatus(map[string]any{"phase": strings.Repeat("x", resource.MaxFactTextBytes+1)}, "")},
		{name: "restarts above the numbers observations share", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(200, 300)}, ""), phase: "Running", restarts: 500, hasRestarts: true},
		{name: "restarts as a decoder without int64 reads them", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(float64(2), int32(3))}, ""), phase: "Running", restarts: 5, hasRestarts: true},
		{name: "an empty list of container statuses", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": []any{}}, ""), phase: "Running"},
		{name: "a container that reports no count", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": []any{map[string]any{"name": "a"}, map[string]any{"name": "b", "restartCount": 2}}}, ""), phase: "Running", restarts: 2, hasRestarts: true},
		{name: "init containers are not summed", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(1), "initContainerStatuses": containerStatuses(9)}, ""), phase: "Running", restarts: 1, hasRestarts: true},
		{name: "more containers than are worth reading", pod: podWithStatus(map[string]any{"phase": "Running", "containerStatuses": containerStatuses(make([]any, maxContainers+1)...)}, ""), phase: "Running"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			derived := derive(t, "", "pods", "Pod", object(t, tc.pod))
			phase, hasPhase := factString(t, derived.Facts, Phase)
			if phase != tc.phase || hasPhase != (tc.phase != "") {
				t.Errorf("phase = %q, %v; want %q", phase, hasPhase, tc.phase)
			}
			restarts, hasRestarts := factNumber(t, derived.Facts, Restarts)
			if restarts != tc.restarts || hasRestarts != tc.hasRestarts {
				t.Errorf("restarts = %v, %v; want %v, %v", restarts, hasRestarts, tc.restarts, tc.hasRestarts)
			}
		})
	}
}

func TestPodReadyAndStartedAt(t *testing.T) {
	const started = "1970-01-01T01:00:42.123456789+01:00"
	for _, tc := range []struct {
		name         string
		status       map[string]any
		known, ready bool
		started      bool
	}{
		{"all regular containers ready", map[string]any{
			"startTime": started, "containerStatuses": containerStatuses(0, 1),
			"initContainerStatuses": []any{map[string]any{"ready": false}},
		}, true, true, true},
		{"one not ready", map[string]any{"containerStatuses": []any{
			map[string]any{"ready": false}, map[string]any{"ready": true},
		}}, true, false, false},
		{"one not reported", map[string]any{"containerStatuses": containerStatuses(0)}, true, false, false},
		{"no status", nil, false, false, false},
		{"started before containers report", map[string]any{"startTime": started}, false, false, true},
		{"invalid start", map[string]any{"startTime": "not a time"}, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := mixedPod()
			if tc.status != nil {
				pod["status"] = tc.status
			}
			facts := derive(t, "", "pods", "Pod", object(t, pod)).Facts
			if got, ok := factBool(t, facts, Ready); ok != tc.known || got != tc.ready {
				t.Errorf("ready = %t, %t; want %t, %t", got, ok, tc.ready, tc.known)
			}
			if got, ok := factNumber(t, facts, StartedAt); ok != tc.started || ok && got != 42123 {
				t.Errorf("startedAt = %v, %t; want 42123 when present (%t)", got, ok, tc.started)
			}
		})
	}
}

// The fact `podReady` is the Pod's Ready CONDITION: a readiness gate holds it false while every container is ready, and a Pod that reports no condition has no fact (unknown, never false).
func TestPodReadyIsTheReadyCondition(t *testing.T) {
	condition := func(status string) []any {
		return []any{map[string]any{"type": "PodScheduled", "status": "True"}, map[string]any{"type": "Ready", "status": status}}
	}
	for _, tc := range []struct {
		name       string
		status     map[string]any
		known, got bool
	}{
		{"condition true", map[string]any{"containerStatuses": containerStatuses(1), "conditions": condition("True")}, true, true},
		{"gated: containers ready, condition false", map[string]any{"containerStatuses": containerStatuses(1), "conditions": condition("False")}, true, false},
		{"condition unknown status", map[string]any{"conditions": condition("Unknown")}, true, false},
		{"no condition, containers ready", map[string]any{"containerStatuses": containerStatuses(1)}, false, false},
		{"other conditions only", map[string]any{"conditions": []any{map[string]any{"type": "PodScheduled", "status": "True"}}}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := mixedPod()
			pod["status"] = tc.status
			facts := derive(t, "", "pods", "Pod", object(t, pod)).Facts
			if got, ok := factBool(t, facts, PodReady); ok != tc.known || got != tc.got {
				t.Errorf("podReady = %t, %t; want %t, %t", got, ok, tc.got, tc.known)
			}
		})
	}
}

func TestConfigMapDataTimeIsNotHistory(t *testing.T) {
	entry := func(field, stamp string) map[string]any {
		return map[string]any{"time": stamp, "fieldsV1": map[string]any{field: map[string]any{}}}
	}
	newest := entry("f:data", "1970-01-01T00:00:02.345Z")
	earlier := entry("f:data", "1970-01-01T00:00:01Z")
	other := entry("f:metadata", "1970-01-01T00:00:03Z")
	bad := entry("f:data", "not a time")
	for _, tc := range []struct {
		kind, resource string
		entries        []any
		wantTime       bool
	}{
		{"ConfigMap", "configmaps", []any{other, newest, bad, earlier}, true},
		{"ConfigMap", "configmaps", []any{earlier, newest}, true},
		{"ConfigMap", "configmaps", []any{other}, false},
		{"ConfigMap", "configmaps", []any{bad}, false},
		{"ConfigMap", "configmaps", nil, false},
		{"Secret", "secrets", []any{newest}, false},
	} {
		obj := object(t, map[string]any{
			"apiVersion": "v1", "kind": tc.kind, "metadata": map[string]any{"managedFields": tc.entries},
			"data": map[string]any{"private": "not a fact"},
		})
		facts := derive(t, "", tc.resource, tc.kind, obj).Facts
		if got, ok := factNumber(t, facts, DataChangedAt); ok != tc.wantTime || ok && got != 2345 {
			t.Errorf("%s dataChangedAt = %v, %t; want 2345 when present (%t)", tc.kind, got, ok, tc.wantTime)
		}
		descriptor := resource.ResourceType{History: History("", tc.resource), Facts: Fields("", tc.resource)}
		if descriptor.FactTracking(DataChangedAt) != resource.FactTrackNone || descriptor.History.LabelDisposition("app", "web") != resource.LabelDrop {
			t.Errorf("%s would record a timestamp or a label", tc.kind)
		}
	}
}

func TestHistoryTracksGraphAttributes(t *testing.T) {
	for key, names := range map[groupResource][]string{
		pods:                          {Ready, PodReady, StartedAt},
		{rbac, "rolebindings"}:        {Subjects, SubjectCount, SubjectsCut},
		{rbac, "clusterrolebindings"}: {Subjects, SubjectCount, SubjectsCut},
	} {
		descriptor := resource.ResourceType{History: History(key.group, key.resource), Facts: Fields(key.group, key.resource)}
		for _, name := range names {
			if got := descriptor.FactTracking(name); got != resource.FactTrackChanges {
				t.Errorf("%v tracks %s as %q, want changes", key, name, got)
			}
		}
	}
}

func workload(kind string, spec, status map[string]any) map[string]any {
	object := map[string]any{"apiVersion": "apps/v1", "kind": kind, "metadata": map[string]any{"name": "web", "namespace": "shop"}, "spec": spec}
	if status != nil {
		object["status"] = status
	}
	return object
}

// A Deployment and a StatefulSet want spec.replicas, one when it is left out, and
// have status.readyReplicas ready, none when the API leaves the count out. A
// DaemonSet wants what its controller says it should run and has ready what it
// reports. A count that is not a whole number says nothing.
func TestWorkloadReplicaFacts(t *testing.T) {
	type result struct {
		desired, ready       float64
		hasDesired, hasReady bool
	}
	pair := func(desired, ready float64) result { return result{desired, ready, true, true} }
	cases := []struct {
		name                  string
		group, resource, kind string
		object                map[string]any
		want                  result
	}{
		{"deployment scaled and rolling", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": 3}, map[string]any{"readyReplicas": 2}), pair(3, 2)},
		{"deployment without a replica count wants one", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{}, map[string]any{"readyReplicas": 1}), pair(1, 1)},
		{"deployment scaled to zero wants none", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": 0}, map[string]any{}), pair(0, 0)},
		{"deployment with no ready replicas", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": 2}, map[string]any{"replicas": 2}), pair(2, 0)},
		{"deployment no controller has reported on", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": 2}, nil), result{desired: 2, hasDesired: true}},
		{"deployment with a count that is not a number", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": "3"}, map[string]any{"readyReplicas": "2"}), result{}},
		{"deployment with a negative count", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": -1}, map[string]any{"readyReplicas": -1}), result{}},
		{"deployment with counts a decoder reads as floats", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": float64(4)}, map[string]any{"readyReplicas": float64(3)}), pair(4, 3)},
		{"deployment with a fractional count", "apps", "deployments", "Deployment", workload("Deployment", map[string]any{"replicas": 2.5}, map[string]any{"readyReplicas": 0.5}), result{}},
		{"stateful set", "apps", "statefulsets", "StatefulSet", workload("StatefulSet", map[string]any{"replicas": 3}, map[string]any{"readyReplicas": 3}), pair(3, 3)},
		{"stateful set without a replica count wants one", "apps", "statefulsets", "StatefulSet", workload("StatefulSet", map[string]any{}, map[string]any{}), pair(1, 0)},
		{"daemon set", "apps", "daemonsets", "DaemonSet", workload("DaemonSet", map[string]any{}, map[string]any{"desiredNumberScheduled": 5, "numberReady": 4}), pair(5, 4)},
		{"daemon set with no ready pod", "apps", "daemonsets", "DaemonSet", workload("DaemonSet", map[string]any{}, map[string]any{"desiredNumberScheduled": 5}), pair(5, 0)},
		{"daemon set its controller has not reported on", "apps", "daemonsets", "DaemonSet", workload("DaemonSet", map[string]any{}, nil), result{}},
		{"daemon set ignores spec.replicas", "apps", "daemonsets", "DaemonSet", workload("DaemonSet", map[string]any{"replicas": 9}, map[string]any{"desiredNumberScheduled": 2, "numberReady": 2}), pair(2, 2)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			derived := derive(t, tc.group, tc.resource, tc.kind, object(t, tc.object))
			desired, hasDesired := factNumber(t, derived.Facts, DesiredReplicas)
			ready, hasReady := factNumber(t, derived.Facts, ReadyReplicas)
			if got := (result{desired, ready, hasDesired, hasReady}); got != tc.want {
				t.Fatalf("desired %v (%v), ready %v (%v); want %+v", desired, hasDesired, ready, hasReady, tc.want)
			}
		})
	}
	// Only the workloads that report replicas declare them.
	for _, kind := range [][2]string{{"apps", "replicasets"}, {"batch", "jobs"}, {"batch", "cronjobs"}, {"", "replicationcontrollers"}, {"", "pods"}} {
		for _, field := range Fields(kind[0], kind[1]) {
			if field.Name == DesiredReplicas || field.Name == ReadyReplicas {
				t.Errorf("%s/%s declares %s", kind[0], kind[1], field.Name)
			}
		}
	}
}

func node(conditions ...any) map[string]any {
	object := map[string]any{"apiVersion": "v1", "kind": "Node", "metadata": map[string]any{"name": "node-a"}}
	if conditions != nil {
		object["status"] = map[string]any{"conditions": conditions}
	}
	return object
}

func condition(kind, status string) map[string]any {
	return map[string]any{"type": kind, "status": status}
}

// A node is ready when its Ready condition is True, and not ready when it is False
// or Unknown, which is when the kubelet has stopped reporting. A node that reports
// no Ready condition is neither.
func TestNodeReadyFact(t *testing.T) {
	cases := []struct {
		name  string
		node  map[string]any
		ready bool
		known bool
	}{
		{"ready", node(condition("MemoryPressure", "False"), condition("Ready", "True")), true, true},
		{"not ready", node(condition("Ready", "False")), false, true},
		{"unreachable", node(condition("Ready", "Unknown")), false, true},
		{"pressure does not make a node unready", node(condition("Ready", "True"), condition("DiskPressure", "True")), true, true},
		{"only other conditions", node(condition("DiskPressure", "False")), false, false},
		{"no conditions", node(), false, false},
		{"an empty list of conditions", node([]any{}...), false, false},
		{"a status this API does not define", node(condition("Ready", "Maybe")), false, false},
		{"a condition that is not an object", node("Ready"), false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			derived := derive(t, "", "nodes", "Node", object(t, tc.node))
			ready, known := factBool(t, derived.Facts, Ready)
			if ready != tc.ready || known != tc.known {
				t.Fatalf("ready = %v, %v; want %v, %v", ready, known, tc.ready, tc.known)
			}
		})
	}
}

// A fact is kept as every change, as its latest value or not at all, and a fact
// that says nothing about it is kept as the default says. Each fact this plugin
// declares says which, so that adding one is a decision and never a default.
func TestEveryDeclaredFactChoosesHowItIsTracked(t *testing.T) {
	declared := map[string][]resource.FactField{"release": ReleaseFields()}
	for _, kind := range [][2]string{
		{"", "pods"}, {"", "nodes"}, {"", "secrets"}, {"", "configmaps"}, {"apps", "deployments"}, {"apps", "statefulsets"},
		{"apps", "daemonsets"}, {"apps", "replicasets"}, {"batch", "jobs"}, {"batch", "cronjobs"}, {"sample.example", "widgets"},
	} {
		declared[kind[0]+"/"+kind[1]] = Fields(kind[0], kind[1])
	}
	for key := range linkKinds {
		declared[key.group+"/"+key.resource] = Fields(key.group, key.resource)
	}
	for kind, fields := range declared {
		for _, field := range fields {
			switch field.Track {
			case resource.FactTrackChanges, resource.FactTrackLatest, resource.FactTrackNone:
			default:
				t.Errorf("%s: fact %s leaves its tracking to the default (%q)", kind, field.Name, field.Track)
			}
		}
	}
}

// What history may keep of a kind: Secrets and ConfigMaps keep nothing but who
// uses them and when they existed, and every other kind declares nothing.
func TestHistoryOfNativeKinds(t *testing.T) {
	for _, tc := range []struct {
		group, resource string
		sensitive       bool
	}{
		{"", "secrets", true},
		{"", "configmaps", true},
		{"", "pods", false},
		{"", "serviceaccounts", false},
		{"", "nodes", false},
		{"apps", "deployments", false},
		{"rbac.authorization.k8s.io", "roles", false},
		{"authentication.k8s.io", "tokenreviews", false},
		// A kind of another group that is called secrets is another kind.
		{"external-secrets.io", "secrets", false},
		{"sample.example", "configmaps", false},
	} {
		got := History(tc.group, tc.resource)
		if tc.sensitive != (got != nil && got.Sensitive) {
			t.Errorf("History(%q, %q) = %+v, sensitive want %v", tc.group, tc.resource, got, tc.sensitive)
		}
		if !tc.sensitive && got != nil {
			t.Errorf("History(%q, %q) = %+v, want none: nothing else is declared", tc.group, tc.resource, got)
		}
	}
	if repository := RepositoryHistory(); repository == nil || !repository.Sensitive {
		t.Fatalf("a Helm repository is not sensitive: %+v", repository)
	}
}
