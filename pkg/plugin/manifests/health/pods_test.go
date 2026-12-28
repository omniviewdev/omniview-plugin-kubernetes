package health

import (
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func podOf(status map[string]any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "web-1", "creationTimestamp": "2026-12-23T10:00:00Z"},
		"spec": map[string]any{
			"containers":     []any{map[string]any{"name": "web", "image": "registry.example.com/web:1"}},
			"initContainers": []any{map[string]any{"name": "wait", "image": "registry.example.com/wait:1"}},
		},
		"status": status,
	}}
}

func containers(name string, statuses ...map[string]any) map[string]any {
	items := make([]any, len(statuses))
	for i, status := range statuses {
		items[i] = status
	}
	return map[string]any{"phase": "Running", name: items, "conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "ContainersNotReady", "lastTransitionTime": "2026-12-23T11:00:00Z"}}}
}

func waiting(name, reason, message string, more map[string]any) map[string]any {
	out := map[string]any{"name": name, "ready": false, "restartCount": int64(3), "state": map[string]any{"waiting": map[string]any{"reason": reason, "message": message}}}
	for k, v := range more {
		out[k] = v
	}
	return out
}

func TestTheCauseOfAPodQuotesNoProgram(t *testing.T) {
	crashed := map[string]any{"lastState": map[string]any{"terminated": map[string]any{"exitCode": int64(1), "reason": "Error", "message": "password hunter2 was refused"}}}
	killed := map[string]any{"lastState": map[string]any{"terminated": map[string]any{"exitCode": int64(137), "reason": "OOMKilled"}}}
	for name, c := range map[string]struct {
		status          map[string]any
		reason, message string
		container       string
		problem         bool
	}{
		"pull": {
			containers("containerStatuses", waiting("web", "ErrImagePull", `failed to pull: GET https://user:hunter2@registry.example.com: unauthorized`, nil)),
			"ErrImagePull", `The image "registry.example.com/web:1" could not be pulled. The registry refused the login.`, "web", true,
		},
		"crash": {
			containers("containerStatuses", waiting("web", "CrashLoopBackOff", "back-off 5m0s restarting failed container=web pod=web-1_shop(hunter2)", crashed)),
			"CrashLoopBackOff", "The container ended with exit code 1.", "web", true,
		},
		"memory": {
			containers("containerStatuses", waiting("web", "CrashLoopBackOff", "", killed)),
			"CrashLoopBackOff", "The container ended with exit code 137 (OOMKilled).", "web", true,
		},
		"secret": {
			containers("containerStatuses", waiting("web", "CreateContainerConfigError", `secret "db" not found`, nil)),
			"CreateContainerConfigError", `secret "db" not found`, "web", true,
		},
		"config": {
			containers("containerStatuses", waiting("web", "CreateContainerConfigError", `couldn't find key hunter2 in Secret shop/db`, nil)),
			"CreateContainerConfigError", withheld, "web", true,
		},
		"init before main": {
			map[string]any{
				"phase":                 "Pending",
				"initContainerStatuses": []any{waiting("wait", "CrashLoopBackOff", "", crashed)}, "containerStatuses": []any{waiting("web", "PodInitializing", "", nil)},
			}, "CrashLoopBackOff", "The container ended with exit code 1.", "wait", true,
		},
		"starting": {containers("containerStatuses", waiting("web", "ContainerCreating", "", nil)), "ContainerCreating", "", "web", false},
		"taint": {
			map[string]any{"phase": "Pending", "conditions": []any{map[string]any{
				"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "message": "0/3 nodes are available: 3 node(s) had untolerated taint {team: hunter2}. preemption: not eligible.",
			}}}, "Unschedulable", "0/3 nodes are available: 3 node(s) had untolerated taint *. preemption: not eligible.", "", true,
		},
		"evicted": {map[string]any{"phase": "Failed", "reason": "Evicted", "message": "The node was low on resource: memory. Container web used hunter2."}, "Evicted", withheld, "", true},
	} {
		cause, down := CauseOf(podOf(c.status))
		if !down || cause.Reason != c.reason || cause.Message != c.message || cause.Container != c.container || cause.Problem != c.problem || cause.Since == "" {
			t.Errorf("%s: %+v", name, cause)
		}
		if strings.Contains(cause.Message, "hunter2") {
			t.Errorf("%s quotes a program: %s", name, cause.Message)
		}
	}
	for name, status := range map[string]map[string]any{
		"ready": {"phase": "Running", "conditions": []any{map[string]any{"type": "Ready", "status": "True"}}},
		"done":  {"phase": "Succeeded"},
	} {
		if cause, down := CauseOf(podOf(status)); down {
			t.Errorf("%s: %+v", name, cause)
		}
	}
}

func TestAPodTellsThatWaitingIsAProblem(t *testing.T) {
	rolling := Verdict{Word: Progressing, Counted: true, Counts: Counts{Ready: 0, Desired: 1}}
	for _, c := range []struct {
		before  Verdict
		problem bool
		word    Word
		after   bool
	}{
		{rolling, true, Degraded, true},
		{rolling, false, Progressing, false},
		{Verdict{Word: Progressing, Counted: true, Counts: Counts{Ready: 1, Desired: 1}}, true, Progressing, true}, // The old Pods still serve.
		{Verdict{Word: Ready, Counted: true}, true, Ready, false},
	} {
		if got := c.before.Explain(Cause{Reason: "ImagePullBackOff", Problem: c.problem}); got.Word != c.word || got.Problem != c.after {
			t.Errorf("%+v with a problem %v: %+v", c.before, c.problem, got)
		}
	}
}

// A scale-up leaves no word of a rollout in a Deployment, only fewer ready Pods than before.
func TestAScaleUpIsNotABrokenWorkload(t *testing.T) {
	counts := func(word Word, ready, desired int64) Verdict {
		return Verdict{Word: word, Counted: true, Counts: Counts{Ready: ready, Desired: desired}}
	}
	named := counts(Progressing, 1, 3)
	named.Problem = true
	for name, c := range map[string]struct {
		before, now Verdict
		word        Word
	}{
		"asked for more":       {counts(Ready, 1, 1), counts(Degraded, 1, 3), Progressing},
		"still on its way":     {counts(Progressing, 1, 3), counts(Degraded, 2, 3), Progressing},
		"done":                 {counts(Progressing, 2, 3), counts(Ready, 3, 3), Ready},
		"lost a Pod":           {counts(Ready, 3, 3), counts(Degraded, 2, 3), Degraded},
		"lost one and scaled":  {counts(Ready, 3, 3), counts(Degraded, 2, 5), Degraded},
		"was broken before":    {counts(Degraded, 1, 3), counts(Degraded, 1, 5), Degraded},
		"had a named problem":  {named, counts(Degraded, 1, 3), Degraded},
		"nothing known before": {Verdict{}, counts(Degraded, 1, 3), Degraded},
	} {
		if got := c.now.After(c.before); got.Word != c.word {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestAPodThatWasReadyIsLostAndANewOneStarts(t *testing.T) {
	at := func(changed string) *unstructured.Unstructured {
		return podOf(map[string]any{
			"phase": "Running", "startTime": "2026-12-23T10:00:00Z",
			"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "ContainersNotReady", "lastTransitionTime": changed}},
		})
	}
	if cause, _ := CauseOf(at("2026-12-23T10:00:01Z")); !cause.Starting || cause.Lost() {
		t.Errorf("%+v", cause)
	}
	if cause, _ := CauseOf(at("2026-12-23T10:20:00Z")); cause.Starting || !cause.Lost() {
		t.Errorf("%+v", cause)
	}
}
