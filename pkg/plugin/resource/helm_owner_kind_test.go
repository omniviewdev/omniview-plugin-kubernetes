package resource

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// unmark takes the marks of Helm from an object, as a person does who wants to keep it.
func (l *rollbackLab) unmark(name string) {
	l.t.Helper()
	l.in("annotate", "configmap", name, "meta.helm.sh/release-name-", "meta.helm.sh/release-namespace-")
}

func (l *rollbackLab) markOf(name string) string {
	l.t.Helper()
	return l.in("get", "configmap", name, "-o", `jsonpath={.metadata.annotations.meta\.helm\.sh/release-name}`)
}

func (l *rollbackLab) uidOf(name string) string {
	l.t.Helper()
	return l.in("get", "configmap", name, "-o", "jsonpath={.metadata.uid}")
}

func TestKindRollbackLeavesWhatIsNotOurs(t *testing.T) {
	l := newRollbackLab(t, "owner")
	l.upgrade("helm", "extra=old")
	l.upgrade("helm", "color=blue", "extra=new")
	l.unmark("web-new")
	uid := l.uidOf("web-new")
	plan := l.plan(1, nil)
	require.Contains(t, does(plan, "web-new"), "notOurs", mustJSON(t, plan["objects"]))
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, uid, l.uidOf("web-new"))
	require.Equal(t, "red", l.color())
}

func TestKindRollbackTakesOverWithAYes(t *testing.T) {
	l := newRollbackLab(t, "takeover")
	l.two("helm")
	l.unmark("web-config")
	plan := l.plan(1, nil)
	require.Contains(t, checkOf(plan, "unmarked"), "fail: ConfigMap/web-config")
	require.Equal(t, false, plan["ready"])
	plan = l.plan(1, map[string]any{"accept": []any{"unmarked"}})
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "red", l.color())
	require.Equal(t, "web", l.markOf("web-config"))
}

func TestKindUpgradeLeavesWhatIsNotOurs(t *testing.T) {
	l := newUpgradeLab(t, "owner", "extra=old")
	// A person made one of their own with the name.
	l.in("delete", "configmap", "web-old")
	l.in("create", "configmap", "web-old", "--from-literal=mine=yes")
	l.unmark("web-config")
	uid := l.uidOf("web-old")
	plan := l.plan("color: blue\nextra: new\n", map[string]any{"accept": []any{"unmarked"}})
	require.Contains(t, does(plan, "web-old"), "notOurs", mustJSON(t, plan["objects"]))
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, []string{uid, "blue", "web"}, []string{l.uidOf("web-old"), l.color(), l.markOf("web-config")})
}

// The upgrade leaves the object, and the rollback after the failure has it in its manifest.
func TestKindUpgradeGoesBackOverWhatIsNotOurs(t *testing.T) {
	l := newUpgradeLab(t, "back", "extra=old")
	l.unmark("web-old")
	uid := l.uidOf("web-old")
	values := "color: blue\nextra: new\nimage: registry.k8s.io/pause:no-such-tag\n"
	options := map[string]any{"onFailure": "rollback"}
	plan := l.plan(values, options)
	require.Contains(t, does(plan, "web-old"), "notOurs")
	require.Contains(t, checkOf(plan, "unmarked"), "fail: ConfigMap/web-old")
	require.Equal(t, false, plan["ready"])
	options["accept"] = []any{"unmarked"}
	plan = l.plan(values, options)
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
	run := l.follow()
	require.Error(t, <-l.start(plan))
	last := l.ends(run, "failed", "notReady")
	require.Equal(t, "succeeded", last["outcome"].(map[string]any)["rolledBack"], mustJSON(t, last["outcome"]))
	require.Equal(t, []string{uid, "red", ""}, []string{l.uidOf("web-old"), l.color(), l.in("get", "configmap", "web-new", "--ignore-not-found")})
}

// A yes is for the objects that the plan named. Somebody makes one of them anew, with the same content.
func TestKindAYesIsForOneObjectOnly(t *testing.T) {
	l := newRollbackLab(t, "yes")
	l.two("helm")
	l.unmark("web-config")
	anew := func() {
		body := l.in("get", "configmap", "web-config", "-o", "jsonpath={.data.color}")
		l.in("delete", "configmap", "web-config")
		l.in("create", "configmap", "web-config", "--from-literal=color="+body)
	}
	without := l.plan(1, nil)
	yes := map[string]any{"accept": yesesOf(without, []any{"unmarked"})}
	plan := l.plan(1, yes)
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
	anew()
	uid := l.uidOf("web-config")
	run := l.follow()
	require.Error(t, <-l.start(plan))
	last := l.ends(run, "refused", "planDiffers")
	require.Contains(t, last["outcome"].(map[string]any)["text"], "changed since the plan was made")
	require.Equal(t, []string{uid, "blue", ""}, []string{l.uidOf("web-config"), l.color(), l.markOf("web-config")})

	plan = l.plan(1, yes)
	require.Equal(t, false, plan["ready"], "the yes was for another object")
	require.Contains(t, checkOf(plan, "unmarked"), "fail: ConfigMap/web-config")
	plan = l.plan(1, map[string]any{"accept": []any{"unmarked"}})
	run = l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, []string{uid, "red", "web"}, []string{l.uidOf("web-config"), l.color(), l.markOf("web-config")})
}
