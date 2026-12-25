package resource

import (
	"strings"
	"testing"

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
			}
			require.NotContains(t, mustJSON(t, last), "Back-off pulling")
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
}
