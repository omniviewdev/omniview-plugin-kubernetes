package facts

import (
	"fmt"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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

// Statuses as a kubelet of 1.35 told them (the review of #830), and the shapes beside them: who is started again, and which of several containers is said.
func TestWhichEndsOfAPodsContainersAreALoop(t *testing.T) {
	const old, before, now = "2026-12-28T15:00:00Z", "2026-12-30T16:50:00Z", "2026-12-30T16:52:23Z"
	const running = `{"name":"main","restartCount":0,"state":{"running":{"startedAt":"` + before + `"}}}`
	ran := func(name string, restarts int, state, last string) string {
		return fmt.Sprintf(`{"name":%q,"restartCount":%d,"state":%s,"lastState":%s}`, name, restarts, state, last)
	}
	ended := func(exit int, reason, at string) string {
		return fmt.Sprintf(`{"terminated":{"exitCode":%d,"reason":%q,"finishedAt":%q}}`, exit, reason, at)
	}
	runs := `{"running":{"startedAt":"` + now + `"}}`
	rules := func(operator string) string {
		return `{"name":"app","restartPolicy":"Never","restartPolicyRules":[{"action":"Restart","exitCodes":{"operator":"` + operator + `","values":[42]}}]},{"name":"main"}`
	}
	looped := func(container, since string) map[string]string {
		return map[string]string{"container": container, "since": since}
	}
	extractor := NewNative("", "pods", "Pod", NewKinds(0)).For("kubernetes", "cluster")
	for _, tc := range []struct {
		name, spec, init, containers string
		crashLoop, oom               map[string]string
	}{
		{name: "running, nothing told of the run before", containers: ran("app", 38, runs, `{}`), crashLoop: looped("app", now)},
		{name: "an init container running, nothing told of the run before", init: ran("app", 7, runs, `{}`), crashLoop: looped("app", now)},
		{name: "running, the run before told", containers: ran("app", 7, runs, ended(2, "Error", before)), crashLoop: looped("app", before)},
		{name: "running, restarted only twice", containers: ran("app", 2, runs, `{}`)},
		{name: "a sidecar stopped at the end of a Job", spec: `"restartPolicy":"Never","initContainers":[{"name":"proxy","restartPolicy":"Always"}],"containers":[{"name":"main"}]`,
			init: ran("proxy", 7, ended(143, "Error", now), `{}`), containers: ran("main", 0, ended(0, "Completed", before), `{}`)},
		{name: "a sidecar stopped at the end of a Job, the run before told", spec: `"restartPolicy":"Never","initContainers":[{"name":"proxy","restartPolicy":"Always"}],"containers":[{"name":"main"}]`,
			init: ran("proxy", 7, ended(143, "Error", now), ended(1, "Error", before)), containers: ran("main", 0, ended(0, "Completed", before), `{}`)},
		{name: "a sidecar in a loop beside a container at work", spec: `"restartPolicy":"Never","initContainers":[{"name":"proxy","restartPolicy":"Always"}],"containers":[{"name":"main"}]`,
			init: ran("proxy", 7, ended(1, "Error", now), `{}`), containers: running, crashLoop: looped("proxy", now)},
		{name: "Never, and no rule for the code it ended with", spec: `"containers":[` + rules("In") + `]`, containers: ran("app", 7, ended(1, "Error", now), `{}`) + "," + running},
		{name: "Never, and no rule, the run before told", spec: `"containers":[` + rules("In") + `]`, containers: ran("app", 7, ended(1, "Error", now), ended(42, "Error", before)) + "," + running},
		{name: "Never, and a rule for the code", spec: `"containers":[` + rules("In") + `]`, containers: ran("app", 7, ended(42, "Error", now), `{}`) + "," + running, crashLoop: looped("app", now)},
		{name: "Never, and a rule for every other code", spec: `"containers":[` + rules("NotIn") + `]`, containers: ran("app", 7, ended(1, "Error", now), `{}`) + "," + running, crashLoop: looped("app", now)},
		{name: "Never, a rule for every other code, ended with 0", spec: `"containers":[` + rules("NotIn") + `]`, containers: ran("app", 7, ended(0, "Completed", now), `{}`) + "," + running, crashLoop: looped("app", now)},
		{name: "a Pod that never restarts", spec: `"restartPolicy":"Never","containers":[{"name":"app"},{"name":"main"}]`, containers: ran("app", 7, ended(1, "Error", now), `{}`) + "," + running},
		{name: "completed under OnFailure after failures", spec: `"restartPolicy":"OnFailure","containers":[{"name":"app"},{"name":"main"}]`,
			containers: ran("app", 7, ended(0, "Completed", now), ended(1, "Error", before)) + "," + running},
		{name: "an init container that recovered", init: ran("app", 7, ended(0, "Completed", now), ended(1, "Error", before)), containers: running},
		{name: "a current loop behind an old one", containers: ran("first", 3, runs, ended(2, "Error", old)) + "," + ran("second", 7, `{"waiting":{"reason":"CrashLoopBackOff"}}`, ended(2, "Error", now)),
			crashLoop: looped("second", now)},
		// One container is named while its loop is current, and the fact is as new as the newest end: the check must not drop the loop of one for the age of another's.
		{name: "a current loop behind one that has run long since", containers: ran("first", 7, `{"running":{"startedAt":"`+old+`"}}`, `{}`) + "," + ran("second", 7, `{"waiting":{"reason":"CrashLoopBackOff"}}`, ended(2, "Error", now)),
			crashLoop: looped("second", now)},
		{name: "two current loops", containers: ran("first", 7, runs, ended(2, "Error", before)) + "," + ran("second", 7, runs, ended(2, "Error", now)), crashLoop: looped("first", now)},
		{name: "two memory loops by turns", containers: ran("first", 3, runs, ended(137, "OOMKilled", "2026-12-30T16:35:00Z")) + "," + ran("second", 3, runs, ended(137, "OOMKilled", now)), oom: looped("first", now)},
		{name: "a current memory loop behind an old one", containers: ran("first", 3, runs, ended(137, "OOMKilled", old)) + "," + ran("second", 3, runs, ended(137, "OOMKilled", now)), oom: looped("second", now)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec := tc.spec
			if spec == "" {
				spec = `"containers":[{"name":"app"}]`
			}
			var object unstructured.Unstructured
			require.NoError(t, object.UnmarshalJSON(fmt.Appendf(nil, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"p"},"spec":{%s},"status":{"phase":"Running","initContainerStatuses":[%s],"containerStatuses":[%s]}}`,
				spec, tc.init, tc.containers)))

			facts := resource.Derive[*unstructured.Unstructured](extractor, &object).Facts

			for name, want := range map[string]map[string]string{CrashLoop: tc.crashLoop, OOMKilled: tc.oom} {
				if want == nil {
					assert.NotContains(t, facts, name)
				} else {
					assert.Equal(t, resource.StringMapFact(want), facts[name], name)
				}
			}
		})
	}
}
