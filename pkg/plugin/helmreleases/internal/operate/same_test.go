package operate

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"helm.sh/helm/v4/pkg/release/common"
)

const theThing = "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: thing, annotations: {%s}}\ndata: {color: %s}\n"

func thing(notes, color string) string {
	return strings.NewReplacer("%s}}", notes+"}}", "color: %s", "color: "+color).Replace(theThing)
}

// thingLab has the thing as an object of revision 1, and a chart with it as this hook.
func thingLab(t *testing.T, notes string) *upgradeLab {
	l := newUpgradeLab(t, map[string]string{"web/templates/thing.yaml": thing(notes, "hook")})
	l.record(3, common.StatusDeployed, second+"---\n"+thing("", "object"))
	l.install(thing("", "object"))
	return l
}

func TestAnObjectCanBecomeAHook(t *testing.T) {
	for notes, c := range map[string]struct{ does, color string }{
		"helm.sh/hook: pre-upgrade": {"none", "hook"},
		"helm.sh/hook: pre-upgrade, helm.sh/hook-delete-policy: \"before-hook-creation,hook-succeeded\"": {"none", "none"},
		"helm.sh/hook: post-upgrade": {"delete", "hook"},
		"helm.sh/hook: post-upgrade, helm.sh/hook-delete-policy: hook-succeeded": {"delete", "none"},
		"helm.sh/hook: pre-rollback": {"delete", "none"},
	} {
		t.Run(notes, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := thingLab(t, notes)
				plan := l.plans(upgradeOptions(), ofRepository(""))
				expect(t, []any{actionOf(plan, "thing"), stateOf(plan, "hookObjects"), plan["ready"]}, []any{c.does, pass, true})
				run := l.does(plan)
				expect(t, []any{run["state"], outcomeOf(run)["text"] != "", l.color("thing")}, []any{succeeded, true, c.color})
			})
		})
	}
}

// What the hook made has no marks. The rollback and the next try know it by its uid and by the stored revision.
func TestAnUpgradeThatMadeAHookOfAnObjectCanGoBackAndTryAgain(t *testing.T) {
	const pre = "helm.sh/hook: pre-upgrade"
	fails := func(l *upgradeLab) {
		var failed atomic.Bool
		l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
			if it.String() != "patch configmaps a" || it.dry || !failed.CompareAndSwap(false, true) { // The rollback may patch it.
				return false
			}
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
			return true
		}
	}
	l := thingLab(t, pre)
	o := upgradeOptions()
	o.OnFailure = RollBack
	plan := l.plans(o, ofRepository(""))
	fails(l)
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], outcomeOf(run)["rollbackReason"], l.color("thing")}, []any{failed, succeeded, "", "object"})
	expect(t, textIn(l.get(objectsAt+"thing"), "annotations", releaseName), "web")

	l = thingLab(t, pre)
	plan = l.plans(upgradeOptions(), ofRepository(""))
	fails(l)
	expect(t, l.does(plan)["state"], failed)
	l.on = nil
	plan = l.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{plan["ready"], l.does(plan)["state"], l.color("thing")}, []any{true, succeeded, "hook"})
}

func TestAHookCanBecomeAnObject(t *testing.T) {
	// The first upgrade runs the hook, and the next chart has the object.
	l := thingLab(t, "helm.sh/hook: pre-upgrade")
	expect(t, l.does(l.plans(upgradeOptions(), ofRepository("")))["state"], succeeded)
	expect(t, textIn(l.get(objectsAt+"thing"), "annotations", releaseName), "")
	o := options()
	o.To = 3
	plan := l.planned(o)
	expect(t, []any{actionOf(plan, "thing"), stateOf(plan, "ownership"), stateOf(plan, "unmarked"), plan["ready"]}, []any{change, pass, pass, true})
	expect(t, plan["notUndone"], []any{}) // It is among the changes already.
	_, _ = l.Rollback(t.Context(), l.api, shop, input(t, plan))
	expect(t, []any{l.seen()["state"], l.color("thing"), textIn(l.get(objectsAt+"thing"), "annotations", releaseName)}, []any{succeeded, "object", "web"})
}

// twoGroups serves one object by two groups. The chart of the upgrade names it by the second one.
func twoGroups(t *testing.T, color string) *upgradeLab {
	l := newUpgradeLab(t, map[string]string{"web/templates/thing.yaml": strings.Replace(thing("", color), "v1", mirrored, 1)})
	l.mirror = true
	l.record(3, common.StatusDeployed, second+"---\n"+thing("", "one"))
	l.install(thing("", "one"))
	return l
}

func rowsOf(plan map[string]any, name string) (out []string) {
	for _, o := range plan["objects"].([]any) {
		if o := o.(map[string]any); o["name"] == name {
			out = append(out, o["apiVersion"].(string)+" "+o["action"].(string))
		}
	}
	return out
}

func TestOneObjectOfTwoGroupsIsOne(t *testing.T) {
	for color, does := range map[string]string{"one": same, "two": change} {
		l := twoGroups(t, color)
		uid := textOfUID(l.lab)
		plan := l.plans(upgradeOptions(), ofRepository(""))
		expect(t, []any{rowsOf(plan, "thing"), plan["ready"]}, []any{[]string{mirrored + " " + does}, true})
		run := l.does(plan)
		expect(t, []any{run["state"], l.color("thing"), textOfUID(l.lab)}, []any{succeeded, color, uid})

		// And back, to the revision that names it by the first group.
		o := options()
		o.To = 3
		back := l.planned(o)
		expect(t, []any{rowsOf(back, "thing"), back["ready"]}, []any{[]string{"v1 " + does}, true})
		_, _ = l.Rollback(t.Context(), l.api, shop, input(t, back))
		expect(t, []any{l.seen()["state"], l.color("thing"), textOfUID(l.lab)}, []any{succeeded, "one", uid})
	}
}

func textOfUID(l lab) string { return identityOf(l.get(objectsAt + "thing")).uid }

func TestAFailedUpgradeGoesBackOverTwoGroups(t *testing.T) {
	l := twoGroups(t, "two")
	uid := textOfUID(l.lab)
	o := upgradeOptions()
	o.OnFailure = RollBack
	plan := l.plans(o, ofRepository("extra: true"))
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() != "delete configmaps new" || it.dry || l.color("thing") != "two" {
			return false
		}
		answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
		return true
	}
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], outcomeOf(run)["rollbackReason"], l.color("thing"), textOfUID(l.lab)}, []any{failed, succeeded, "", "one", uid})
}

func TestAnUninstallNamesAnObjectOfTwoGroupsOnce(t *testing.T) {
	l := newAwayLab(t)
	l.mirror = true
	l.record(3, common.StatusFailed, second+"---\n"+strings.Replace(thing("", "one"), "v1", mirrored, 1)+"---\n"+thing("", "one"))
	l.install(thing("", "one"))
	o := awayOptions()
	o.Accept = []string{"deletesData"} // Nobody knows what a custom kind holds.
	plan := l.plansAway(o)
	expect(t, []any{len(rowsOf(plan, "thing")), plan["ready"]}, []any{1, true})
	expect(t, []any{l.goesAway(plan)["state"], l.color("thing")}, []any{succeeded, "none"})
}

// Nobody can see that two rows are one object when it is gone before the upgrade.
func TestAnObjectOfTwoGroupsThatIsGoneIsMadeAgain(t *testing.T) {
	l := twoGroups(t, "two")
	delete(l.objects, objectsAt+"thing")
	plan := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{rowsOf(plan, "thing"), plan["ready"]}, []any{[]string{mirrored + " create", "v1 gone"}, true})
	run := l.does(plan)
	expect(t, []any{run["state"], l.color("thing")}, []any{succeeded, "two"})
	if !strings.Contains(results(run), "ConfigMap/thing gone") {
		t.Error(results(run))
	}
}

func TestAnObjectCanBecomeAHookOfAnotherGroup(t *testing.T) {
	made := func() *upgradeLab {
		l := newUpgradeLab(t, map[string]string{"web/templates/thing.yaml": strings.Replace(thing("helm.sh/hook: pre-upgrade", "hook"), "v1", mirrored, 1)})
		l.mirror = true
		l.record(3, common.StatusDeployed, second+"---\n"+thing("", "object"))
		l.install(thing("", "object"))
		return l
	}
	l := made()
	o := upgradeOptions()
	o.Accept = []string{"deletesData"} // Nobody knows what a custom kind holds.
	plan := l.plans(o, ofRepository(""))
	expect(t, []any{rowsOf(plan, "thing"), stateOf(plan, "hookObjects"), plan["ready"]}, []any{[]string(nil), pass, true})
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["text"] != "", l.color("thing")}, []any{succeeded, true, "hook"})

	l = made()
	o.OnFailure = RollBack
	plan = l.plans(o, ofRepository(""))
	var once atomic.Bool
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() != "patch configmaps a" || it.dry || !once.CompareAndSwap(false, true) {
			return false
		}
		answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
		return true
	}
	run = l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], outcomeOf(run)["rollbackReason"], l.color("thing")}, []any{failed, succeeded, "", "object"})
}
