package resource

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

const (
	kindThing = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web-thing\n  annotations: {%s}\ndata: {v: %s}\n"
	kindEvent = "apiVersion: %s\nkind: Event\nmetadata: {name: web-event}\n%s\nreason: Lab\ntype: Normal\naction: Lab\nreportingInstance: x\neventTime: \"2026-12-25T00:00:00.000000Z\"\n"
	atThing   = "templates/thing.yaml"
)

// becomes is a release whose chart has another text for one object in its next version.
func becomes(t *testing.T, name, former, next string) *installLab {
	l := newInstallLab(t, name)
	l.adds(map[string]string{atThing: former})
	l.upgrade("helm")
	l.adds(map[string]string{atThing: next})
	return l
}

func (l *installLab) thing() string {
	return l.in("get", "configmap", "web-thing", "--ignore-not-found", "-o", "jsonpath={.data.v}")
}

func TestKindAnObjectBecomesAHook(t *testing.T) {
	object := fmt.Sprintf(kindThing, "", "object")
	for event, want := range map[string]string{"pre-upgrade": "none", "post-upgrade": "delete"} {
		t.Run(event, func(t *testing.T) {
			l := becomes(t, "hook-"+event, object, fmt.Sprintf(kindThing, "helm.sh/hook: "+event, "hook"))
			plan := l.upgradeLab.plan("color: blue\n", nil)
			require.Equal(t, want, doesWith(plan, "web-thing"))
			require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
			run := l.follow()
			require.NoError(t, <-l.start(plan))
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "hook blue", l.thing()+" "+l.color())

			// The rollback makes an object of it again.
			plan = l.rollbackLab.plan(1, nil)
			require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
			run = l.follow()
			require.NoError(t, <-l.start(plan))
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "object red web", l.thing()+" "+l.color()+" "+l.markOf("web-thing"))
		})
	}
	t.Run("and the upgrade fails", func(t *testing.T) {
		l := becomes(t, "hook-back", object, fmt.Sprintf(kindThing, "helm.sh/hook: pre-upgrade", "hook"))
		plan := l.upgradeLab.plan("color: blue\nimage: registry.k8s.io/pause:no-such-tag\n", map[string]any{"onFailure": "rollback"})
		require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
		run := l.follow()
		require.Error(t, <-l.start(plan))
		last := l.ends(run, "failed", "notReady")
		require.Equal(t, "succeeded", last["outcome"].(map[string]any)["rolledBack"], mustJSON(t, last["outcome"]))
		require.Equal(t, "object red web", l.thing()+" "+l.color()+" "+l.markOf("web-thing"))
	})
}

func doesWith(plan map[string]any, name string) string { return strings.Fields(does(plan, name))[0] }

func TestKindAHookBecomesAnObject(t *testing.T) {
	l := becomes(t, "hook-away", fmt.Sprintf(kindThing, "helm.sh/hook: pre-install", "hook"), fmt.Sprintf(kindThing, "", "object"))
	require.Equal(t, "hook", l.thing())
	plan := l.upgradeLab.plan("", nil)
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "object web", l.thing()+" "+l.markOf("web-thing"))
}

func TestKindOneObjectOfTwoGroups(t *testing.T) {
	const name = "groups"
	about := "{kind: ConfigMap, name: web-config, namespace: rollback-in-" + name + "}"
	core := func(note string) string {
		return fmt.Sprintf(kindEvent, "v1", "involvedObject: "+about+"\nmessage: "+note+"\nreportingComponent: lab.test/x")
	}
	l := becomes(t, name, core("old"), fmt.Sprintf(kindEvent, "events.k8s.io/v1", "regarding: "+about+"\nnote: old\nreportingController: lab.test/x"))
	uid := func() string { return l.in("get", "events.v1.", "web-event", "-o", "jsonpath={.metadata.uid}") }
	was := uid()
	rows := func(plan map[string]any) (out []string) {
		for _, o := range plan["objects"].([]any) {
			if o := o.(map[string]any); o["name"] == "web-event" {
				out = append(out, fmt.Sprint(o["apiVersion"], " ", o["action"]))
			}
		}
		return out
	}
	for _, step := range []struct {
		version string
		plan    func() map[string]any
	}{
		{"events.k8s.io/v1", func() map[string]any { return l.upgradeLab.plan("color: blue", nil) }},
		{"v1", func() map[string]any { return l.rollbackLab.plan(1, nil) }},
		{"events.k8s.io/v1", func() map[string]any {
			return l.upgradeLab.plan("image: registry.k8s.io/pause:no-such-tag\n", map[string]any{"onFailure": "rollback"})
		}},
	} {
		plan := step.plan()
		require.Len(t, rows(plan), 1, mustJSON(t, plan["objects"]))
		require.True(t, strings.HasPrefix(rows(plan)[0], step.version+" "), rows(plan)[0])
		require.NotContains(t, rows(plan)[0], "delete")
		require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
		run := l.follow()
		t.Log(<-l.start(plan)) // The last one fails, and the outcome says how.
		l.until("it ends", func() bool { return run()["ended"] != "" && run()["ended"] != nil })
		outcome := run()["outcome"].(map[string]any)
		require.Contains(t, []any{"deployed", "notReady"}, outcome["code"], mustJSON(t, outcome))
		if outcome["code"] == "notReady" {
			require.Equal(t, "succeeded", outcome["rolledBack"], mustJSON(t, outcome))
		}
		require.Equal(t, was, uid())
	}
}

// The page is open under the name before the release exists.
func TestKindAnOpenPageSeesAnInstall(t *testing.T) {
	l := newInstallLab(t, "arrives")
	l.adds(map[string]string{"templates/more.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: web-secret}\n---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: web-runs}\n"})
	page, _ := l.open(t, helm.ReleaseType, helmOpen, l.namespace+"/web")
	states := func() (out []string) {
		page.mu.Lock()
		defer page.mu.Unlock()
		for _, row := range page.rows {
			for _, o := range row.Record.Body.Map["objects"].List {
				out = append(out, o.Map["name"].String+" "+o.Map["state"].String)
			}
		}
		return out
	}
	observed := func(want int) {
		require.Eventually(t, func() bool {
			found := states()
			return len(found) == want && !strings.Contains(strings.Join(found, ","), " absent")
		}, 20*time.Second, 50*time.Millisecond, "%v", states())
	}
	require.NoError(t, <-l.start(l.plan("extra: old\n", nil)))
	observed(5)
	l.adds(map[string]string{"templates/again.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: web-later}\n"})
	require.NoError(t, <-l.start(l.upgradeLab.plan("color: blue\n", nil)))
	observed(6)
	// Somebody deletes one and makes it again. The page read it by name.
	l.in("delete", "secret", "web-later")
	l.client("helm", "upgrade", "web", l.charts+"/web-2.0.0.tgz", "--reuse-values", "--set", "replicas=0")
	observed(6)
}

func TestKindAnInstallTakesALargeDocument(t *testing.T) {
	l := newInstallLab(t, "large")
	l.adds(map[string]string{atThing: fmt.Sprintf(kindThing, "", "large") + strings.Repeat("# "+strings.Repeat("x", 1000)+"\n", 2100)})
	plan := l.plan("", nil)
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
}

// The old chart names the event by one group. It is gone before the upgrade, or the next chart has it as a hook of the other.
func TestKindAnEventOfTheOtherGroup(t *testing.T) {
	for name, c := range map[string]struct {
		notes string
		gone  bool
	}{"gone": {gone: true}, "hook": {notes: ", annotations: {helm.sh/hook: pre-upgrade}"}} {
		t.Run(name, func(t *testing.T) {
			about := "{kind: ConfigMap, name: web-config, namespace: rollback-in-event-" + name + "}"
			next := fmt.Sprintf(kindEvent, "events.k8s.io/v1", "regarding: "+about+"\nnote: new\nreportingController: lab.test/x")
			l := becomes(t, "event-"+name, fmt.Sprintf(kindEvent, "v1", "involvedObject: "+about+"\nmessage: old\nreportingComponent: lab.test/x"),
				strings.Replace(next, "name: web-event", "name: web-event"+c.notes, 1))
			if c.gone {
				l.in("delete", "events.v1.", "web-event")
			}
			plan := l.upgradeLab.plan("color: blue\n", nil)
			require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
			run := l.follow()
			require.NoError(t, <-l.start(plan))
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "new", l.in("get", "events.v1.", "web-event", "-o", "jsonpath={.message}"))
		})
	}
}
