package operate

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

func awayOptions() Options { return Options{Timeout: 5 * time.Second, Away: &Away{}} }

func (l lab) plansAway(o Options) map[string]any {
	l.t.Helper()
	plan := func(o Options) (map[string]any, error) { return l.PlanUninstall(l.t.Context(), l.api, shop, o) }
	answer, err := plan(saysYes(o, plan))
	if err != nil {
		l.t.Fatal(err)
	}
	if _, err := sdk.ValueFromNative(answer); err != nil {
		l.t.Fatal(err)
	}
	(&upgradeLab{lab: l}).titled(answer)
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Fatalf("the plan tells a value: %s", text)
	}
	return answer
}

func (l lab) goesAway(plan map[string]any) map[string]any {
	l.t.Helper()
	_, _ = l.Uninstall(l.t.Context(), l.api, shop, input(l.t, plan))
	run := l.Run(shop)
	<-run.done
	return l.seen()
}

// actions are what a plan does with each object.
func actions(plan map[string]any) string {
	var out []string
	for _, o := range plan["objects"].([]any) {
		o := o.(map[string]any)
		out = append(out, fmt.Sprintf("%v/%v %v", o["kind"], o["name"], o["action"]))
	}
	return strings.Join(out, ", ")
}

func TestAnUninstallDoesWhatItsPlanSays(t *testing.T) {
	l := newLab(t, func(*release.Release) {})
	plan := l.plansAway(awayOptions())
	expect(t, l.wrote(), []string(nil))
	expect(t, []any{plan["operation"], plan["ready"], plan["result"], plan["revisions"], plan["historyOnly"]}, []any{"uninstall", true, int64(2), int64(2), false})
	expect(t, plan["counts"], map[string]any{remove: int64(3), keep: int64(0), "notOurs": int64(0), gone: int64(0), unknown: int64(0)})
	expect(t, plan["summary"], "Uninstalls web (r2). Deletes 3.")
	expect(t, input(t, plan)["history"], "Deletes 2 revisions")
	run := l.goesAway(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["text"], outcomeOf(run)["left"], run["record"]}, []any{succeeded, "uninstalled", "Uninstalled web.", []any{}, nil})
	expect(t, []any{l.color("a"), l.color("b"), l.color("new"), l.status(1), l.status(2)}, []any{"none", "none", "none", "none", "none"})
	wrote := l.wrote()
	expect(t, wrote[0], "update secrets sh.helm.release.v1.web.v2")
	expect(t, wrote[len(wrote)-2:], []string{"delete secrets sh.helm.release.v1.web.v1", "delete secrets sh.helm.release.v1.web.v2"})
	if _, there := run["from"]; there {
		t.Error("it goes from nowhere")
	}
}

// The record is gone, so the run has to say what the release looked like.
func TestARunSaysHowItsChartLooks(t *testing.T) {
	l := newLab(t)
	l.record(3, common.StatusDeployed, second, func(r *release.Release) {
		r.Chart.Metadata.Icon, r.Chart.Metadata.Sources = "https://icons.test/web.svg", []string{"https://github.com/web/web", "https://user:word@private.test"}
	})
	run := l.goesAway(l.plansAway(awayOptions()))
	expect(t, run["record"], any(nil))
	expect(t, run["look"], any(map[string]any{"name": "web", "icon": "https://icons.test/web.svg", "sources": []any{"https://github.com/web/web"}}))
}

func TestTheHistoryCanStay(t *testing.T) {
	l := newLab(t)
	o := awayOptions()
	o.Away.KeepHistory = true
	plan := l.plansAway(o)
	expect(t, input(t, plan)["history"], "Keeps the history")
	run := l.goesAway(plan)
	expect(t, []any{run["state"], outcomeOf(run)["text"], l.status(1), l.status(2), run["record"].(map[string]any)["status"]}, []any{succeeded, "Uninstalled web. Its history is kept.", "superseded", "uninstalled", "uninstalled"})
	// Only the history is left now. It goes with another uninstall.
	if _, err := l.PlanUninstall(t.Context(), l.api, shop, o); sdk.ErrorCode(err) != "INVALID_INPUT" {
		t.Error(err)
	}
	plan = l.plansAway(awayOptions())
	expect(t, []any{plan["historyOnly"], plan["summary"], len(plan["objects"].([]any))}, []any{true, "Deletes the history of web (2 revisions).", 0})
	run = l.goesAway(plan)
	expect(t, []any{run["state"], l.status(1), l.status(2)}, []any{succeeded, "none", "none"})
}

func TestAnUninstallDeletesOnlyItsOwn(t *testing.T) {
	manifest := second + "---\napiVersion: v1\nkind: Namespace\nmetadata: {name: area}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: keeps, annotations: {helm.sh/resource-policy: keep}}\ndata: {color: kept}\n" + strings.Replace(widgets, "apiVersion", "---\napiVersion", 1) + configMap("missing", "x") + configMap("bare", "x") + "---\napiVersion: gone.test/v1\nkind: Relic\nmetadata: {name: relic}\n"
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, manifest)
	l.install(second + strings.Split(manifest, second)[1][:strings.Index(strings.Split(manifest, second)[1], "---\napiVersion: gone.test/v1")])
	l.put(objectsAt+"a", ofOther("ConfigMap", ""))
	l.put(objectsAt+"bare", func(o map[string]any) { metadataOf(o)["annotations"] = nil })
	l.api.mu.Lock()
	delete(l.objects, objectsAt+"missing")
	l.api.mu.Unlock()
	l.reset()
	plan := l.plansAway(awayOptions())
	expect(t, actions(plan), "ConfigMap/a notOurs, ConfigMap/b delete, ConfigMap/new delete, Namespace/area keep, ConfigMap/keeps keep, CustomResourceDefinition/widgets.x.test keep, ConfigMap/missing gone, ConfigMap/bare notOurs, Relic/relic gone")
	expect(t, plan["ready"], true)
	run := l.goesAway(plan)
	expect(t, []any{run["state"], l.color("b"), l.color("new"), l.color("keeps"), l.get("/api/v1/namespaces/area") != nil, l.get(definitionsAt+"widgets.x.test") != nil}, []any{succeeded, "none", "none", "kept", true, true})
	if l.get(objectsAt+"a") == nil || l.get(objectsAt+"bare") == nil {
		t.Error("it deleted what is not its own")
	}
	if !slices.Contains(warned(plan), "notOurs") || !slices.Contains(warned(plan), "stays") {
		t.Error(warned(plan))
	}
}

// The client of Helm leaves an object without its label as well.
func TestAnUninstallAsksForTheLabel(t *testing.T) {
	l := newAwayLab(t)
	l.put(objectsAt+"a", func(o map[string]any) { delete(metadataOf(o), "labels") })
	expect(t, actions(l.plansAway(awayOptions())), "ConfigMap/a notOurs, ConfigMap/b delete, ConfigMap/new delete")
}

// The run is known, so an object with the right marks and another uid is not the one that it made.
func TestAnUninstallKnowsWhatItsRunMade(t *testing.T) {
	l := newInstallLab(t, nil)
	expect(t, l.does(l.plans(installOptions(), ""))["state"], succeeded)
	l.put(objectsAt+"a", func(o map[string]any) { metadataOf(o)["uid"] = "another" })
	expect(t, actions(l.plansAway(awayOptions())), "ConfigMap/a notOurs, ConfigMap/b delete")
	// Another process knows nothing of the run, and the marks decide.
	expect(t, actions(lab{l.api, New()}.plansAway(awayOptions())), "ConfigMap/a delete, ConfigMap/b delete")
}

// After a failed upgrade the deployed revision has an object that the newest one does not name.
func TestAnUninstallForgetsNoObject(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, second)
	l.record(2, common.StatusFailed, first)
	l.install(second)
	plan := l.plansAway(awayOptions())
	expect(t, actions(plan), "ConfigMap/a delete, ConfigMap/b delete, ConfigMap/old gone, ConfigMap/new delete")
	last := plan["objects"].([]any)[3].(map[string]any)
	expect(t, last["revision"], int64(1))
	expect(t, []any{l.goesAway(plan)["state"], l.color("new")}, []any{succeeded, "none"})
}

// No other revision may look deployed under one that is uninstalled.
func TestTheHistoryThatStaysHasNoDeployedRevision(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, second)
	l.record(2, common.StatusFailed, first)
	l.install(second)
	o := awayOptions()
	o.Away.KeepHistory = true
	expect(t, []any{l.goesAway(l.plansAway(o))["state"], l.status(1), l.status(2)}, []any{succeeded, "superseded", "uninstalled"})
}

// A kind that is not served any more has no objects. When the API server does not say it, nobody knows.
func TestAKindThatNobodyCanLookForBlocks(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, second+"---\napiVersion: gone.test/v1\nkind: Relic\nmetadata: {name: relic}\n")
	l.install(second)
	plan := l.plansAway(awayOptions())
	expect(t, []any{plan["ready"], stateOf(plan, "served")}, []any{true, pass})
	l.blind = "apis/gone.test/"
	plan = l.plansAway(awayOptions())
	expect(t, []any{plan["ready"], stateOf(plan, "served"), strings.HasSuffix(actions(plan), "Relic/relic unknown")}, []any{false, fail, true})
}

func TestTheWayOutOfAFailedInstall(t *testing.T) {
	l := newInstallLab(t, nil)
	plan := l.plans(installOptions(), "")
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() == "create secrets sh.helm.release.v1.web.v1" && !it.dry {
			l.puts(objectsAt+"b", "")
		}
		return false
	}
	expect(t, outcomeOf(l.does(plan))["code"], "objectTaken")
	l.on = nil
	plan = l.plansAway(awayOptions())
	expect(t, actions(plan), "ConfigMap/a delete, ConfigMap/b notOurs")
	expect(t, []any{l.goesAway(plan)["state"], l.get(objectsAt+"a") == nil, l.get(objectsAt+"b") != nil, l.status(1)}, []any{succeeded, true, true, "none"})
}

func TestAnUninstallOfAPendingRelease(t *testing.T) {
	for _, status := range []common.Status{common.StatusPendingInstall, common.StatusUninstalling} {
		l := lab{newAPI(t), New()}
		l.record(1, status, second)
		l.install(second)
		l.put(secretsAt+keyOf("web", 1), func(o map[string]any) {
			metadataOf(o)["creationTimestamp"] = time.Now().UTC().Format(time.RFC3339)
		})
		plan := l.plansAway(awayOptions())
		expect(t, []any{stateOf(plan, "quiet"), plan["ready"]}, []any{fail, false})
		for _, c := range plan["checks"].([]any) {
			if c := c.(map[string]any); c["id"] == "quiet" && c["until"] == nil {
				t.Error("it does not say until when")
			}
		}
		l.put(secretsAt+keyOf("web", 1), func(o map[string]any) { metadataOf(o)["creationTimestamp"] = "2026-01-01T00:00:00Z" })
		plan = l.plansAway(awayOptions())
		expect(t, []any{stateOf(plan, "quiet"), plan["ready"]}, []any{unknown, true})
		expect(t, []any{l.goesAway(plan)["state"], l.status(1)}, []any{succeeded, "none"})
	}
}

func removing(events ...release.HookEvent) func(*release.Release) { return hooked(events...) }

func newAwayLab(t *testing.T, change ...func(*release.Release)) lab {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusSuperseded, first)
	l.record(2, common.StatusDeployed, second, change...)
	l.install(second)
	l.reset()
	return l
}

func TestTheHooksOfAnUninstall(t *testing.T) {
	both := removing(release.HookPreDelete, release.HookPostDelete)
	t.Run("pass", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, both)
			plan := l.plansAway(awayOptions())
			expect(t, plan["summary"], "Uninstalls web (r2). Deletes 3, runs 2 hooks.")
			l.ends("Complete")
			run := l.goesAway(plan)
			expect(t, []any{run["state"], strings.HasPrefix(results(run), "Job/hook succeeded, ConfigMap/"), strings.HasSuffix(results(run), "Job/hook succeeded")}, []any{succeeded, true, true})
		})
	})
	t.Run("skipped", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, both)
			o := awayOptions()
			o.Away.SkipHooks = true
			plan := l.plansAway(o)
			expect(t, []any{len(plan["hooks"].([]any)), slices.Contains(warned(plan), "hooksSkipped")}, []any{0, true})
			expect(t, l.goesAway(plan)["state"], succeeded)
			if slices.ContainsFunc(l.wrote(), func(s string) bool { return strings.Contains(s, " jobs ") }) {
				t.Error(l.wrote())
			}
		})
	})
	t.Run("fails before", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, both)
			plan := l.plansAway(awayOptions())
			l.ends("Failed")
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("a"), l.status(2)}, []any{failed, "hookFailed", "blue", "failed"})
		})
	})
	t.Run("fails after", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, removing(release.HookPostDelete))
			plan := l.plansAway(awayOptions())
			l.ends("Failed")
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("a"), l.status(2)}, []any{failed, "hookFailed", "none", "failed"})
		})
	})
	t.Run("not after an object that does not go", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, removing(release.HookPostDelete))
			o := awayOptions()
			o.Timeout = time.Second
			plan := l.plansAway(o)
			l.stuck("a")
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["text"], outcomeOf(run)["left"], l.status(2)}, []any{failed, "ConfigMap/a is still being deleted.", []any{"ConfigMap/a"}, "failed"})
			if l.get(jobsAt+"hook") != nil {
				t.Error("the hook ran before the objects were gone")
			}
		})
	})
}

// stuck has the deletion of an object be accepted and never done.
func (l lab) stuck(name string) {
	next := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		if it.String() == "delete configmaps "+name && !it.dry {
			answer(w, 200, map[string]any{"kind": "Status", "status": "Success"})
			return true
		}
		return next != nil && next(w, r, it)
	}
}

func TestAnUninstallIsHeldToItsPlan(t *testing.T) {
	for name, change := range map[string]func(lab){
		"newer revision": func(l lab) { l.record(3, common.StatusDeployed, second) },
		"changed record": func(l lab) { l.put(secretsAt+keyOf("web", 1), func(map[string]any) {}) },
		"another owner":  func(l lab) { l.put(objectsAt+"a", ofOther("ConfigMap", "")) },
		"another object": func(l lab) { l.put(objectsAt+"a", func(o map[string]any) { metadataOf(o)["uid"] = "another" }) },
		"another login":  func(l lab) { l.login = "other" },
		"data underneath": func(l lab) {
			uid := metadataOf(l.get(objectsAt + "a"))["uid"]
			l.put("/api/v1/namespaces/shop/persistentvolumeclaims/grown", func(o map[string]any) {
				o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolumeClaim", map[string]any{}
				o["metadata"] = map[string]any{"name": "grown", "namespace": "shop", "uid": "claim", "ownerReferences": []any{map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "name": "a", "uid": uid}}}
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newAwayLab(t)
			plan := l.plansAway(awayOptions())
			change(l)
			l.reset()
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.wrote()}, []any{refused, "planDiffers", []string(nil)})
			t.Log(outcomeOf(run)["text"])
		})
	}
	l := newAwayLab(t)
	plan := l.plansAway(awayOptions())
	l.put(objectsAt+"b", func(o map[string]any) { o["data"] = map[string]any{"color": "by hand"} })
	expect(t, l.goesAway(plan)["state"], succeeded) // What is in it does not matter when it goes.
}

// An object is taken over while the run is at work. Helm would pass over it and call that a success.
func TestAnObjectThatIsTakenDuringTheUninstall(t *testing.T) {
	for name, change := range map[string]func(map[string]any){
		"another owner":  ofOther("ConfigMap", ""),
		"another object": func(o map[string]any) { metadataOf(o)["uid"] = "another" },
		"no marks":       func(o map[string]any) { metadataOf(o)["annotations"] = nil },
	} {
		t.Run(name, func(t *testing.T) {
			l := newAwayLab(t, removing(release.HookPreDelete))
			plan := l.plansAway(awayOptions())
			l.duringHook(func() { l.put(objectsAt+"a", change) })
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.get(objectsAt+"a") != nil, l.status(2)}, []any{failed, "objectTaken", true, "failed"})
		})
	}
}

func TestDataOfAnUninstallNeedsAYes(t *testing.T) {
	claim := "---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\nspec: {}\n"
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, second+claim)
	l.install(second + claim)
	plan := l.plansAway(awayOptions())
	expect(t, []any{plan["ready"], stopped_(plan)}, []any{false, []string{"deletesData"}})
	o := awayOptions()
	o.Accept = []string{"deletesData"}
	plan = l.plansAway(o)
	expect(t, input(t, plan)["deletesData"], "PersistentVolumeClaim/data")
	run := l.goesAway(plan)
	expect(t, []any{run["state"], outcomeOf(run)["lostData"]}, []any{succeeded, []any{"PersistentVolumeClaim/data"}})
}

func TestTheClaimsOfASetAreNamed(t *testing.T) {
	set := func(policy string) string {
		return "---\napiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec: {replicas: 2, " + policy + "volumeClaimTemplates: [{metadata: {name: data}, spec: {}}]}\n"
	}
	claims := func(l lab) {
		for _, name := range []string{"data-db-0", "data-db-7", "data-dbx-0"} {
			l.put("/api/v1/namespaces/shop/persistentvolumeclaims/"+name, func(o map[string]any) {
				o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolumeClaim", map[string]any{}
				o["metadata"] = map[string]any{"name": name, "namespace": "shop", "uid": name}
			})
		}
	}
	for policy, stays := range map[string]bool{"": true, "persistentVolumeClaimRetentionPolicy: {whenDeleted: Delete}, ": false} {
		l := lab{newAPI(t), New()}
		l.record(1, common.StatusDeployed, set(policy))
		l.install(set(policy))
		claims(l)
		plan := l.plansAway(awayOptions())
		var of []any
		for _, w := range plan["warnings"].([]any) {
			if w := w.(map[string]any); w["id"] == "stays" {
				of = w["objects"].([]any)
			}
		}
		if stays {
			expect(t, []any{plan["ready"], of}, []any{true, []any{"/PersistentVolumeClaim/shop/data-db-0", "/PersistentVolumeClaim/shop/data-db-7"}})
			l.erase("/api/v1/namespaces/shop/persistentvolumeclaims/data-db-7") // It is read again at the end.
			run := l.goesAway(plan)
			expect(t, []any{run["state"], outcomeOf(run)["left"]}, []any{succeeded, []any{"PersistentVolumeClaim/data-db-0"}})
		} else {
			expect(t, []any{plan["ready"], len(of)}, []any{false, 0})
		}
	}
}

func TestAStopBeforeAnythingWentGivesTheRecordBack(t *testing.T) {
	l := newAwayLab(t)
	plan := l.plansAway(awayOptions())
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.verb == "delete" || it.verb == "get" && it.resource == "configmaps" && l.status(2) == "uninstalling" {
			l.Run(shop).stop(errByPerson)
		}
		return false
	}
	before := l.recordOf(2)
	run := l.goesAway(plan)
	expect(t, []any{run["state"], l.color("a"), l.status(2)}, []any{stopped, "blue", "deployed"})
	after := l.recordOf(2)
	expect(t, []any{after.Info.Description, after.Info.Deleted.IsZero()}, []any{before.Info.Description, true})
}

func (l lab) recordOf(revision int) *release.Release {
	return (&upgradeLab{lab: l}).stored(revision)
}

// told compares what a run of an uninstall says with what the cluster holds.
func (l lab) told(what string) {
	l.t.Helper()
	run := l.seen()
	out := outcomeOf(run)
	left, _ := json.Marshal(out["left"])
	gone := 0
	for _, name := range []string{"a", "b", "new"} {
		there := l.get(objectsAt+name) != nil
		if !there {
			gone++
		}
		if there != strings.Contains(string(left), `"ConfigMap/`+name+`"`) && !strings.Contains(printed(run["steps"]), `"unknown"`) {
			l.t.Errorf("%s: %v, %s is there: %v, and left are %s; %v", what, run["state"], name, there, left, out["text"])
		}
	}
	status := l.status(2)
	switch {
	case run["state"] == succeeded && (gone != 3 || status != "none" || l.status(1) != "none"):
		l.t.Errorf("%s: succeeded with %d gone, and the record says %s", what, gone, status)
	case run["state"] == refused && (gone != 0 || status != "deployed"):
		l.t.Errorf("%s: refused with %d gone, and the record says %s", what, gone, status)
	case status == "none" && gone != 3:
		l.t.Errorf("%s: the record is gone before the objects", what)
	case (run["state"] == failed || run["state"] == stopped) && status == "uninstalling":
		l.t.Errorf("%s: %v, and the record still says uninstalling", what, run["state"])
	case (run["state"] == failed || run["state"] == stopped) && gone != 0 && status == "deployed":
		l.t.Errorf("%s: %d are gone, and the record says deployed", what, gone)
	}
}

func hardAway(t *testing.T, fails bool) (lab, map[string]any) {
	l := newAwayLab(t, removing(release.HookPreDelete, release.HookPostDelete))
	given := input(t, l.plansAway(awayOptions()))
	l.reset()
	if l.ends("Complete"); fails {
		ends := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
			if it.String() == "delete configmaps b" && !it.dry {
				answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
				return true
			}
			return ends(w, r, it)
		}
	}
	return l, given
}

func stopUninstall(t *testing.T) {
	for _, fails := range []bool{false, true} {
		first := 1
		if fails { // Before the request that fails, a stop leaves nothing that the other half did not see.
			first = numberOf(t, "delete configmaps b", func(t *testing.T) (lab, func()) {
				l, given := hardAway(t, true)
				return l, func() { _, _ = l.Uninstall(t.Context(), l.api, shop, given); <-l.Run(shop).done }
			})
		}
		for n, more := first, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hardAway(t, fails)
				var before []string
				took := false
				hit := l.nth(n, func(http.ResponseWriter, call) { took = l.Run(shop).stop(errByPerson); before = l.wrote() })
				_, _ = l.Uninstall(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					if n < 30 {
						t.Error("only", n, "requests")
					}
					more = false
					return
				}
				time.Sleep(10 * time.Millisecond)
				synctest.Wait() // The request that stopped it is over.
				late := objectWrites(l.wrote()[len(before):])
				if took && (len(late) > 1 || len(late) == 1 && late[0] != hit.Load()) {
					t.Errorf("%d %s: written after the stop: %v", n, hit.Load(), late)
				}
				l.told(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

func loseUninstall(t *testing.T) {
	for _, fails := range []bool{false, true} {
		for n, more := 1, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hardAway(t, fails)
				var target atomic.Bool
				hit := l.nth(n, func(_ http.ResponseWriter, it call) { target.Store(it.verb != "watch") })
				l.lose = func(it call) bool { return it.String() == hit.Load() && target.CompareAndSwap(true, false) }
				_, _ = l.Uninstall(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					more = false
					return
				}
				l.told(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

func TestTheRecordGoesLast(t *testing.T) {
	l := newAwayLab(t)
	plan := l.plansAway(awayOptions())
	var once atomic.Bool
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		// Somebody installs the same name again in the moment before the history goes.
		if it.String() == "delete secrets "+keyOf("web", 1) && once.CompareAndSwap(false, true) {
			l.record(3, common.StatusDeployed, second)
		}
		return false
	}
	run := l.goesAway(plan)
	expect(t, []any{l.status(3), l.status(2) != "none", run["state"] == succeeded}, []any{"deployed", true, false})
}

func TestAHistoryThatDoesNotGoIsTold(t *testing.T) {
	l := newAwayLab(t)
	plan := l.plansAway(awayOptions())
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() == "delete secrets "+keyOf("web", 1) {
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
			return true
		}
		return false
	}
	run := l.goesAway(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("a"), l.status(1), l.status(2)}, []any{failed, "historyLeft", "none", "superseded", "uninstalled"})
	expect(t, outcomeOf(run)["text"], "The cluster forbids it: the history was not deleted. Every object is gone.")
	l.on = nil
	expect(t, []any{l.goesAway(l.plansAway(awayOptions()))["state"], l.status(1), l.status(2)}, []any{succeeded, "none", "none"})
}

func TestAnUninstallThatCannotStoreItsEndOffersARecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l, given := hardAway(t, true)
		next := l.on
		var ended atomic.Bool
		l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
			if it.String() == "delete configmaps b" && !it.dry {
				ended.Store(true)
			}
			if ended.Load() && it.String() == "update secrets "+keyOf("web", 2) {
				answer(w, 503, problem(503, "ServiceUnavailable", "PRIVATE"))
				return true
			}
			return next(w, r, it)
		}
		_, _ = l.Uninstall(t.Context(), l.api, shop, given)
		<-l.Run(shop).done
		run := l.seen()
		expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(2), run["recovery"]}, []any{failed, "clusterLost", "uninstalling", map[string]any{"possible": true}})
		l.on = nil
		answer, err := l.PlanRecovery(t.Context(), l.api, shop, "")
		if err != nil || answer["ready"] != true {
			t.Fatal(answer["checks"], err)
		}
	})
}

func TestAHalfUninstalledReleaseCanBeRecovered(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusUninstalling, second)
	answer, err := l.PlanRecovery(t.Context(), l.api, shop, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := l.Recover(t.Context(), l.api, shop, input(t, answer)); err != nil {
		t.Fatal(err)
	}
	expect(t, l.status(1), "failed")
}
