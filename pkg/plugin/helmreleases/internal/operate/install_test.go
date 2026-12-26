package operate

import (
	"errors"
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

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

const (
	freshHook = "apiVersion: batch/v1\nkind: Job\nmetadata: {name: hook, annotations: {helm.sh/hook: 'pre-install,post-install'}}\nspec: {template: {spec: {containers: [{name: x, image: x}]}}}\n"
	widgets   = "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: widgets.x.test}\nspec: {group: x.test, scope: Namespaced, names: {kind: Widget, plural: widgets}, versions: [{name: v1, served: true, storage: true}]}\n"
	widget    = "{{ if .Capabilities.APIVersions.Has \"x.test/v1/Widget\" }}apiVersion: x.test/v1\nkind: Widget\nmetadata: {name: one}\nspec: {}\n{{ end }}"
)

type installLab struct{ upgradeLab }

func newInstallLab(t *testing.T, more map[string]string) *installLab {
	l := &installLab{upgradeLab{lab: lab{newAPI(t), New()}}}
	l.homes = true
	l.put("/api/v1/namespaces/shop", func(o map[string]any) { o["status"] = map[string]any{"phase": "Active"} })
	l.serve(next(more))
	l.reset()
	return l
}

// puts stores an object that this install did not make, with the marks of a release or without any.
func (l *installLab) puts(path, of string) {
	l.put(path, func(o map[string]any) {
		o["apiVersion"], o["kind"] = "v1", "ConfigMap"
		if strings.Contains(path, "/jobs/") {
			o["apiVersion"], o["kind"] = "batch/v1", "Job"
		}
		if metadataOf(o)["name"] = path[strings.LastIndex(path, "/")+1:]; of != "" {
			metadataOf(o)["annotations"] = map[string]any{releaseName: of, releaseNamespace: "shop"}
		}
	})
}

// homeless takes the namespace away.
func (l *installLab) homeless() {
	l.api.mu.Lock()
	defer l.api.mu.Unlock()
	delete(l.objects, "/api/v1/namespaces/shop")
}

func installOptions() Options {
	return Options{Wait: WaitHooks, OnFailure: Leave, Timeout: 5 * time.Second, Storage: inSecrets, New: &NewRelease{}}
}

func (l *installLab) plans(o Options, values string) map[string]any {
	l.t.Helper()
	plan := func(o Options) (map[string]any, error) {
		return l.PlanInstall(l.t.Context(), l.api, shop, o, ofRepository(values))
	}
	answer, err := plan(saysYes(o, plan))
	if err != nil {
		l.t.Fatal(err)
	}
	if _, err := sdk.ValueFromNative(answer); err != nil {
		l.t.Fatal(err)
	}
	l.titled(answer)
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Fatalf("the plan tells a value: %s", text)
	}
	return answer
}

func (l *installLab) does(plan map[string]any) map[string]any {
	l.t.Helper()
	_, _ = l.Install(l.t.Context(), l.api, shop, input(l.t, plan))
	run := l.Run(shop)
	<-run.done
	return l.seen()
}

// checked answers the state of a check, or nothing.
func checked(plan map[string]any, id string) string {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c["state"].(string)
		}
	}
	return ""
}

func stopped_(plan map[string]any) (out []string) {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["blocks"] == true {
			out = append(out, c["id"].(string))
		}
	}
	return out
}

func TestAnInstallDoesWhatItsPlanSays(t *testing.T) {
	for _, storage := range []string{inSecrets, inConfigMaps} {
		t.Run(storage, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": freshHook, "web/templates/NOTES.txt": "Open it at {{ .Values.color }}.\n"})
			o := installOptions()
			o.Storage = storage
			plan := l.plans(o, "extra: true\npassword: canary-typed\n")
			expect(t, l.wrote(), []string(nil))
			expect(t, plan["counts"], map[string]any{create: int64(3), existing: int64(0), unknown: int64(0)})
			expect(t, plan["summary"], "Installs web 2.0.0 as web in shop. Creates 3, runs 2 hooks.")
			expect(t, plan["execute"].(map[string]any)["input"].(map[string]any)["source"], "lab")
			expect(t, plan["notes"], "Open it at <hidden>.")
			expect(t, []any{plan["head"], plan["base"], plan["taken"], plan["result"]}, []any{nil, nil, nil, int64(1)})
			l.ends("Complete")
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["text"], outcomeOf(run)["left"], outcomeOf(run)["uninstalled"]}, []any{succeeded, "Installed web 2.0.0 as web (r1).", []any{}, "no"})
			expect(t, results(run), "Job/hook succeeded, ConfigMap/a created, ConfigMap/b created, ConfigMap/extra created, Job/hook succeeded")
			expect(t, run["record"].(map[string]any)["status"], "deployed")
			if storage == inConfigMaps {
				return
			}
			kept := l.stored(1)
			expect(t, kept.Config, map[string]any{"extra": true, "password": "canary-typed"})
			expect(t, []any{kept.Info.Description, kept.ApplyMethod, kept.Info.Status, kept.Info.Notes, kept.Info.FirstDeployed.IsZero()}, []any{"Install complete", "csa", common.StatusDeployed, "Open it at green.\n", false})
		})
	}
}

func TestAnInstallThatCannotBegin(t *testing.T) {
	hidden := func(l *installLab, path string) {
		l.puts(path, "")
	}
	for name, it := range map[string]struct {
		more   map[string]string
		change func(*installLab, *Options)
		blocks string
		text   string
	}{
		"name taken": {change: func(l *installLab, _ *Options) { l.record(4, common.StatusFailed, second) }, blocks: "name", text: "A release has this name: r4 is failed."},
		"name in the other store": {change: func(l *installLab, o *Options) {
			l.record(1, common.StatusDeployed, second)
			o.Storage = inConfigMaps
		}, blocks: "name", text: "A release has this name: r1 is deployed."},
		"history kept": {change: func(l *installLab, _ *Options) { l.record(2, common.StatusUninstalled, second) }, blocks: "name", text: "The history of an uninstalled release has this name."},
		"no namespace": {change: func(l *installLab, _ *Options) { l.homeless() }, blocks: "namespace"},
		"namespace goes": {change: func(l *installLab, _ *Options) {
			l.put("/api/v1/namespaces/shop", func(o map[string]any) { o["status"] = map[string]any{"phase": "Terminating"} })
		}, blocks: "namespace"},
		"object of nobody": {change: func(l *installLab, _ *Options) { hidden(l, objectsAt+"a") }, blocks: "exists", text: "ConfigMap/a exists. No release owns it."},
		"object of another": {change: func(l *installLab, _ *Options) {
			l.puts(objectsAt+"a", "other")
		}, blocks: "exists", text: "ConfigMap/a exists and belongs to release shop/other."},
		"object of its own past": {change: func(l *installLab, _ *Options) {
			l.puts(objectsAt+"a", "web")
		}, blocks: "exists", text: "ConfigMap/a exists. An earlier release of this name left it."},
		"own namespace": {more: map[string]string{"web/templates/ns.yaml": "apiVersion: v1\nkind: Namespace\nmetadata: {name: shop}\n"}, change: func(l *installLab, o *Options) {
			l.homeless()
			o.New.CreateNamespace = true
		}, blocks: "exists", text: "Namespace/shop is made first, for the record, so the chart cannot make it."},
		"hook exists":       {more: map[string]string{"web/templates/hook.yaml": freshHook}, change: func(l *installLab, _ *Options) { hidden(l, "/apis/batch/v1/namespaces/shop/jobs/hook") }, blocks: "hooks"},
		"hook is an object": {more: map[string]string{"web/templates/hook.yaml": strings.NewReplacer("batch/v1", "v1", "Job", "ConfigMap", "name: hook", "name: a", "spec:", "data: {} #").Replace(freshHook)}, blocks: "hooks", text: "ConfigMap/a is a hook and an object of the chart at once."},
		"no definition":     {more: map[string]string{"web/crds/x.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: x}\n"}, blocks: "crds", text: "web/crds/x.yaml holds something that is no definition of apiextensions.k8s.io/v1."},
		"not served":        {more: map[string]string{"web/templates/w.yaml": "apiVersion: x.test/v1\nkind: Widget\nmetadata: {name: one}\n"}, blocks: "served"},
		"skipped": {more: map[string]string{"web/crds/w.yaml": widgets, "web/templates/w.yaml": "apiVersion: x.test/v1\nkind: Widget\nmetadata: {name: one}\n"},
			change: func(_ *installLab, o *Options) { o.New.SkipDefinitions = true }, blocks: "served", text: "The cluster does not serve x.test/v1 Widget. The definitions of the chart are skipped."},
		"quota": {change: func(l *installLab, _ *Options) {
			l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
				if it.String() != "create configmaps a" {
					return false
				}
				answer(w, 403, problem(403, "Forbidden", "exceeded quota: PRIVATE"))
				return true
			}
		}, blocks: "dryRun"},
		"no right": {change: func(l *installLab, _ *Options) {
			l.deny = func(verb, resource, _ string) bool { return verb == "delete" && resource == "secrets" }
		}, blocks: "access"},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, it.more)
			o := installOptions()
			if name == "no right" {
				o.OnFailure = Uninstall
			}
			if it.change != nil {
				it.change(l, &o)
			}
			l.reset()
			plan := l.plans(o, "")
			expect(t, stopped_(plan), []string{it.blocks})
			expect(t, []any{plan["ready"], plan["execute"]}, []any{false, nil})
			expect(t, plan["namespace"].(map[string]any)["create"], o.New.CreateNamespace)
			if it.text != "" {
				expect(t, textOf(plan, it.blocks), it.text)
			}
			expect(t, l.wrote(), []string(nil))
		})
	}
	l := newInstallLab(t, nil)
	for _, name := range []string{"", "Web", "a_b", strings.Repeat("a", 54), "-a"} {
		if _, err := l.PlanInstall(t.Context(), l.api, Key{Namespace: "shop", Name: name}, installOptions(), ofRepository("")); sdk.ErrorCode(err) != "INVALID_INPUT" {
			t.Errorf("%q: %v", name, err)
		}
	}
}

func TestTheNamespaceOfAnInstall(t *testing.T) {
	bare := func(t *testing.T) (*installLab, map[string]any) {
		l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": freshHook})
		l.homeless()
		o := installOptions()
		o.New.CreateNamespace, o.OnFailure = true, Uninstall
		plan := l.plans(o, "")
		expect(t, plan["namespace"], map[string]any{"name": "shop", "state": missing, "create": true})
		expect(t, []string{checked(plan, "dryRun"), checked(plan, "hooks"), checked(plan, "storage")}, []string{unknown, unknown, unknown})
		expect(t, plan["uninstall"].(map[string]any)["stays"], []any{"Namespace/shop"})
		for _, it := range plan["objects"].([]any) {
			expect(t, []any{it.(map[string]any)["after"], it.(map[string]any)["reason"]}, []any{"manifest", withNamespace})
		}
		expect(t, input(t, plan)["namespace"], "Creates shop")
		return l, plan
	}
	t.Run("made", func(t *testing.T) {
		l, plan := bare(t)
		l.ends("Complete")
		expect(t, l.does(plan)["state"], succeeded)
		expect(t, metadataOf(l.get("/api/v1/namespaces/shop"))["labels"], map[string]any{"name": "shop"})
	})
	t.Run("never deleted", func(t *testing.T) {
		l, plan := bare(t)
		l.ends("Failed")
		run := l.does(plan)
		expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["uninstalled"], outcomeOf(run)["left"], run["record"]}, []any{failed, "hookFailed", succeeded, []any{"Namespace/shop"}, nil})
		if l.get("/api/v1/namespaces/shop") == nil || l.get("/apis/batch/v1/namespaces/shop/jobs/hook") != nil || l.get("/api/v1/namespaces/shop/secrets/sh.helm.release.v1.web.v1") != nil {
			t.Error(l.wrote())
		}
	})
	t.Run("without a record", func(t *testing.T) {
		l, plan := bare(t)
		l.deny = func(verb, resource, _ string) bool { return verb == "create" && resource == "secrets" }
		run := l.does(plan)
		expect(t, []any{run["state"], outcomeOf(run)["left"]}, []any{failed, []any{"Namespace/shop"}})
		t.Log(outcomeOf(run)["text"])
	})
}

func TestTheDefinitionsOfAnInstall(t *testing.T) {
	files := map[string]string{"web/crds/w.yaml": widgets, "web/templates/w.yaml": widget}
	t.Run("made first", func(t *testing.T) {
		l := newInstallLab(t, files)
		plan := l.plans(installOptions(), "")
		crd := plan["crds"].([]any)[0].(map[string]any)
		expect(t, []any{crd["name"], crd["state"], crd["action"]}, []any{"widgets.x.test", missing, create})
		expect(t, checked(plan, "dryRun"), unknown)
		expect(t, input(t, plan)["clusterWide"], "1 definition, rights that nobody could judge")
		run := l.does(plan)
		expect(t, run["state"], succeeded)
		wrote := l.wrote()
		first, other := slices.Index(wrote, "create customresourcedefinitions widgets.x.test"), slices.Index(wrote, "create widgets one")
		if first < 0 || other < first {
			t.Error(wrote)
		}
	})
	t.Run("left alone", func(t *testing.T) {
		l := newInstallLab(t, files)
		l.put(definitionsAt+"widgets.x.test", func(o map[string]any) {
			metadataOf(o)["name"] = "widgets.x.test"
			o["spec"] = map[string]any{"group": "x.test", "scope": "Namespaced", "names": map[string]any{"kind": "Widget", "plural": "widgets"}, "versions": []any{map[string]any{"name": "v1", "served": true, "storage": true, "deprecated": true}, map[string]any{"name": "v2", "served": true}}}
		})
		l.reset()
		plan := l.plans(installOptions(), "")
		expect(t, plan["crds"].([]any)[0].(map[string]any)["action"], leave)
		if !slices.Contains(warned(plan), "definitionsDiffer") {
			t.Error(warned(plan))
		}
		expect(t, l.does(plan)["state"], succeeded)
		if slices.ContainsFunc(l.wrote(), func(s string) bool { return strings.Contains(s, "customresourcedefinitions") }) {
			t.Error(l.wrote())
		}
	})
	t.Run("never deleted", func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/crds/w.yaml": widgets, "web/templates/w.yaml": widget, "web/templates/hook.yaml": strings.Replace(freshHook, "pre-install,", "", 1)})
		o := installOptions()
		o.OnFailure = Uninstall
		plan := l.plans(o, "")
		expect(t, stopped_(plan), []string{"deletesData"}) // Nobody knows what goes with a Widget.
		o.Accept = []string{"deletesData"}
		plan = l.plans(o, "")
		l.ends("Failed")
		run := l.does(plan)
		expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["left"], l.color("a")}, []any{succeeded, []any{"CustomResourceDefinition/widgets.x.test"}, "none"})
		if l.get(definitionsAt+"widgets.x.test") == nil || l.get("/apis/x.test/v1/namespaces/shop/widgets/one") != nil {
			t.Error(l.wrote())
		}
	})
}

func TestAFailedInstallIsLeft(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": strings.Replace(freshHook, "pre-install,", "", 1)})
	plan := l.plans(installOptions(), "")
	expect(t, plan["uninstall"], nil)
	l.ends("Failed")
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["uninstalled"], l.status(1), l.color("a")}, []any{failed, "no", "failed", "green"})
	expect(t, outcomeOf(run)["left"], []any{"ConfigMap/a", "ConfigMap/b", "Job/hook"})
}

func TestAnUninstallAfterAFailureLeavesWhatIsNotItsOwn(t *testing.T) {
	keeps := "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: keeps, annotations: {helm.sh/resource-policy: keep}}\ndata: {color: kept}\n"
	late := strings.Replace(freshHook, "pre-install,", "", 1)
	for name, change := range map[string]func(*installLab){
		"replaced": func(l *installLab) {
			l.put(objectsAt+"b", func(o map[string]any) { metadataOf(o)["uid"] = "another" })
		},
		"taken over": func(l *installLab) { l.record(2, common.StatusDeployed, second) },
		"with data": func(l *installLab) {
			uid := metadataOf(l.get(objectsAt + "a"))["uid"]
			l.put("/api/v1/namespaces/shop/persistentvolumeclaims/grown", func(o map[string]any) {
				o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolumeClaim", map[string]any{}
				o["metadata"] = map[string]any{"name": "grown", "namespace": "shop", "uid": "claim", "ownerReferences": []any{map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "name": "a", "uid": uid}}}
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": late, "web/templates/keeps.yaml": keeps})
			o := installOptions()
			o.OnFailure = Uninstall
			plan := l.plans(o, "")
			expect(t, plan["uninstall"].(map[string]any)["stays"], []any{"ConfigMap/keeps"})
			l.ends("Failed")
			ends := l.on
			var once atomic.Bool
			l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
				if it.verb == "watch" && it.resource == "jobs" && once.CompareAndSwap(false, true) {
					change(l)
				}
				return ends(w, r, it)
			}
			run := l.does(plan)
			if l.get(objectsAt+"b") == nil || l.color("keeps") != "kept" {
				t.Error(l.wrote())
			}
			switch name {
			case "with data":
				expect(t, []any{outcomeOf(run)["uninstalled"], l.color("a"), l.status(1)}, []any{refused, "green", "failed"})
				expect(t, outcomeOf(run)["uninstallReason"], "That would delete other data than the plan named. Deletes PersistentVolumeClaim/grown and the data in it.")
			case "replaced":
				expect(t, []any{outcomeOf(run)["uninstalled"], outcomeOf(run)["left"], l.color("a")}, []any{succeeded, []any{"ConfigMap/keeps"}, "none"})
			default:
				expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("a")}, []any{stopped, "takenOver", "green"})
			}
		})
	}
}

func TestWhatAppearsAfterThePlanIsNotTaken(t *testing.T) {
	l := newInstallLab(t, nil)
	plan := l.plans(installOptions(), "")
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() == "create secrets sh.helm.release.v1.web.v1" && !it.dry {
			l.put(objectsAt+"b", func(o map[string]any) {
				o["data"] = map[string]any{"color": "theirs"}
				o["kind"], o["apiVersion"] = "ConfigMap", "v1"
			})
		}
		return false
	}
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("b"), l.status(1)}, []any{failed, "objectTaken", "theirs", "failed"})
	if got := outcomeOf(run)["left"].([]any); slices.Contains(got, any("ConfigMap/b")) {
		t.Error(got)
	}
	t.Log(outcomeOf(run)["text"])
}

func TestAnInstallIsHeldToItsPlan(t *testing.T) {
	for name, change := range map[string]func(*installLab){
		"name":       func(l *installLab) { l.record(1, common.StatusDeployed, second) },
		"object":     func(l *installLab) { l.puts(objectsAt+"a", "") },
		"namespace":  func(l *installLab) { l.homeless() },
		"definition": func(l *installLab) { l.put(definitionsAt+"widgets.x.test", func(map[string]any) {}) },
		"login":      func(l *installLab) { l.login = "other" },
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/crds/w.yaml": widgets})
			plan := l.plans(installOptions(), "")
			change(l)
			l.reset()
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"]}, []any{refused, "planDiffers"})
			expect(t, l.wrote(), []string(nil))
			t.Log(outcomeOf(run)["text"])
		})
	}
}

func TestTheQuestionSaysHowFarAnInstallReaches(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/rbac.yaml": roleOf("ClusterRole", "reads", "{apiGroups: [''], resources: [secrets], verbs: [get]}") + binds("RoleBinding", "reader", "reads", account)})
	plan := l.plans(installOptions(), "")
	expect(t, told_(plan), "ClusterRole/reads false [secrets][ServiceAccount/shop/sa]")
	expect(t, input(t, plan)["clusterWide"], "1 cluster object, wide rights")
}

// whole says that what a run of an install tells is what the cluster holds.
func (l *installLab) whole(what string) {
	l.t.Helper()
	run := l.seen()
	out := outcomeOf(run)
	left := fmt.Sprint(out["left"])
	for name, path := range map[string]string{"ConfigMap/a": objectsAt + "a", "ConfigMap/b": objectsAt + "b", "Job/hook": "/apis/batch/v1/namespaces/shop/jobs/hook", "CustomResourceDefinition/widgets.x.test": definitionsAt + "widgets.x.test", "Namespace/shop": "/api/v1/namespaces/shop"} {
		there := l.get(path) != nil
		if run["state"] == succeeded {
			if !there {
				l.t.Errorf("%s: succeeded without %s", what, name)
			}
			continue
		}
		if there != strings.Contains(left, name) && run["state"] != unknown && !strings.Contains(printed(run["steps"]), `"unknown"`) {
			l.t.Errorf("%s: %v, %s is there: %v, and told as left: %s; %v", what, run["state"], name, there, left, out["text"])
		}
	}
	record := l.get("/api/v1/namespaces/shop/secrets/sh.helm.release.v1.web.v1")
	switch {
	case run["state"] == stopped && out["uninstalled"] != "no":
		l.t.Errorf("%s: uninstalled after a stop", what)
	case out["uninstalled"] == succeeded && (record != nil || run["record"] != nil):
		l.t.Errorf("%s: uninstalled, and the record is there", what)
	case run["state"] == succeeded && l.status(1) != "deployed", run["state"] == failed && record != nil && l.status(1) != "failed":
		l.t.Errorf("%s: %v, and the record says %s", what, run["state"], l.status(1))
	}
}

func hardInstall(t *testing.T, fails bool) (*installLab, map[string]any) {
	l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": freshHook, "web/crds/w.yaml": widgets, "web/templates/w.yaml": widget})
	l.homeless()
	o := installOptions()
	o.New.CreateNamespace, o.OnFailure, o.Accept = true, Uninstall, []string{"deletesData"}
	given := input(t, l.plans(o, ""))
	l.reset()
	if l.ends("Complete"); fails {
		ends := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
			if it.String() == "create widgets one" && !it.dry {
				answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
				return true
			}
			return ends(w, r, it)
		}
	}
	return l, given
}

func stopInstall(t *testing.T) {
	for _, fails := range []bool{false, true} {
		first := 1
		if fails { // Before the request that fails, a stop leaves nothing that the other half did not see.
			first = numberOf(t, "create widgets one", func(t *testing.T) (lab, func()) {
				l, given := hardInstall(t, true)
				return l.lab, func() { _, _ = l.Install(t.Context(), l.api, shop, given); <-l.Run(shop).done }
			})
		}
		for n, more := first, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hardInstall(t, fails)
				var before []string
				took := false
				hit := l.nth(n, func(http.ResponseWriter, call) { took = l.Run(shop).stop(errByPerson); before = l.wrote() })
				_, _ = l.Install(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					if n < 40 {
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
				l.whole(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

func loseInstall(t *testing.T) {
	for _, fails := range []bool{false, true} {
		for n, more := 1, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hardInstall(t, fails)
				var target atomic.Bool
				hit := l.nth(n, func(_ http.ResponseWriter, it call) { target.Store(it.verb != "watch") })
				l.lose = func(it call) bool { return it.String() == hit.Load() && target.CompareAndSwap(true, false) }
				_, _ = l.Install(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					more = false
					return
				}
				l.whole(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

// The repository of a chart of Artifact Hub becomes a source with the start of its install, and not with a look at it.
func TestAnInstallFromArtifactHubKeepsItsSourceWhenItStarts(t *testing.T) {
	ofHub := func(l *installLab) map[string]any {
		give := l.charts
		l.charts = func(ref host.ChartRef) (host.Package, error) {
			expect(t, ref, host.ChartRef{Repository: "org", Chart: "web", Version: "2.0.0", Hub: true})
			found, err := give(ref)
			found.Repository = "https://charts.org.test"
			return found, err
		}
		asked := Upgrade{Source: Source{Kind: FromHub, ChartRef: host.ChartRef{Repository: "org", Chart: "web", Version: "2.0.0"}}}
		plan, err := l.PlanInstall(t.Context(), l.api, shop, installOptions(), asked)
		if err != nil {
			t.Fatal(err)
		}
		expect(t, plan["chart"].(map[string]any)["source"], "hub")
		return plan
	}
	l := newInstallLab(t, nil)
	plan := ofHub(l)
	expect(t, l.kept, []string(nil))

	// Without its source nobody finds its next version, so nothing begins.
	l.unkept = errors.New("the list cannot be written")
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"]}, []any{refused, "sourceNotKept"})
	expect(t, l.wrote(), []string(nil))

	l = newInstallLab(t, nil) // The install fails, and the source stays.
	plan = ofHub(l)
	l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if c.verb != "create" || c.resource != "configmaps" || c.dry {
			return false
		}
		w.WriteHeader(http.StatusInternalServerError)
		return true
	}
	run = l.does(plan)
	expect(t, run["state"] == succeeded, false)
	expect(t, l.kept, []string{"org https://charts.org.test web 2.0.0"})
	expect(t, l.originOf(1), "repo:org")

	l = newInstallLab(t, nil) // Something else has the name since. The run is refused, and leaves nothing.
	plan = ofHub(l)
	l.record(1, common.StatusDeployed, second)
	expect(t, l.does(plan)["state"], refused)
	expect(t, l.kept, []string(nil))

	l = newInstallLab(t, nil)
	l.does(l.plans(installOptions(), ""))
	expect(t, l.kept, []string(nil))
	for _, name := range []string{"../x", "Org", ""} {
		_, err := l.PlanInstall(t.Context(), l.api, shop, installOptions(), Upgrade{Source: Source{Kind: FromHub, ChartRef: host.ChartRef{Repository: name, Chart: "web", Version: "2.0.0"}}})
		expect(t, sdk.ErrorCode(err), "INVALID_INPUT")
	}
}
