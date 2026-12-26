package operate

import (
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"helm.sh/helm/v4/pkg/kube"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

const hiddenBinding = `
- apiVersion: rbac.authorization.k8s.io/v1
  kind: ClusterRoleBinding
  metadata: {name: smuggled}
  roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin}
  subjects: [{kind: ServiceAccount, name: sa, namespace: shop}]
`

// oddShapes are documents that the client of the API server reads as other objects than a person does.
var oddShapes = map[string]string{
	"a ConfigMap with items":     "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: harmless}\nitems:" + hiddenBinding,
	"items that are null":        "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: harmless}\nitems: null\n",
	"items that are no list":     "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: harmless}\nitems: {a: b}\n",
	"a list in a list":           "apiVersion: v1\nkind: List\nitems:\n- apiVersion: v1\n  kind: List\n  items: [{apiVersion: v1, kind: ConfigMap, metadata: {name: inner}}]\n",
	"an item with items":         "apiVersion: v1\nkind: List\nitems:\n- apiVersion: v1\n  kind: ConfigMap\n  metadata: {name: outer}\n  items: [{apiVersion: v1, kind: ConfigMap, metadata: {name: inner}}]\n",
	"an item without a kind":     "apiVersion: v1\nkind: List\nitems:\n- metadata: {name: bare}\n",
	"an item without a name":     "apiVersion: v1\nkind: List\nitems:\n- apiVersion: v1\n  kind: ConfigMap\n  metadata: {}\n",
	"a list of a custom kind":    "apiVersion: db.test/v1\nkind: DatabaseList\nitems:" + hiddenBinding,
	"a typed list of other kind": "apiVersion: v1\nkind: ConfigMapList\nitems:" + hiddenBinding,
}

func (l lab) refusesShape(name string, plan map[string]any) {
	l.t.Helper()
	if stateOf(plan, "shape") != fail || plan["ready"] != false {
		l.t.Errorf("%s: %v, %s", name, plan["ready"], printed(plan["checks"]))
	}
}

func TestADocumentHidesNoObject(t *testing.T) {
	for name, text := range oddShapes {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/x.yaml": text})
			l.refusesShape("install, "+name, l.plans(installOptions(), ""))
			up := newUpgradeLab(t, map[string]string{"web/templates/x.yaml": text})
			up.refusesShape("upgrade, "+name, up.plans(upgradeOptions(), ofRepository("")))
			back := lab{newAPI(t), New()}
			back.record(1, common.StatusSuperseded, first+"---\n"+text)
			back.record(2, common.StatusDeployed, second)
			back.install(second)
			back.refusesShape("rollback, "+name, back.planned(options()))
			// What is deleted is named as well.
			from := lab{newAPI(t), New()}
			from.record(1, common.StatusSuperseded, first)
			from.record(2, common.StatusDeployed, second+"---\n"+text)
			from.refusesShape("rollback from it, "+name, from.planned(options()))
			hook := newInstallLab(t, map[string]string{"web/templates/x.yaml": strings.Replace(text, "kind: ", "metadata: {name: h, annotations: {helm.sh/hook: pre-install}}\nkind: ", 1)})
			if strings.Contains(text, "ConfigMap\nmetadata: {name: harmless}") {
				hook = newInstallLab(t, map[string]string{"web/templates/x.yaml": strings.Replace(text, "name: harmless", "name: harmless, annotations: {helm.sh/hook: pre-install}", 1)})
			}
			hook.refusesShape("hook, "+name, hook.plans(installOptions(), ""))
		})
	}
}

func TestAnHonestListIsShownWhole(t *testing.T) {
	for name, text := range map[string]string{
		"list":       "apiVersion: v1\nkind: List\nitems:\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: one}}\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: two}}\n",
		"typed list": "apiVersion: v1\nkind: ConfigMapList\nitems:\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: one}}\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: two}}\n",
	} {
		l := newInstallLab(t, map[string]string{"web/templates/x.yaml": text})
		plan := l.plans(installOptions(), "")
		expect(t, []any{name, stateOf(plan, "shape"), plan["counts"].(map[string]any)[create]}, []any{name, pass, int64(4)})
		run := l.does(plan)
		expect(t, []any{run["state"], l.get(objectsAt+"one") != nil, l.get(objectsAt+"two") != nil}, []any{succeeded, true, true})
	}
}

// What the client read and what a plan shows of the same manifest are the same objects with the same content.
func TestBothReadingsOfAManifestAreCompared(t *testing.T) {
	a := newAPI(t)
	line := newLane(t.Context(), a.changing().Looking(), "shop")
	one, other := configMap("a", "red"), configMap("b", "red")
	for name, c := range map[string]struct{ sent, shown, want string }{
		"the same":            {one + other, one + other, ""},
		"another order":       {one + other, other + one, ""},
		"one more is sent":    {one + other, one, "ConfigMap/b"},
		"one more is shown":   {one, one + other, "ConfigMap/b"},
		"another content":     {configMap("a", "blue"), one, "ConfigMap/a"},
		"sent twice":          {one + one, one, "ConfigMap/a"},
		"numbers and texts":   {"apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {a: 1.0, b: 0x10, c: 1e3, d: '1'}\n", "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {a: 1, b: 16, c: 1000, d: \"1\"}\n", ""},
		"text at the end":     {"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata:\n  x: |\n    one\n    two\n---\n" + strings.TrimPrefix(other, "---\n"), "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {x: \"one\\ntwo\\n\"}\n---\n" + strings.TrimPrefix(other, "---\n"), ""},
		"lines at the end":    {"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata:\n  x: |+\n    one\n\n\n", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {x: \"one\\n\\n\\n\"}\n", ""},
		"an indented one":     {"---\n  apiVersion: v1\n  kind: ConfigMap\n  metadata: {name: a}\n", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n", ""},
		"a number for a text": {"apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {d: '1'}\n", "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {d: 1}\n", "Pod/p"},
	} {
		infos, err := build(line.client, c.sent, false)
		if err != nil {
			t.Fatal(name, err)
		}
		expect(t, []any{name, show(c.shown).covers(infos, shop, make(contents)), show(c.sent).covers(infos, shop, make(contents))}, []any{name, c.want, ""})
	}
}

// The gate stands where objects are sent, whatever a plan let through.
func TestWhatNoPlanNamesIsNotSent(t *testing.T) {
	forgets := func(o *Operations) {
		o.mu.Lock()
		defer o.mu.Unlock()
		for _, p := range o.plans {
			for place := range p.sends {
				if strings.HasSuffix(place, "/b") {
					delete(p.sends, place)
				}
			}
		}
	}
	changes := func(o *Operations) {
		o.mu.Lock()
		defer o.mu.Unlock()
		for _, p := range o.plans {
			for place := range p.sends {
				if strings.HasSuffix(place, "/b") {
					p.sends[place] = []digest{{1}}
				}
			}
		}
	}
	for name, change := range map[string]func(*Operations){"not named": forgets, "of other content": changes} {
		t.Run(name, func(t *testing.T) {
			in := newInstallLab(t, nil)
			plan := in.plans(installOptions(), "")
			change(in.Operations)
			run := in.does(plan)
			expect(t, []any{"install", run["state"], outcomeOf(run)["code"], in.wrote()}, []any{"install", refused, "planDiffers", []string(nil)})
			up := newUpgradeLab(t, nil)
			plan = up.plans(upgradeOptions(), ofRepository(""))
			change(up.Operations)
			run = up.does(plan)
			expect(t, []any{"upgrade", run["state"], outcomeOf(run)["code"], up.wrote()}, []any{"upgrade", refused, "planDiffers", []string(nil)})
			back := newLab(t)
			given := input(t, back.planned(options()))
			change(back.Operations)
			_, _ = back.Rollback(t.Context(), back.api, shop, given)
			expect(t, []any{"rollback", back.seen()["state"], back.wrote()}, []any{"rollback", refused, []string(nil)})
			away := newLab(t)
			plan = away.plansAway(awayOptions())
			change(away.Operations)
			run = away.goesAway(plan)
			expect(t, []any{"uninstall", run["state"], outcomeOf(run)["code"], away.wrote()}, []any{"uninstall", refused, "planDiffers", []string(nil)})
		})
	}
}

// A request for another object than the one that was announced, or with another content, does not leave.
func TestTheGateLooksAtTheRequest(t *testing.T) {
	a := newAPI(t)
	line := newActor(t.Context(), a.changing(), "shop", nil)
	infos, err := build(line.client, configMap("a", "red")+configMap("b", "red"), false)
	if err != nil {
		t.Fatal(err)
	}
	for name, ask := range map[string]func() error{
		"another object": func() error {
			line.begin(&identity{}, sentAs(infos[0], shop, digestOf(infos[0], shop)))
			_, err := line.client.Create(infos[1:])
			return err
		},
		"another content": func() error {
			line.begin(&identity{}, sentAs(infos[0], shop, digestOf(infos[1], shop)))
			_, err := line.client.Create(infos[:1])
			return err
		},
		"nothing announced": func() error {
			line.begin(nil, nil)
			_, err := line.client.Create(infos[:1])
			return err
		},
	} {
		if err := ask(); err == nil || len(a.wrote()) != 0 {
			t.Errorf("%s: %v, wrote %v", name, err, a.wrote())
		}
	}
	line.begin(&identity{}, sentAs(infos[0], shop, digestOf(infos[0], shop)))
	if _, err := line.client.Create(infos[:1], kube.ClientCreateOptionServerSideApply(false, false)); err != nil {
		t.Error(err)
	}
	expect(t, a.wrote(), []string{"create configmaps a"})
}

var lateHook = strings.Replace(freshHook, "pre-install,", "", 1)

// aborts ends a request without an answer, before anything was done.
func (l lab) aborts(what string, before func()) {
	next := l.on
	var once atomic.Bool
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		if it.String() == what && !it.dry && once.CompareAndSwap(false, true) {
			if before != nil {
				before()
			}
			panic(http.ErrAbortHandler)
		}
		return next != nil && next(w, r, it)
	}
}

func undoing() Options {
	o := installOptions()
	o.OnFailure = Uninstall
	return o
}

func TestALostRequestStopsTheUninstall(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		patiently(t, 200_000_000)
		l := newInstallLab(t, nil)
		plan := l.plans(undoing(), "")
		l.aborts("create configmaps b", nil)
		run := l.does(plan)
		expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["uninstallReason"], l.color("a"), l.status(1)}, []any{refused, "A request without an answer can still make 1 object.", "green", "failed"})
	})
}

func TestWithoutAStoredResultNothingIsUninstalled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		patiently(t, 200_000_000)
		l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": lateHook})
		plan := l.plans(undoing(), "")
		l.ends("Failed")
		l.deny = func(verb, resource, _ string) bool { return verb == "update" && resource == "secrets" }
		run := l.does(plan)
		expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["uninstallReason"], l.color("a")}, []any{refused, "The result of the install could not be stored.", "green"})
	})
}

func TestTheRecordOfATakenReleaseStays(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": lateHook})
	plan := l.plans(undoing(), "")
	l.ends("Failed")
	next := l.on
	var once atomic.Bool
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		// The last object is gone, and the record would go now.
		if it.verb == "get" && it.resource == "configmaps" && l.get(objectsAt+"a") == nil && l.status(1) == "failed" && once.CompareAndSwap(false, true) {
			l.record(2, common.StatusDeployed, second)
		}
		return next(w, r, it)
	}
	run := l.does(plan)
	expect(t, []any{once.Load(), outcomeOf(run)["uninstalled"], l.status(1), l.status(2)}, []any{true, failed, "failed", "deployed"})
}

func TestARecordThatChangedIsNotDeleted(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": lateHook})
	plan := l.plans(undoing(), "")
	l.ends("Failed")
	next := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		if it.verb == "delete" && it.resource == "secrets" {
			l.put(secretsAt+it.name, func(map[string]any) {})
		}
		return next(w, r, it)
	}
	run := l.does(plan)
	expect(t, []any{outcomeOf(run)["uninstalled"], l.status(1)}, []any{failed, "failed"})
}

func TestAnObjectThatDoesNotGoIsLeft(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": lateHook})
		o := undoing()
		o.Timeout = 1_000_000_000
		plan := l.plans(o, "")
		l.ends("Failed")
		next := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
			if it.String() == "delete configmaps a" {
				answer(w, 200, map[string]any{"kind": "Status", "status": "Success"})
				return true
			}
			return next(w, r, it)
		}
		run := l.does(plan)
		expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["uninstallReason"], outcomeOf(run)["left"], l.status(1)}, []any{failed, "ConfigMap/a is still being deleted.", []any{"ConfigMap/a"}, "failed"})
	})
}

func TestWhatWasMadeBeforeAnObjectWasTakenIsLeft(t *testing.T) {
	l := newInstallLab(t, nil)
	plan := l.plans(installOptions(), "")
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() == "create secrets sh.helm.release.v1.web.v1" && !it.dry {
			l.puts(objectsAt+"b", "")
		}
		return false
	}
	run := l.does(plan)
	expect(t, []any{outcomeOf(run)["code"], outcomeOf(run)["left"]}, []any{"objectTaken", []any{"ConfigMap/a"}})
}

func TestALostAnswerProvesNoOwner(t *testing.T) {
	patiently(t, 200_000_000)
	for name, before := range map[string]func(*installLab){
		"of nobody":       func(l *installLab) { l.puts(objectsAt+"b", "") },
		"another release": func(l *installLab) { l.puts(objectsAt+"b", "other") },
		"of the other store": func(l *installLab) {
			l.puts(objectsAt+"b", "web")
			l.put("/api/v1/namespaces/shop/configmaps/sh.helm.release.v1.web.v1", func(o map[string]any) {
				o["apiVersion"], o["kind"] = "v1", "ConfigMap"
				o["metadata"] = map[string]any{"name": "sh.helm.release.v1.web.v1", "namespace": "shop", "uid": "u", "labels": map[string]any{"name": "web", "owner": "helm", "status": "pending-install", "version": "1"}}
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newInstallLab(t, nil)
				plan := l.plans(undoing(), "")
				l.aborts("create configmaps b", func() { before(l) })
				run := l.does(plan)
				if got := printed(outcomeOf(run)["left"]); strings.Contains(got, "ConfigMap/b") || outcomeOf(run)["uninstalled"] != refused || l.get(objectsAt+"b") == nil {
					t.Errorf("left %s, %v", got, outcomeOf(run))
				}
			})
		})
	}
}

func TestAResultThatIsNotStoredIsNoSuccess(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		patiently(t, 200_000_000)
		l := newInstallLab(t, nil)
		plan := l.plans(installOptions(), "")
		l.deny = func(verb, resource, _ string) bool { return verb == "update" && resource == "secrets" }
		run := l.does(plan)
		expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(1)}, []any{unknown, "recordUnknown", "pending-install"})
	})
}

func TestAHookThatAppearsAfterThePlan(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": freshHook})
	plan := l.plans(installOptions(), "")
	l.puts(jobsAt+"hook", "")
	l.reset()
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], l.wrote()}, []any{refused, "planDiffers", []string(nil)})
}

func TestAHookOfAnotherReleaseIsNamed(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": freshHook})
	l.puts(jobsAt+"hook", "other")
	expect(t, textOf(l.plans(installOptions(), ""), "hooks"), "Job/hook exists and belongs to release shop/other.")
}

// No yes covers an object that says whose it is.
func TestAHookNeverReplacesWhatIsMarkedAsAnothers(t *testing.T) {
	for want, mark := range map[string]func(map[string]any){
		"Job/hook belongs to release shop/other. The hook would replace it.": func(o map[string]any) {
			metadataOf(o)["annotations"] = map[string]any{releaseName: "other", releaseNamespace: "shop"}
		},
		"Job/hook exists and Flux manages it. The hook would replace it.": func(o map[string]any) {
			metadataOf(o)["labels"] = map[string]any{"kustomize.toolkit.fluxcd.io/name": "x"}
		},
	} {
		l := newAwayLab(t, hooked(release.HookPreDelete))
		l.theirs(mark)
		plan := l.plansAway(accepting(awayOptions(), "hookObjects", "manager"))
		expect(t, []any{plan["ready"], stateOf(plan, "hooks"), textOf(plan, "hooks")}, []any{false, fail, want})
	}
}

func TestAHookIsNoNamespace(t *testing.T) {
	for _, name := range []string{"shop", "other"} {
		text := "apiVersion: v1\nkind: Namespace\nmetadata: {name: " + name + ", annotations: {helm.sh/hook: 'pre-install,pre-upgrade'}}\n"
		l := newInstallLab(t, map[string]string{"web/templates/ns.yaml": text})
		o := installOptions()
		if name == "shop" {
			l.homeless()
			o.New.CreateNamespace = true
		}
		plan := l.plans(o, "")
		expect(t, []any{stateOf(plan, "hooks"), textOf(plan, "hooks")}, []any{fail, "Namespace/" + name + " is a hook. Helm deletes the object of a hook, and all in the namespace with it."})
		up := newUpgradeLab(t, map[string]string{"web/templates/ns.yaml": text})
		expect(t, stateOf(up.plans(upgradeOptions(), ofRepository("")), "hooks"), fail)
	}
}

// The deletion of a hook's object is accepted, and something holds it.
func TestAHookThatDoesNotGoIsLeft(t *testing.T) {
	for _, how := range []string{Leave, Uninstall} {
		t.Run(how, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: held, annotations: {helm.sh/hook: pre-install, helm.sh/hook-delete-policy: hook-succeeded}}\ndata: {color: held}\n"})
				o := installOptions()
				o.OnFailure, o.Timeout = how, 5*time.Second
				plan := l.plans(o, "")
				l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
					if it.String() != "delete configmaps held" {
						return false
					}
					answer(w, 200, map[string]any{"kind": "Status", "status": "Success"})
					return true
				}
				run := l.does(plan)
				expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["text"], outcomeOf(run)["left"]}, []any{failed, "hookFailed", "The object of the hook ConfigMap/held is still being deleted.", []any{"ConfigMap/held"}})
				if how == Uninstall {
					expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["uninstallReason"]}, []any{failed, "ConfigMap/held is still being deleted."})
				}
			})
		})
	}
}

func TestADefinitionIsNotMadeTwice(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/crds/w.yaml": widgets, "web/templates/w.yaml": widgets})
	plan := l.plans(installOptions(), "")
	expect(t, []any{stopped_(plan), textOf(plan, "exists")}, []any{[]string{"exists"}, "CustomResourceDefinition/widgets.x.test is in the crds folder as well, so the chart makes it twice."})
}

// The release has a hook of this name, and the object that is there is marked by another one all the same.
func TestAKnownHookCanBeAnothers(t *testing.T) {
	away := newAwayLab(t, hooked(release.HookPreDelete))
	away.put(jobsAt+"hook", ofOther("Job", "hook"))
	expect(t, stateOf(away.plansAway(awayOptions()), "hooks"), fail)
	back := newLab(t, hooked(release.HookPreRollback))
	back.put(jobsAt+"hook", ofOther("Job", "hook"))
	expect(t, stateOf(back.planned(options()), "hooks"), fail)
	back.put(jobsAt+"hook", func(o map[string]any) { delete(metadataOf(o), "annotations") })
	expect(t, stateOf(back.planned(options()), "hooks"), unknown)
}

// It stops right after an object went, before anybody waited for it.
func TestWhatIsGoneAfterAStopIsNotLeft(t *testing.T) {
	l := newAwayLab(t)
	plan := l.plansAway(awayOptions())
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.verb == "get" && it.resource == "configmaps" && l.get(objectsAt+"a") == nil {
			l.Run(shop).stop(errByPerson)
		}
		return false
	}
	run := l.goesAway(plan)
	left := outcomeOf(run)["left"].([]any)
	expect(t, run["state"], stopped)
	if len(left) == 0 || slices.Contains(left, any("ConfigMap/a")) {
		t.Error(left)
	}
}

func TestNotesTellNoControlCharacters(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/NOTES.txt": "a \x1b]8;;https://evil.test\x07click \u202etxt.exe b\x00c\n"})
	expect(t, strings.TrimSpace(l.plans(installOptions(), "")["notes"].(string)), "a ]8;;https://evil.testclick txt.exe bc")
}
