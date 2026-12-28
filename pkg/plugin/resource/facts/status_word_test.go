package facts

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// The role cases of ui/src/kinds/status.test.ts. Exercise the extracted pair,
// including an absent role, rather than just looking up a word in the table.
func TestStatusRoles(t *testing.T) {
	for role, words := range map[string][]string{
		"healthy":   {"Completed", "Succeeded", "Available", "Complete", "Ready", "Active", "Bound", "Scaling active", "Init:Completed"},
		"running":   {"Running"},
		"progress":  {"Pending", "ContainerCreating", "PodInitializing", "Terminating", "Init:0/2", "Init:1/1", "Progressing", "Init:ContainerCreating"},
		"attention": {"Unknown", "Partially ready", "Released", "Limited"},
		"error": {"CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "Error", "Failed", "OOMKilled", "Evicted", "NotReady", "Init:Error",
			"Init:CrashLoopBackOff", "Init:Signal:9", "Init:ExitCode:3", "Init:SomethingNew", "Signal:9", "ExitCode:1", "Unavailable", "Lost", "Unable to scale",
			"ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError", "RunContainerError", "InvalidImageName", "ContainerCannotRun", "DeadlineExceeded", "Init:x/2"},
		"stopped": {"Scaled to zero", "Paused", "Suspended", "Scheduling disabled", "Terminated"},
		"":        {"SchedulingGated", "ContainerStatusUnknown", "", "FailureTarget", "SuccessCriteriaMet"},
	} {
		for _, word := range words {
			pod := podWithStatus(map[string]any{"reason": word}, "")
			got := derive(t, "", "pods", "Pod", object(t, pod)).Facts
			checkStatus(t, word, got, word, role)
		}
	}
}

// The words of the roles are in ui/src/history/words.ts, and a role without one is shown as it is named here.
func TestTheHistoryHasAWordForEveryRole(t *testing.T) {
	source, err := os.ReadFile("../../../../ui/src/history/words.ts")
	if err != nil {
		t.Fatal(err)
	}
	found := regexp.MustCompile(`(?m)^const ROLES.* = \{(.*)\};$`).FindSubmatch(source)
	if found == nil {
		t.Fatal("words.ts has no ROLES on one line")
	}
	roles := map[string]bool{*leftRole.String: true, *stuckRole.String: true}
	for _, known := range statusWords {
		if known.role != nil {
			roles[*known.role] = true
		}
	}
	for role := range roles {
		if !strings.Contains(string(found[1]), " "+role+": '") {
			t.Errorf("no word for the role %q", role)
		}
	}
}

func checkStatus(t *testing.T, name string, facts map[string]resource.FactValue, word, role string) {
	t.Helper()
	if got, ok := factString(t, facts, Status); got != word || ok != (word != "") {
		t.Errorf("%s: status = %q, present %t; want %q", name, got, ok, word)
	}
	if got, ok := factString(t, facts, StatusRole); got != role || ok != (role != "") {
		t.Errorf("%s: statusRole = %q, present %t; want %q", name, got, ok, role)
	}
}

// The counts and precedence of ui/src/kinds/workload.test.ts. A ReplicaSet
// has neither a rollout to pause nor an updated count to wait on.
func TestWorkloadWords(t *testing.T) {
	for _, tc := range []struct {
		paused                             bool
		desired, ready, available, updated int64
		workload, set                      string
	}{
		{false, 3, 3, 3, 3, "Available", "Ready"},
		{true, 3, 3, 3, 3, "Paused", "Ready"},
		{true, 0, 0, 0, 0, "Paused", "Scaled to zero"},
		{false, 0, 0, 0, 0, "Scaled to zero", "Scaled to zero"},
		{false, 3, 0, 0, 3, "Unavailable", "Unavailable"},
		{false, 3, 2, 0, 3, "Unavailable", "Unavailable"},
		{false, 3, 1, 1, 3, "Partially ready", "Partially ready"},
		{false, 3, 2, 3, 3, "Partially ready", "Partially ready"},
		{false, 3, 3, 3, 1, "Progressing", "Ready"},
		{false, 3, 3, 3, 0, "Progressing", "Ready"},
		{false, 2, 3, 3, 2, "Available", "Ready"},
	} {
		if got := workloadState(tc.paused, tc.desired, tc.ready, tc.available, tc.updated); got != tc.workload {
			t.Errorf("workload %+v: got %q", tc, got)
		}
		if got := replicaSetState(tc.desired, tc.ready, tc.available); got != tc.set {
			t.Errorf("replica set %+v: got %q", tc, got)
		}
	}
}

// Cases not all represented in a server capture, notably the difference
// between an absent count and zero, and combinations of simultaneous reports.
func TestListStatusPrecedence(t *testing.T) {
	for _, tc := range []struct {
		group, resource, kind, body, word, role string
	}{
		{"apps", "deployments", "Deployment", `{"spec":{},"status":{}}`, "", ""},
		{"apps", "deployments", "Deployment", `{"spec":{"replicas":3}}`, "", ""},
		{"apps", "statefulsets", "StatefulSet", `{"spec":{"replicas":0,"paused":true},"status":{}}`, "Scaled to zero", "stopped"},
		{"apps", "daemonsets", "DaemonSet", `{"status":{"desiredNumberScheduled":1}}`, "", ""},
		{"apps", "daemonsets", "DaemonSet", `{"status":{"desiredNumberScheduled":1,"numberReady":0}}`, "Unavailable", "error"},
		{"apps", "replicasets", "ReplicaSet", `{"spec":{"replicas":1},"status":{"readyReplicas":1,"availableReplicas":1}}`, "Ready", "healthy"},
		{"", "nodes", "Node", `{}`, "", ""},
		{"", "nodes", "Node", `{"status":{}}`, "Unknown", "attention"},
		{"", "nodes", "Node", `{"spec":{"unschedulable":true},"status":{"conditions":[{"type":"Ready","status":"Unknown"}]}}`, "NotReady", "error"},
		{"batch", "jobs", "Job", `{"spec":{"suspend":true},"status":{}}`, "Running", "running"},
		{"batch", "jobs", "Job", `{"status":{}}`, "", ""},
		{"batch", "jobs", "Job", `{"spec":{},"metadata":{"deletionTimestamp":"now"},"status":{"conditions":[{"type":"Failed","status":"True"},{"type":"Complete","status":"True"}]}}`, "Deleting", "progress"},
		{"batch", "jobs", "Job", `{"spec":{},"metadata":{"deletionTimestamp":"now"},"status":{"conditions":[{"type":"Suspended","status":"True"}]}}`, "Deleting", "progress"},
		{"batch", "jobs", "Job", `{"spec":{},"status":{"conditions":[{"type":"SuccessCriteriaMet","status":"True"},{"type":"FailureTarget","status":"True"}]}}`, "FailureTarget", ""},
		{"batch", "cronjobs", "CronJob", `{"spec":{}}`, "Active", "healthy"},
		{"batch", "cronjobs", "CronJob", `{}`, "", ""},
		{"autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", `{"status":{"conditions":[{"type":"ScalingLimited","status":"True"},{"type":"AbleToScale","status":"False"}]}}`, "Unable to scale", "error"},
		{"autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", `{"status":{"conditions":[{"type":"ScalingActive","status":"Unknown"}]}}`, "", ""},
		{"", "namespaces", "Namespace", `{"metadata":{"deletionTimestamp":"now"},"status":{"phase":"Active"}}`, "Terminating", "progress"},
		{"", "persistentvolumes", "PersistentVolume", `{"status":{"phase":"Released"}}`, "Released", "attention"},
		{"", "persistentvolumeclaims", "PersistentVolumeClaim", `{"metadata":{"deletionTimestamp":"now"},"status":{"phase":"Bound"}}`, "Terminating", "progress"},
	} {
		var obj unstructured.Unstructured
		if err := json.Unmarshal([]byte(tc.body), &obj.Object); err != nil {
			t.Fatal(err)
		}
		got := derive(t, tc.group, tc.resource, tc.kind, &obj)
		checkStatus(t, tc.kind+" "+tc.body, got.Facts, tc.word, tc.role)
	}
}

func TestPodContainerWordPrecedence(t *testing.T) {
	for _, tc := range []struct{ body, word, role string }{
		{`{"metadata":{"deletionTimestamp":"now"},"status":{"phase":"Running","reason":"NodeLost"}}`, "Unknown", "attention"},
		{`{"metadata":{"deletionTimestamp":"now"},"status":{"phase":"Failed","reason":"Evicted"}}`, "Evicted", "error"},
		{`{"metadata":{"deletionTimestamp":"now"},"status":{"phase":"Succeeded"}}`, "Succeeded", "healthy"},
		{`{"spec":{"initContainers":[{},{}]},"status":{"initContainerStatuses":[{"state":{"terminated":{"exitCode":0}}},{"state":{"waiting":{"reason":"PodInitializing"}}}]}}`, "Init:1/2", "progress"},
		{`{"status":{"initContainerStatuses":[{"state":{"terminated":{"exitCode":137,"signal":9}}}]}}`, "Init:Signal:9", "error"},
		{`{"status":{"initContainerStatuses":[{"state":{"terminated":{"exitCode":3}}}]}}`, "Init:ExitCode:3", "error"},
		{`{"status":{"initContainerStatuses":[{"state":{"waiting":{"reason":"ErrImagePull"}}}],"containerStatuses":[{"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}}`, "Init:ErrImagePull", "error"},
		{`{"status":{"conditions":[{"type":"Initialized","status":"True"}],"initContainerStatuses":[{"state":{"waiting":{"reason":"ErrImagePull"}}}],"containerStatuses":[{"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}}`, "CrashLoopBackOff", "error"},
		{`{"status":{"containerStatuses":[{"state":{"waiting":{"reason":"ErrImagePull"}}},{"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}}`, "ErrImagePull", "error"},
		{`{"status":{"containerStatuses":[{"state":{"terminated":{"reason":"Completed"}}},{"state":{"terminated":{"exitCode":3}}}]}}`, "ExitCode:3", "error"},
		{`{"status":{"conditions":[{"type":"Ready","status":"True"}],"containerStatuses":[{"state":{"terminated":{"reason":"Completed"}}},{"ready":true,"state":{"running":{}}}]}}`, "Running", "running"},
		{`{"status":{"containerStatuses":[{"state":{"terminated":{"reason":"Completed"}}},{"ready":true,"state":{"running":{}}}]}}`, "NotReady", "error"},
		{`{"status":{"reason":"` + strings.Repeat("x", resource.MaxFactTextBytes+1) + `"}}`, "", ""},
	} {
		var obj unstructured.Unstructured
		if err := json.Unmarshal([]byte(tc.body), &obj.Object); err != nil {
			t.Fatal(err)
		}
		got := derive(t, "", "pods", "Pod", &obj)
		checkStatus(t, tc.body, got.Facts, tc.word, tc.role)
	}
}
