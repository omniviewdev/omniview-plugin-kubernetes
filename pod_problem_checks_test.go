package kubernetes_test

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/check/eval"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

var podChecks = []string{"pod.restarts", "pod.image-pull", "pod.container-config", "pod.crash-loop", "pod.oom-killed", "pod.unschedulable", "pod.not-ready", "pod.stuck-creating", "pod.stuck-terminating", "pod.failed"}

var checkedAt = time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

func ago(d time.Duration) string { return checkedAt.Add(-d).Format(time.RFC3339) }

type podOf map[string]any

func brokenPod(created time.Duration, status map[string]any) podOf {
	// A Pod says since when its containers are not ready: from its start, where the case says nothing else.
	if _, said := status["conditions"]; !said {
		status["conditions"] = []any{map[string]any{"type": "ContainersReady", "status": "False", "lastTransitionTime": ago(created)}}
	}
	return podOf{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{
		"name": "web-1", "namespace": "shop", "creationTimestamp": ago(created), "labels": map[string]any{"pod-template-hash": "5d8f"},
		"ownerReferences": []any{map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "web-5d8f", "uid": "u", "controller": true}},
	}, "status": status}
}

func waits(name, reason, message string) map[string]any {
	return map[string]any{"name": name, "image": "shop/" + name + ":nope", "ready": false, "restartCount": int64(0),
		"state": map[string]any{"waiting": map[string]any{"reason": reason, "message": message}}}
}

func stopped(restarts int64, reason string, since time.Duration) map[string]any {
	return map[string]any{"name": "app", "image": "shop/app:1", "ready": false, "restartCount": restarts,
		"state":     map[string]any{"waiting": map[string]any{"reason": "CrashLoopBackOff"}},
		"lastState": map[string]any{"terminated": map[string]any{"reason": reason, "exitCode": int64(1), "finishedAt": ago(since)}}}
}

func containers(statuses ...any) map[string]any {
	return map[string]any{"phase": "Pending", "containerStatuses": statuses}
}

// found is what the checks find on a Pod, from the facts the plugin derives of it: each firing check and its sentence.
func found(t *testing.T, pod podOf) (map[string]string, *resource.DerivedFacts) {
	t.Helper()
	fired, _, derived := findings(t, pod)
	return fired, derived
}

// findings is found, and of each firing check the sentence and the evidence together, which a host compares to tell whether a problem is still the one.
func findings(t *testing.T, pod podOf) (fired, said map[string]string, derived *resource.DerivedFacts) {
	t.Helper()
	said = map[string]string{}
	derived = resource.Derive[*unstructured.Unstructured](facts.NewNative("", "pods", "Pod", facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster"), &unstructured.Unstructured{Object: pod})
	require.NotNil(t, derived)
	library, issues := eval.Compile(pluginid.ID, workloadPack(t))
	require.Empty(t, issues)
	evaluator := eval.NewEvaluator(shown{})
	evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts)})
	fired = map[string]string{}
	for _, id := range podChecks {
		compiled, ok := library.Check(pluginid.ID + "/" + id)
		require.True(t, ok, id)
		require.Empty(t, compiled.Data().Needs, "%s reads no body", id)
		program, problems := compiled.Program(eval.Env{})
		require.Empty(t, problems, id)
		out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: checkedAt}, nil)
		require.NoError(t, err)
		require.Len(t, out, 1)
		require.NotEqual(t, check.OutcomeUnknown, out[0].Result.Outcome, "%s: %s %s", id, out[0].Result.Reason, out[0].Result.Detail)
		if out[0].Result.Outcome == check.OutcomeFire {
			fired[id] = out[0].Result.Message
			evidence, err := json.Marshal(out[0].Result.Evidence)
			require.NoError(t, err)
			said[id] = out[0].Result.Message + " " + string(evidence)
		}
	}
	return fired, said, derived
}

// The checks say what stops a Pod from the facts derived of it alone, each cause by its own check, and nothing of the first moments of a start.
func TestWhatStopsAPodIsToldFromItsFacts(t *testing.T) {
	old := 30 * time.Minute
	healthy := map[string]any{"phase": "Running", "containerStatuses": []any{map[string]any{"name": "app", "ready": true, "restartCount": int64(0), "state": map[string]any{"running": map[string]any{}}}}}
	recovered := stopped(9, "Error", 48*time.Hour)
	recovered["state"] = map[string]any{"running": map[string]any{}}
	for _, tc := range []struct {
		name string
		pod  podOf
		want map[string]string
	}{
		{name: "healthy", pod: brokenPod(old, healthy)},
		{name: "an image", pod: brokenPod(old, containers(waits("app", "ImagePullBackOff", ""))),
			want: map[string]string{"pod.image-pull": "The image shop/app:nope of container app cannot be pulled (ImagePullBackOff)."}},
		{name: "an image of an init container", pod: brokenPod(old, map[string]any{"initContainerStatuses": []any{waits("migrate", "ErrImagePull", "")}, "containerStatuses": []any{waits("app", "PodInitializing", "")}}),
			want: map[string]string{"pod.image-pull": "The image shop/migrate:nope of container migrate cannot be pulled (ImagePullBackOff)."}},
		{name: "a secret", pod: brokenPod(old, containers(waits("app", "CreateContainerConfigError", `secret "db" not found`))),
			want: map[string]string{"pod.container-config": `Container app cannot be started: secret "db" not found`}},
		{name: "a loop", pod: brokenPod(old, containers(stopped(9, "Error", 2*time.Minute))),
			want: map[string]string{"pod.crash-loop": "Container app keeps stopping."}},
		{name: "memory", pod: brokenPod(old, containers(stopped(3, "OOMKilled", 20*time.Minute))),
			want: map[string]string{"pod.oom-killed": "Container app is killed again and again because memory ran out."}},
		{name: "no node", pod: brokenPod(old, map[string]any{"phase": "Pending", "conditions": []any{map[string]any{"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "message": "0/3 nodes are available.", "lastTransitionTime": ago(10 * time.Minute)}}}),
			want: map[string]string{"pod.unschedulable": "No node can take the Pod: 0/3 nodes are available."}},
		{name: "restarts long past", pod: brokenPod(old, containers(recovered)),
			want: map[string]string{"pod.restarts": ""}},
		{name: "a first pull", pod: brokenPod(40*time.Second, containers(waits("app", "ErrImagePull", "")))},
		{name: "a node on its way", pod: brokenPod(old, map[string]any{"phase": "Pending", "conditions": []any{map[string]any{"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "lastTransitionTime": ago(2 * time.Minute)}}})},
		{name: "one crash", pod: brokenPod(old, containers(stopped(1, "Error", time.Minute)))},
		{name: "done", pod: brokenPod(old, map[string]any{"phase": "Succeeded", "containerStatuses": []any{waits("app", "ImagePullBackOff", "")}})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fired, derived := found(t, tc.pod)
			want := tc.want
			if want == nil {
				want = map[string]string{}
			}
			assert.Equal(t, want, fired)
			if tc.name == "healthy" || tc.name == "done" {
				assert.NotContains(t, derived.Facts, "ownerName", "a Pod with nothing wrong costs nothing more")
			} else if len(want) > 0 && tc.name != "restarts long past" {
				assert.Equal(t, resource.StringFact("web"), derived.Facts["ownerName"])
				assert.Equal(t, resource.StringFact("Deployment"), derived.Facts["ownerKind"])
			}
		})
	}
}

type derivedFacts map[string]resource.FactValue

func (f derivedFacts) Lookup(name string) (resource.FactValue, bool) {
	value, ok := f[name]
	return value, ok
}

// shown keeps every value of a finding, as a host does of a Pod.
type shown struct{}

func (shown) Redact(_ context.Context, _ *eval.Subject, _ string, value json.RawMessage) (json.RawMessage, error) {
	return value, nil
}

func exitedWith(code int64, container map[string]any) map[string]any {
	container["lastState"].(map[string]any)["terminated"].(map[string]any)["exitCode"] = code
	return container
}

// A problem that stays says the same at every restart and every pull: a host ends a snooze "when it changes" by the sentence and the evidence.
func TestAProblemThatStaysSaysTheSame(t *testing.T) {
	old := 30 * time.Minute
	for _, tc := range []struct {
		check         string
		before, after map[string]any
	}{
		{check: "pod.crash-loop", before: containers(stopped(3, "Error", 8*time.Minute)), after: containers(exitedWith(137, stopped(4, "Error", time.Minute)))},
		{check: "pod.oom-killed", before: containers(stopped(2, "OOMKilled", 8*time.Minute)), after: containers(stopped(3, "OOMKilled", time.Minute))},
		{check: "pod.image-pull", before: containers(waits("app", "ErrImagePull", "a")), after: containers(waits("app", "ImagePullBackOff", "b"))},
	} {
		t.Run(tc.check, func(t *testing.T) {
			_, before, _ := findings(t, brokenPod(old, tc.before))
			_, after, _ := findings(t, brokenPod(old, tc.after))
			require.Contains(t, before, tc.check, "%v", before)
			assert.Equal(t, before[tc.check], after[tc.check])
		})
	}
}

// A Pod that is on its way out, or that is over, is not listed for its restarts, whatever it is of: what it is listed for, if anything, is that.
func TestAPodThatIsLeavingOrOverIsNotListedForItsRestarts(t *testing.T) {
	restarted := func(phase, reason string) podOf {
		return brokenPod(30*time.Minute, map[string]any{"phase": phase, "reason": reason, "containerStatuses": []any{stopped(9, "Error", time.Minute)},
			"conditions": []any{map[string]any{"type": "DisruptionTarget", "status": "True", "lastTransitionTime": ago(time.Minute)}}})
	}
	ofJob := func(pod podOf) podOf {
		pod["metadata"].(map[string]any)["ownerReferences"] = []any{map[string]any{"apiVersion": "batch/v1", "kind": "Job", "name": "migrate", "uid": "u", "controller": true}}
		return pod
	}
	deleted := brokenPod(30*time.Minute, containers(stopped(9, "Error", time.Minute)))
	deleted["metadata"].(map[string]any)["deletionTimestamp"] = ago(10 * time.Minute)
	for name, tc := range map[string]struct {
		pod  podOf
		said string
	}{
		"being deleted":           {pod: deleted, said: "pod.stuck-terminating"},
		"evicted":                 {pod: restarted("Failed", "Evicted"), said: "pod.failed"},
		"a Job's, failed":         {pod: ofJob(restarted("Failed", "BackoffLimitExceeded"))},
		"a Job's, that succeeded": {pod: ofJob(restarted("Succeeded", ""))},
	} {
		t.Run(name, func(t *testing.T) {
			fired, _ := found(t, tc.pod)
			want := []string{}
			if tc.said != "" {
				want = append(want, tc.said)
			}
			assert.ElementsMatch(t, want, slices.Collect(maps.Keys(fired)))
		})
	}
}

// A command that cannot be run is listed once, and says the same whether the kubelet is trying it or waiting to.
func TestACommandThatCannotBeRunIsListedOnce(t *testing.T) {
	failed := func(state map[string]any, restarts int64) map[string]any {
		return containers(map[string]any{"name": "app", "image": "shop/app:1", "restartCount": restarts, "state": state,
			"lastState": map[string]any{"terminated": map[string]any{"reason": "StartError", "exitCode": int64(128), "message": "failed to create task " + ago(0), "finishedAt": ago(time.Minute)}}})
	}
	waiting := func(reason string) map[string]any {
		return map[string]any{"waiting": map[string]any{"reason": reason, "message": "back-off " + reason}}
	}
	var first map[string]string
	for _, status := range []map[string]any{
		failed(waiting("RunContainerError"), 1),
		failed(waiting("CrashLoopBackOff"), 7),
		failed(map[string]any{"terminated": map[string]any{"reason": "StartError", "exitCode": int64(128)}}, 8),
	} {
		fired, said, _ := findings(t, brokenPod(30*time.Minute, status))
		require.Len(t, fired, 1, "%v", fired)
		assert.Equal(t, "Container app cannot be started: the runtime cannot run its command.", fired["pod.container-config"])
		if first == nil {
			first = said
		}
		assert.Equal(t, first, said)
	}
}
