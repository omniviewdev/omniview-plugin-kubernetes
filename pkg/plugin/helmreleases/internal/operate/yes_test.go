package operate

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

type changing func(context.Context, host.Connection, Key, map[string]any) (map[string]any, error)

// Nothing here asks a person. The plugin itself starts no change that lacks a yes, whatever the caller sends: neither the
// plan without the yes, nor that plan with the input of one that has it, nor the latter without what was agreed to.
func TestAChangeWithoutItsYesIsRefused(t *testing.T) {
	noDry := func(what string) func(lab) {
		return func(l lab) {
			l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
				if !c.dry || !strings.HasPrefix(c.String(), what) {
					return false
				}
				answer(w, 400, problem(400, "BadRequest", `admission webhook "x.example.com" does not support dry run`))
				return true
			}
		}
	}
	flux := func(l lab) {
		l.put(objectsAt+"a", func(o map[string]any) {
			metadataOf(o)["labels"].(map[string]any)["helm.toolkit.fluxcd.io/name"] = "web"
		})
	}
	blind := func(l lab) { l.blindFor("configmaps") }
	unmarked := func(l lab) { l.put(objectsAt+"a", unmark) }
	theirs := func(l lab) { l.theirs() }
	back := func(given func(lab), change ...func(*release.Release)) func(*testing.T) (lab, changing, func(...string) map[string]any) {
		return func(t *testing.T) (lab, changing, func(...string) map[string]any) {
			l := newLab(t, change...)
			given(l)
			return l, l.Rollback, func(yes ...string) map[string]any { return l.planned(agreeing(options(), yes)) }
		}
	}
	up := func(given func(lab), files map[string]string) func(*testing.T) (lab, changing, func(...string) map[string]any) {
		return func(t *testing.T) (lab, changing, func(...string) map[string]any) {
			l := newUpgradeLab(t, files)
			given(l.lab)
			return l.lab, l.Upgrade, func(yes ...string) map[string]any {
				return l.plans(agreeing(upgradeOptions(), yes), ofRepository(""))
			}
		}
	}
	fresh := func(given func(lab), files map[string]string) func(*testing.T) (lab, changing, func(...string) map[string]any) {
		return func(t *testing.T) (lab, changing, func(...string) map[string]any) {
			l := newInstallLab(t, files)
			given(l.lab)
			return l.lab, l.Install, func(yes ...string) map[string]any { return l.plans(agreeing(installOptions(), yes), "") }
		}
	}
	away := func(given func(lab), change ...func(*release.Release)) func(*testing.T) (lab, changing, func(...string) map[string]any) {
		return func(t *testing.T) (lab, changing, func(...string) map[string]any) {
			l := newAwayLab(t, change...)
			given(l)
			return l, l.Uninstall, func(yes ...string) map[string]any { return l.plansAway(agreeing(awayOptions(), yes)) }
		}
	}
	const claim = "---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n"
	claims := func(l lab) { l.install(claim) }
	hook := map[string]string{"web/templates/h.yaml": strings.ReplaceAll(freshHook, "install", "upgrade")}
	for yes, changes := range map[string]map[string]func(*testing.T) (lab, changing, func(...string) map[string]any){
		"otherStore":  {"rollback": back(blind), "upgrade": up(blind, nil), "install": fresh(blind, nil), "uninstall": away(blind)},
		"hookObjects": {"rollback": back(theirs, hooked(release.HookPreRollback)), "upgrade": up(theirs, hook), "uninstall": away(theirs, hooked(release.HookPreDelete))},
		"unmarked":    {"rollback": back(unmarked), "upgrade": up(unmarked, nil)},
		"manager":     {"rollback": back(flux), "upgrade": up(flux, nil), "uninstall": away(flux)},
		"dryRun":      {"rollback": back(noDry("patch configmaps a")), "upgrade": up(noDry("patch configmaps a"), nil), "install": fresh(noDry("create configmaps a"), nil), "uninstall": away(noDry("delete configmaps a"))},
		"hooks":       {"rollback": back(noDry("create jobs"), hooked(release.HookPreRollback)), "upgrade": up(noDry("create jobs"), hook), "install": fresh(noDry("create jobs"), map[string]string{"web/templates/h.yaml": freshHook}), "uninstall": away(noDry("patch jobs"), hooked(release.HookPreDelete))},
		"crds":        {"install": fresh(noDry("create customresourcedefinitions"), map[string]string{"web/crds/w.yaml": widgets})},
		"deletesData": {"uninstall": away(claims, func(r *release.Release) { r.Manifest += claim })},
	} {
		for name, begin := range changes {
			t.Run(yes+" "+name, func(t *testing.T) {
				l, run, plans := begin(t)
				without := plans()
				it := checkIn(without, yes)
				expect(t, []any{it["blocks"], without["ready"], without["execute"]}, []any{true, false, nil})
				with := plans(yes)
				expect(t, []any{checkIn(with, yes)["blocks"], with["ready"]}, []any{false, true})
				agreed := input(t, with)
				named := map[string]string{"deletesData": "deletesData"}[yes]
				if named == "" {
					named = "accepted"
				}
				if text, _ := agreed[named].(string); text == "" {
					t.Fatal("the input does not say what was agreed to: ", agreed)
				}
				l.reset()
				forged, bare, other := maps.Clone(agreed), maps.Clone(agreed), maps.Clone(agreed)
				forged["plan"], forged["digest"] = without["plan"], without["digest"]
				delete(bare, named)
				other[named] = "something else"
				for _, given := range []map[string]any{{"plan": without["plan"], "digest": without["digest"]}, forged, bare, other} {
					if _, err := run(t.Context(), l.api, shop, given); err == nil {
						t.Error("it ran with ", given)
					}
				}
				expect(t, []any{l.wrote(), l.Run(shop) == nil}, []any{[]string(nil), true})
				op := map[string]*operation{"rollback": rollbacks, "upgrade": upgrades, "install": installs, "uninstall": uninstalls}[name]
				if p, err := l.approve(shop, agreed, op); err != nil {
					t.Error("the plan that has the yes was refused as well: ", err)
				} else {
					l.giveBack(p)
				}
			})
		}
	}
}

func agreeing(o Options, yes []string) Options {
	o.Accept = append(o.Accept, yes...)
	return o
}

// asksFor is the check that a yes is asked for.
func asksFor(check map[string]any) string {
	id, _, _ := strings.Cut(fmt.Sprint(check["accept"]), "@")
	return id
}

// saysYes has a person say yes to the checks that the options name: as a page does it, with what a plan without them asks for.
func saysYes(o Options, plan func(Options) (map[string]any, error)) Options {
	var given, bare []string
	for _, yes := range o.Accept {
		if strings.Contains(yes, "@") {
			given = append(given, yes)
		} else {
			bare = append(bare, yes)
		}
	}
	if o.Accept = given; len(bare) == 0 {
		return o
	}
	if answer, err := plan(o); err == nil {
		for _, id := range bare {
			if yes, _ := checkIn(answer, id)["accept"].(string); yes != "" {
				o.Accept = append(o.Accept, yes)
			}
		}
	}
	return o
}

// What waits for the namespace or a definition of the same install, and what Helm does with its own fields, is no risk that a
// person could judge.
func TestWhatIsOnlyNotTriedYetNeedsNoYes(t *testing.T) {
	w := &work{op: rollbacks}
	w.notTried(&object{}, told{untried: true, own: true})
	dry := check{id: "dryRun", state: unknown, blocks: true}
	w.asksOfDry(&dry)
	expect(t, []any{dry.stops(), dry.accept, len(w.untried)}, []any{false, "", 1})
	w.notTried(&object{}, told{untried: true})
	w.agreed = agreement{}
	w.asksOfDry(&dry) // The rollback after a failure.
	expect(t, dry.stops(), false)
	w.agreed = nil
	w.asksOfDry(&dry)
	expect(t, []any{dry.stops(), strings.HasPrefix(dry.accept, "dryRun@")}, []any{true, true})
}

// anew has another object take the place of one, with the same content.
func (l lab) anew(path string) {
	l.put(path, func(o map[string]any) { metadataOf(o)["uid"] = "another" })
}

// A person says yes to the objects of a plan. One of the same name that came later is not among them, also when the next
// plan says the same words of it.
func TestAYesHoldsForTheObjectsItWasGivenFor(t *testing.T) {
	const claim = "---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n"
	tool := func(l lab) {
		l.put(objectsAt+"a", func(o map[string]any) {
			metadataOf(o)["labels"].(map[string]any)["helm.toolkit.fluxcd.io/name"] = "web"
		})
	}
	unmarked := func(l lab) { l.put(objectsAt+"a", unmark) }
	theirs := func(l lab) { l.theirs() }
	noDry := func(l lab) {
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if !c.dry || c.name != "a" {
				return false
			}
			answer(w, 400, problem(400, "BadRequest", `admission webhook "x.example.com" does not support dry run`))
			return true
		}
	}
	rollback := func(l lab) (changing, func(Options) (map[string]any, error), Options) {
		return l.Rollback, func(o Options) (map[string]any, error) { return l.Plan(t.Context(), l.api, shop, o) }, options()
	}
	away := func(l lab) (changing, func(Options) (map[string]any, error), Options) {
		return l.Uninstall, func(o Options) (map[string]any, error) { return l.PlanUninstall(t.Context(), l.api, shop, o) }, awayOptions()
	}
	upgrade := func(l lab) (changing, func(Options) (map[string]any, error), Options) {
		return l.Upgrade, func(o Options) (map[string]any, error) {
			return l.PlanUpgrade(t.Context(), l.api, shop, o, ofRepository(""))
		}, upgradeOptions()
	}
	hook := map[string]string{"web/templates/h.yaml": strings.ReplaceAll(freshHook, "install", "upgrade")}
	old := func(change ...func(*release.Release)) func(t *testing.T) lab {
		return func(t *testing.T) lab { return newLab(t, change...) }
	}
	gone := func(change ...func(*release.Release)) func(t *testing.T) lab {
		return func(t *testing.T) lab { return newAwayLab(t, change...) }
	}
	up := func(files map[string]string) func(t *testing.T) lab {
		return func(t *testing.T) lab { return newUpgradeLab(t, files).lab }
	}
	for name, c := range map[string]struct {
		yes   string
		lab   func(*testing.T) lab
		given func(lab)
		does  func(lab) (changing, func(Options) (map[string]any, error), Options)
		at    string
	}{
		"rollback, unmarked":        {"unmarked", old(), unmarked, rollback, objectsAt + "a"},
		"rollback, tool":            {"manager", old(), tool, rollback, objectsAt + "a"},
		"rollback, no dry run":      {"dryRun", old(), noDry, rollback, objectsAt + "a"},
		"rollback, object of hook":  {"hookObjects", old(hooked(release.HookPreRollback)), theirs, rollback, jobsAt + "hook"},
		"upgrade, unmarked":         {"unmarked", up(nil), unmarked, upgrade, objectsAt + "a"},
		"upgrade, tool":             {"manager", up(nil), tool, upgrade, objectsAt + "a"},
		"upgrade, no dry run":       {"dryRun", up(nil), noDry, upgrade, objectsAt + "a"},
		"upgrade, object of hook":   {"hookObjects", up(hook), theirs, upgrade, jobsAt + "hook"},
		"uninstall, tool":           {"manager", gone(), tool, away, objectsAt + "a"},
		"uninstall, no dry run":     {"dryRun", gone(), noDry, away, objectsAt + "a"},
		"uninstall, object of hook": {"hookObjects", gone(hooked(release.HookPreDelete)), theirs, away, jobsAt + "hook"},
		"uninstall, data":           {"deletesData", gone(func(r *release.Release) { r.Manifest += claim }), func(l lab) { l.install(claim) }, away, claimsAt + "data"},
	} {
		t.Run(name, func(t *testing.T) {
			l := c.lab(t)
			c.given(l)
			run, plan, o := c.does(l)
			o.Accept = []string{c.yes}
			o = saysYes(o, plan)
			first, err := plan(o)
			if err != nil {
				t.Fatal(err)
			}
			given := input(t, first)
			l.anew(c.at)
			l.reset()
			if _, err := run(t.Context(), l.api, shop, given); err == nil {
				t.Error("it ran for another object")
			}
			expect(t, l.wrote(), []string(nil))
			again, err := plan(o)
			if err != nil {
				t.Fatal(err)
			}
			expect(t, []any{checkIn(again, c.yes)["blocks"], again["ready"], again["execute"]}, []any{true, false, nil})
			o.Accept = []string{c.yes}
			if again, err = plan(saysYes(o, plan)); err != nil {
				t.Fatal(err)
			}
			expect(t, again["ready"], true)
		})
	}
}

// The data that goes is more than names: another claim, or a volume that would have stayed.
func TestAYesToDataHoldsForThatData(t *testing.T) {
	policy := func(to string) func(lab) {
		return func(l lab) {
			l.put("/api/v1/persistentvolumes/pv", func(o map[string]any) {
				o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolume", map[string]any{"persistentVolumeReclaimPolicy": to}
				metadataOf(o)["name"] = "pv"
			})
		}
	}
	for name, change := range map[string]func(lab){
		"another claim": func(l lab) { l.anew(claimsAt + "data-db-1") }, "a volume that goes as well": policy("Delete"),
	} {
		for _, hooks := range []bool{false, true} { // Before the run, and while its first hook runs.
			t.Run(name+map[bool]string{true: ", after a hook"}[hooks], func(t *testing.T) {
				l := newLab(t)
				l.record(3, common.StatusSuperseded, second)
				l.record(4, common.StatusDeployed, second+configMap("owner", "x"))
				if hooks {
					l = newLab(t, hooked(release.HookPreRollback))
				}
				l.install(second + configMap("owner", "x"))
				l.put(claimsAt+"data-db-1", owned("ConfigMap", "owner", metadataOf(l.get(objectsAt + "owner"))["uid"]))
				policy("Retain")(l)
				o := options()
				if !hooks {
					o.To = 3
				} else {
					l.record(3, common.StatusDeployed, second+configMap("owner", "x"))
				}
				o.Accept = []string{"deletesData"}
				plan := l.planned(o)
				given := input(t, plan)
				if hooks {
					l.ends("Complete")
					l.once("create jobs hook", func() { change(l) })
				} else {
					change(l)
				}
				_, err := l.Rollback(t.Context(), l.api, shop, given)
				if err == nil {
					t.Error("it ran")
				}
				run := l.seen()
				expect(t, l.color("owner"), "x")
				if text := printed(outcomeOf(run)); !strings.Contains(text, "changed since the plan was made") {
					t.Error(text)
				}
			})
		}
	}
}

// The option to roll back is the yes to what the plan names below it: the claims that are there as they are, and what the
// upgrade makes.
func TestTheRollbackAfterAFailureDeletesNoOtherClaimOfTheSameName(t *testing.T) {
	set := func(replicas int) string {
		return fmt.Sprintf("apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec: {replicas: %d, persistentVolumeClaimRetentionPolicy: {whenScaled: Delete}, volumeClaimTemplates: [{metadata: {name: data}}]}\n", replicas)
	}
	for name, c := range map[string]struct {
		there bool
		want  string
	}{"the same": {true, succeeded}, "another": {true, refused}, "one that the set made": {false, succeeded}} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, map[string]string{"web/templates/db.yaml": set(3)})
			l.record(3, common.StatusDeployed, second+"---\n"+set(1))
			l.install(second + "---\n" + set(1))
			claim := func() { l.put(claimsAt+"data-db-1", owned("Pod", "x", "x")) }
			if c.there {
				claim()
			}
			o := upgradeOptions()
			o.OnFailure, o.Accept = RollBack, []string{"deletesData"}
			plan := l.plans(o, ofRepository(""))
			broken(l)
			l.once("patch statefulsets db", func() {
				if name == "another" {
					l.anew(claimsAt + "data-db-1")
				} else {
					claim()
				}
			})
			run := l.does(plan)
			expect(t, []any{outcomeOf(run)["rolledBack"], strings.Contains(outcomeOf(run)["rollbackReason"].(string), "other data")}, []any{c.want, c.want == refused})
		})
	}
}

// What was there keeps its hook from being tried, and a webhook that takes no dry run still has to be told.
func TestAHookWhoseObjectIsThereIsTriedUnderAnotherName(t *testing.T) {
	l := newLab(t, hooked(release.HookPreRollback))
	expect(t, l.planned(options())["ready"], true)
	l.theirs()
	plan := l.planned(accepting(options(), "hookObjects"))
	expect(t, []any{plan["ready"], checkIn(plan, "hooks")["accept"]}, []any{true, nil})
	l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if !c.dry || c.resource != "jobs" {
			return false
		}
		answer(w, 400, problem(400, "BadRequest", `admission webhook "x.example.com" does not support dry run`))
		return true
	}
	plan = l.planned(accepting(options(), "hookObjects"))
	expect(t, []any{plan["ready"], checkIn(plan, "hooks")["blocks"], checkIn(plan, "hooks")["objects"]}, []any{false, true, []any{"batch/Job//hook"}})
	expect(t, l.planned(accepting(options(), "hookObjects", "hooks"))["ready"], true)
}

// A yes names its objects. One that has another name in each plan can never get it, so none is asked for.
func TestWhatIsNamedAnewEachTimeAsksForNoYes(t *testing.T) {
	noDry := func(what string) func(lab) {
		return func(l lab) {
			l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
				if !c.dry || !strings.HasPrefix(c.String(), "create "+what) {
					return false
				}
				answer(w, 400, problem(400, "BadRequest", `admission webhook "x.example.com" does not support dry run`))
				return true
			}
		}
	}
	const drawn = "{{ randAlphaNum 6 | lower }}"
	object := func(kind, name, more string) map[string]string {
		return map[string]string{"web/templates/drawn.yaml": "apiVersion: v1\nkind: " + kind + "\nmetadata: {name: \"" + name + "\"" + more + "}\ndata: {color: {{ randAlphaNum 6 | quote }}}\n"}
	}
	hook := func(event string) map[string]string {
		return object("Secret", "r-"+drawn, ", annotations: {helm.sh/hook: "+event+"}")
	}
	claim := map[string]string{"web/templates/drawn.yaml": "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: \"r-" + drawn + "\"}\n"}
	undone := installOptions()
	undone.OnFailure = Uninstall
	for name, c := range map[string]struct {
		check    string
		upgrades bool
		files    map[string]string
		given    func(lab)
		o        Options
		anew     bool
	}{
		"upgrade":                    {"dryRun", true, object("Secret", "r-"+drawn, ""), noDry("secrets r-"), upgradeOptions(), true},
		"install":                    {"dryRun", false, object("Secret", "r-"+drawn, ""), noDry("secrets r-"), installOptions(), true},
		"hook of an upgrade":         {"hooks", true, hook("pre-upgrade"), noDry("secrets r-"), upgradeOptions(), true},
		"hook of an install":         {"hooks", false, hook("pre-install"), noDry("secrets r-"), installOptions(), true},
		"data after a failure":       {"deletesData", false, claim, func(lab) {}, undone, true},
		"another content, same name": {"dryRun", true, object("Secret", "fixed", ""), noDry("secrets fixed"), upgradeOptions(), false},
	} {
		t.Run(name, func(t *testing.T) {
			var plans func(Options) map[string]any
			if c.upgrades {
				l := newUpgradeLab(t, c.files)
				c.given(l.lab)
				plans = func(o Options) map[string]any { return l.plans(o, ofRepository("")) }
			} else {
				l := newInstallLab(t, c.files)
				c.given(l.lab)
				plans = func(o Options) map[string]any { return l.plans(o, "") }
			}
			c.o.Accept = nil
			it := checkIn(plans(c.o), c.check)
			if _, asked := it["accept"]; asked == c.anew || it["blocks"] != true || (it["anew"] != nil) != c.anew {
				t.Fatal(it)
			}
			if text := fmt.Sprint(it["text"]); strings.Contains(text, "gets a new name each time") != c.anew {
				t.Error(text)
			}
			if !c.anew {
				c.o.Accept = []string{fmt.Sprint(it["accept"])}
				if with := plans(c.o); with["ready"] != true {
					t.Error("the yes did not hold: ", checkIn(with, c.check))
				}
			}
		})
	}
}

// The same release in another cluster is another one, also where a yes names no object.
func TestAYesHoldsOnItsConnectionAlone(t *testing.T) {
	l := newLab(t)
	l.blindFor("configmaps")
	o := options()
	o.Accept = []string{"otherStore"}
	o = saysYes(o, func(o Options) (map[string]any, error) { return l.Plan(t.Context(), l.api, shop, o) })
	expect(t, l.planned(o)["ready"], true)
	l.access.Session = "another"
	expect(t, l.planned(o)["ready"], false)
}

// A page takes a plan with another basis for news that a person has to look at. What they chose or accepted is none.
func TestABasisDiffersOnlyWhenTheChangeDoes(t *testing.T) {
	const claim = "---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n"
	for name, c := range map[string]struct {
		lab  func() lab
		plan func(lab, Options) (map[string]any, error)
		o    func() Options
	}{
		"rollback": {func() lab { return newLab(t) }, func(l lab, o Options) (map[string]any, error) { return l.Plan(t.Context(), l.api, shop, o) }, options},
		"uninstall": {func() lab {
			l := newAwayLab(t, func(r *release.Release) { r.Manifest += claim })
			l.install(claim)
			return l
		}, func(l lab, o Options) (map[string]any, error) { return l.PlanUninstall(t.Context(), l.api, shop, o) }, awayOptions},
		"upgrade": {func() lab { return newUpgradeLab(t, nil).lab }, func(l lab, o Options) (map[string]any, error) {
			return l.PlanUpgrade(t.Context(), l.api, shop, o, ofRepository(""))
		}, upgradeOptions},
	} {
		t.Run(name, func(t *testing.T) {
			l := c.lab()
			l.put(objectsAt+"a", unmark)
			basis := func(o Options) any {
				t.Helper()
				answer, err := c.plan(l, o)
				if err != nil {
					t.Fatal(err)
				}
				return answer["basis"]
			}
			first := basis(c.o())
			yes := c.o()
			yes.Accept = []string{"unmarked", "deletesData"}
			yes = saysYes(yes, func(o Options) (map[string]any, error) { return c.plan(l, o) })
			if len(yes.Accept) == 0 {
				t.Fatal("no yes was asked for, so this shows nothing")
			}
			longer := c.o()
			longer.Timeout *= 2
			expect(t, []any{basis(yes), basis(longer)}, []any{first, first})
			l.access.Session = "opened again"
			expect(t, basis(c.o()), first)
			l.anew(objectsAt + "b") // An uninstall does not look at the data of what it deletes.
			if basis(c.o()) == first {
				t.Error("another object of the same name is no news")
			}
		})
	}
}
