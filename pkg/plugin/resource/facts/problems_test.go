package facts

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// A container that keeps stopping is told by its restarts and by its last end. The kubelet says that end in lastState while the container waits or runs again, and for a
// moment only in state, with an empty lastState, when it has already removed the run before: a Pod in a crash loop stays one through that moment.
func TestTheLastEndOfAContainerThatKeepsStopping(t *testing.T) {
	const before, now = "2026-12-30T15:00:00Z", "2026-12-30T15:05:00Z"
	ended := func(reason string, exit int64, at string) map[string]any {
		return map[string]any{"terminated": map[string]any{"reason": reason, "exitCode": exit, "finishedAt": at}}
	}
	waiting := map[string]any{"waiting": map[string]any{"reason": "CrashLoopBackOff"}}
	running := map[string]any{"running": map[string]any{"startedAt": now}}
	nothing := map[string]any{}
	extractor := NewNative("", "pods", "Pod", NewKinds(0)).For("kubernetes", "cluster")
	for _, tc := range []struct {
		name           string
		init           bool
		policy, own    string
		phase          string
		restarts       int64
		state, last    map[string]any
		crashLoop, oom string
	}{
		{name: "waiting in its back-off", restarts: 6, state: waiting, last: ended("Error", 2, before), crashLoop: before},
		{name: "running just after a restart", restarts: 6, state: running, last: ended("Error", 2, before), crashLoop: before},
		{name: "stopped, the run before still told", restarts: 6, state: ended("Error", 2, now), last: ended("Error", 2, before), crashLoop: before},
		{name: "stopped, nothing told of the run before", restarts: 6, state: ended("Error", 2, now), last: nothing, crashLoop: now},
		{name: "killed for its memory, nothing told of the run before", restarts: 6, state: ended("OOMKilled", 137, now), last: nothing, oom: now},
		{name: "exit 0 under Always, again and again", restarts: 6, state: ended("Completed", 0, now), last: nothing, crashLoop: now},
		{name: "exit 0 once under Always", restarts: 1, state: ended("Completed", 0, now), last: nothing},
		{name: "exit 0 that nothing starts again", policy: "OnFailure", restarts: 6, state: ended("Completed", 0, now), last: nothing},
		{name: "exit 0 of a container whose own policy is Never", own: "Never", restarts: 6, state: ended("Completed", 0, now), last: nothing},
		{name: "a failure under OnFailure", policy: "OnFailure", restarts: 6, state: ended("Error", 1, now), last: nothing, crashLoop: now},
		{name: "an init container that failed", init: true, restarts: 6, state: ended("Error", 1, now), last: nothing, crashLoop: now},
		{name: "an init container that ran to its end", init: true, restarts: 6, state: ended("Completed", 0, now), last: nothing},
		{name: "a sidecar that ended with 0", init: true, own: "Always", restarts: 6, state: ended("Completed", 0, now), last: nothing, crashLoop: now},
		{name: "a Pod of a Job that succeeded", policy: "OnFailure", phase: "Succeeded", restarts: 6, state: ended("Completed", 0, now), last: nothing},
		{name: "a Pod of a Job that failed for good", policy: "Never", phase: "Failed", restarts: 6, state: ended("Error", 1, now), last: nothing},
	} {
		t.Run(tc.name, func(t *testing.T) {
			specs, statuses := "containers", "containerStatuses"
			if tc.init {
				specs, statuses = "initContainers", "initContainerStatuses"
			}
			declared := map[string]any{"name": "app"}
			if tc.own != "" {
				declared["restartPolicy"] = tc.own
			}
			spec := map[string]any{specs: []any{declared}}
			if tc.policy != "" {
				spec["restartPolicy"] = tc.policy
			}
			phase := tc.phase
			if phase == "" {
				phase = "Running"
			}
			status := map[string]any{"phase": phase, statuses: []any{map[string]any{"name": "app", "restartCount": tc.restarts, "state": tc.state, "lastState": tc.last}}}
			object := map[string]any{"metadata": map[string]any{"name": "p"}, "spec": spec, "status": status}

			facts := resource.Derive[*unstructured.Unstructured](extractor, &unstructured.Unstructured{Object: object}).Facts

			for name, since := range map[string]string{CrashLoop: tc.crashLoop, OOMKilled: tc.oom} {
				if since == "" {
					assert.NotContains(t, facts, name)
				} else {
					assert.Equal(t, resource.StringMapFact(map[string]string{"container": "app", "since": since}), facts[name], name)
				}
			}
		})
	}
}
