package resource

import (
	"slices"
	"strings"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

const kindSets = `apiVersion: apps/v1
kind: %KIND%
metadata: {name: web-set}
spec:
  selector: {matchLabels: {app: set}}
  template:
    metadata: {labels: {app: set}}
    spec:
      terminationGracePeriodSeconds: 0
      containers: [{name: app, image: "{{ .Values.image }}"}]
`

// rolled is the item of a workload in the rollout of a run.
func rolled(t *testing.T, run any, name string) map[string]any {
	t.Helper()
	rollout, _ := run.(map[string]any)["rollout"].(map[string]any)
	require.NotNil(t, rollout, mustJSON(t, run))
	for _, item := range rollout["items"].([]any) {
		if item := item.(map[string]any); item["name"] == name {
			return item
		}
	}
	require.Fail(t, "not in the rollout", "%s %s", name, mustJSON(t, rollout))
	return nil
}

func pods(item map[string]any, side string) []any {
	of, _ := item[side].(map[string]any)
	items, _ := of["items"].([]any)
	return items
}

// tells says that the activity of the host has the workloads as the run has them, each Pod with the way to it.
func (l *rollbackLab) tells(run map[string]any, part string, names ...string) {
	l.t.Helper()
	require.NotNil(l.t, l.activity)
	without := *l.activity
	without.Log = nil // The one place for what a program wrote.
	activity := &without
	require.NotContains(l.t, mustJSON(l.t, activity), "canary")
	require.NotContains(l.t, mustJSON(l.t, activity), "Back-off pulling")
	for _, name := range names {
		item := rolled(l.t, run, name)
		at := slices.IndexFunc(activity.Groups, func(g resourcev2.ActivityGroup) bool {
			return g.Title == name && strings.HasPrefix(g.Phase, "rollback/") == (part != "")
		})
		require.GreaterOrEqual(l.t, at, 0, "%s in %s", name, mustJSON(l.t, activity))
		group, fresh := activity.Groups[at], item["new"].(map[string]any)
		require.Equal(l.t, []any{item["kind"], fresh["failing"], fresh["done"]}, []any{group.Kind, int64(group.Failed), int64(group.Done)}, mustJSON(l.t, group))
		for _, pod := range pods(item, "new") {
			pod := pod.(map[string]any)
			at := slices.IndexFunc(activity.Items, func(i resourcev2.ActivityItem) bool { return i.ID == part+pod["uid"].(string) })
			require.GreaterOrEqual(l.t, at, 0, mustJSON(l.t, activity))
			it := activity.Items[at]
			require.Equal(l.t, []any{group.ID, pod["name"], pod["word"] == "failing", "host"}, []any{it.Group, it.Resource.Address.ID, it.State == resourcev2.ActivityFailed, it.Resource.Address.Authority})
			if reason, _ := pod["reason"].(string); reason != "" {
				require.Equal(l.t, reason, it.Reason)
			}
		}
	}
	l.t.Logf("%d bytes: %s", len(mustJSON(l.t, activity)), mustJSON(l.t, activity.Phases))
}

// The new Pods cannot pull their image, and the old ones go on. The rollback has a rollout of its own.
func TestKindARunShowsItsPods(t *testing.T) {
	// Kubernetes never replaces the broken Pod of a StatefulSet by itself, so that one is not rolled back here.
	for kind, failure := range map[string]string{"StatefulSet": "leave", "DaemonSet": "rollback"} {
		t.Run(kind, func(t *testing.T) {
			l := newInstallLab(t, "rollout-"+strings.ToLower(kind))
			l.adds(map[string]string{atThing: strings.Replace(kindSets, "%KIND%", kind, 1)})
			l.upgrade("helm")
			l.in("rollout", "status", "deployment/web", "--timeout=60s")
			l.in("rollout", "status", strings.ToLower(kind)+"/web-set", "--timeout=60s")
			run := l.follow()
			require.Error(t, <-l.start(l.upgradeLab.plan("color: blue\nimage: registry.k8s.io/pause:no-such-tag\n", map[string]any{"onFailure": failure})))
			last := l.ends(run, "failed", "notReady")
			for _, name := range []string{"web", "web-set"} {
				item := rolled(t, last, name)
				require.Equal(t, true, item["sided"], mustJSON(t, item))
				require.NotEmpty(t, pods(item, "new"), mustJSON(t, item))
				bad := pods(item, "new")[0].(map[string]any)
				require.Equal(t, "failing", bad["word"], mustJSON(t, bad))
				require.Contains(t, []any{"ImagePullBackOff", "ErrImagePull"}, bad["reason"])
				require.Equal(t, "The registry has no such image.", bad["why"])
			}
			require.Len(t, pods(rolled(t, last, "web"), "old"), 1, "the old Pod goes on beside the new one")
			if failure == "rollback" {
				require.Equal(t, "succeeded", last["outcome"].(map[string]any)["rolledBack"], mustJSON(t, last["outcome"]))
				require.NotNil(t, rolled(t, last["rollback"], "web-set"))
				require.Equal(t, "Not ready: DaemonSet/web-set and Deployment/web within 1 minute. Rolled back to r1 (r3).", last["text"])
			}
			require.NotContains(t, mustJSON(t, last), "Back-off pulling")
			l.tells(last, "", "web", "web-set")
			if failure == "rollback" {
				l.tells(last["rollback"].(map[string]any), "rollback/", "web", "web-set")
			}
		})
	}
}

func TestKindARunShowsThePodOfAHook(t *testing.T) {
	l := newUpgradeLab(t, "hookpod")
	run := l.follow()
	require.Error(t, <-l.start(l.plan("color: blue\nevent: pre-upgrade\nhook: \"echo canary-log; sleep 2; exit 3\"\n", nil)))
	last := l.ends(run, "failed", "hookFailed")
	item := rolled(t, last, "web-hook")
	require.Equal(t, "pre-upgrade", item["hook"])
	require.Equal(t, map[string]any{"failed": int64(1), "limit": int64(1)}, item["attempts"], mustJSON(t, item))
	require.Len(t, pods(item, "new"), 1)
	pod := pods(item, "new")[0].(map[string]any)
	require.Equal(t, []any{"failing", int64(3), "hook"}, []any{pod["word"], pod["exitCode"], pod["container"]}, mustJSON(t, pod))
	require.NotContains(t, mustJSON(t, last), "canary-log")
	l.tells(last, "", "web-hook")
	require.Equal(t, []string{pod["name"].(string) + " / hook", "canary-log"}, l.activity.Log)
}

// The new Pod crashes, and the rollback works. The Pod that crashed takes its time to go.
func TestKindARunHasTheLastLinesOfACrash(t *testing.T) {
	l := newInstallLab(t, "lines")
	l.adds(map[string]string{atThing: `apiVersion: apps/v1
kind: Deployment
metadata: {name: web-lines}
spec:
  replicas: 1
  selector: {matchLabels: {app: lines}}
  template:
    metadata: {labels: {app: lines}, annotations: {color: "{{ .Values.color }}"}}
    spec:
      terminationGracePeriodSeconds: 25
      containers:
      - {name: beside, image: "docker.io/kindest/local-path-helper:v20241212-8ac705d0", command: [bash, -c, "trap : TERM; echo canary-beside; while :; do read -rt 1 <> <(:) || :; done"]}
      - {name: app, image: "docker.io/kindest/local-path-helper:v20241212-8ac705d0", command: [bash, -c, "if [ {{ .Values.color }} = red ]; then while :; do read -rt 1 <> <(:) || :; done; fi; echo canary-start; echo 'FATAL: canary-password refused'; echo bye; exit 3"]}
`})
	l.upgrade("helm")
	l.in("rollout", "status", "deployment/web-lines", "--timeout=60s")
	run := l.follow()
	require.Error(t, <-l.start(l.upgradeLab.plan("color: blue\n", map[string]any{"onFailure": "rollback"})))
	last := l.ends(run, "failed", "notReady")
	require.Equal(t, "Not ready: Deployment/web-lines within 1 minute. Rolled back to r1 (r3).", last["text"])
	require.Len(t, l.activity.Log, 3)
	require.Regexp(t, `^web-lines-\S+ / app$`, l.activity.Log[0])
	require.Equal(t, []string{"FATAL: canary-password refused", "bye"}, l.activity.Log[1:])
	require.NotContains(t, mustJSON(t, last), "canary-")
	l.tells(last, "", "web-lines")
	going := 0
	for _, it := range l.activity.Items {
		require.NotContains(t, []string{"Terminating", "ContainersNotReady"}, it.Reason)
		if it.Reason == "Going away" {
			going++
			require.Equal(t, resourcev2.ActivitySkipped, it.State)
		}
		require.False(t, strings.HasPrefix(it.ID, "rollback/") && it.State == resourcev2.ActivityFailed, mustJSON(t, it))
	}
	require.Equal(t, 1, going, mustJSON(t, l.activity.Items))
}

// Without a probe a container is ready until it crashes once more, and a run can end in any second of that.
func TestKindARunRemembersACrash(t *testing.T) {
	l := newInstallLab(t, "crash")
	l.adds(map[string]string{atThing: `apiVersion: apps/v1
kind: Deployment
metadata: {name: web-crash}
spec:
  minReadySeconds: 20
  replicas: 1
  selector: {matchLabels: {app: crash}}
  template:
    metadata: {labels: {app: crash}}
    spec:
      terminationGracePeriodSeconds: 0
      containers: [{name: app, image: "docker.io/kindest/local-path-helper:v20241212-8ac705d0", command: [bash, -c, "read -rt {{ .Values.stays }} <> <(:) || :; exit 1"]}]
`})
	run := l.follow()
	done := l.start(l.plan("stays: 4\n", nil))
	states := make(map[string]bool)
	l.until("it runs again after a crash", func() bool {
		rollout, _ := run()["rollout"].(map[string]any)
		if rollout == nil {
			return false
		}
		for _, item := range rollout["items"].([]any) {
			if item := item.(map[string]any); item["name"] == "web-crash" && len(pods(item, "new")) == 1 {
				pod, side := pods(item, "new")[0].(map[string]any), item["new"].(map[string]any)
				if pod["restarts"].(int64) > 0 {
					require.Equal(t, []any{int64(1), int64(1), "app"}, []any{side["failing"], pod["exitCode"], pod["container"]}, mustJSON(t, item))
					states[pod["word"].(string)] = true
				}
			}
		}
		return states["ready"] && states["failing"]
	})
	l.stop(run)
	require.Error(t, <-done)
	last := l.ends(run, "stopped", "stoppedByPerson")
	require.Equal(t, int64(1), rolled(t, last, "web-crash")["new"].(map[string]any)["failing"], mustJSON(t, last["rollout"]))
	require.Equal(t, resourcev2.ActivitySkipped, l.activity.Phases[len(l.activity.Phases)-2].State, mustJSON(t, l.activity.Phases))
	require.Equal(t, "host", l.activity.Items[0].Resource.Address.Authority, "an install has no reference of its own")
}
