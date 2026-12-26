package operate

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
)

// beside is what the comparison with live says, in words: each object that is not as it was stored, with its places.
func (l lab) beside(revision int) (map[string]any, string) {
	l.t.Helper()
	answer, err := l.CompareLive(l.t.Context(), l.api, shop, revision, "")
	if err != nil {
		l.t.Fatal(err)
	}
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Errorf("the comparison tells a value: %s", text)
	}
	if wrote := l.wrote(); len(wrote) != 0 {
		l.t.Errorf("a comparison writes: %v", wrote)
	}
	var out strings.Builder
	for _, it := range answer["objects"].([]any) {
		o := it.(map[string]any)
		fmt.Fprintf(&out, "%s/%s %s", o["kind"], o["name"], o["state"])
		if o["dry"] != "" && o["dry"] != "tried" {
			fmt.Fprintf(&out, " %s", o["dry"])
		}
		for _, it := range o["fields"].([]any) {
			f := it.(map[string]any)
			if f["hidden"] == true {
				fmt.Fprintf(&out, "; %s hidden", f["path"])
			} else {
				fmt.Fprintf(&out, "; %s %v > %v", f["path"], f["stored"], f["live"])
			}
			if f["by"] != nil {
				fmt.Fprintf(&out, " by %s", f["by"])
			}
		}
		out.WriteByte('\n')
	}
	return answer, strings.TrimSpace(out.String())
}

func wroteBy(o map[string]any, name string, fields map[string]any) {
	metadata := metadataOf(o)
	all, _ := metadata["managedFields"].([]any)
	metadata["managedFields"] = append(all, map[string]any{"manager": name, "operation": "Update", "time": fmt.Sprintf("2026-12-2%dT10:00:00Z", len(all)+1), "fieldsType": "FieldsV1", "fieldsV1": fields})
}

func TestWhatIsNotAsItWasStored(t *testing.T) {
	path := "/apis/apps/v1/namespaces/shop/deployments/web"
	image := func(name string) map[string]any {
		return map[string]any{"f:spec": map[string]any{"f:template": map[string]any{"f:spec": map[string]any{"f:containers": map[string]any{`k:{"name":"` + name + `"}`: map[string]any{".": map[string]any{}, "f:image": map[string]any{}}}}}}}
	}
	manifest := deployment("nginx:1", "web", 2) + configMap("a", "blue") + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: login}\ndata: {password: Y2FuYXJ5}\n"
	begin := func(t *testing.T) lab {
		l := lab{newAPI(t), New()}
		l.record(1, common.StatusDeployed, manifest)
		l.install(manifest)
		l.reset()
		return l
	}
	container := func(o map[string]any) map[string]any {
		spec := o["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
		return spec["containers"].([]any)[0].(map[string]any)
	}
	for name, c := range map[string]struct {
		change func(lab)
		want   string
	}{
		"nothing": {func(lab) {}, ""},
		"an image that a person set": {func(l lab) {
			l.put(path, func(o map[string]any) {
				container(o)["image"] = "nginx:1-fix"
				wroteBy(o, "helm", image("web"))
				wroteBy(o, "kubectl-edit", image("web"))
				wroteBy(o, "other", image("side"))
			})
		}, "Deployment/web differs; spec.template.spec.containers[web].image nginx:1 > nginx:1-fix by kubectl-edit"},
		"the number that an autoscaler set": {func(l lab) {
			l.put("/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers/web", func(o map[string]any) {
				o["apiVersion"], o["kind"], metadataOf(o)["name"] = "autoscaling/v2", "HorizontalPodAutoscaler", "web"
				o["spec"] = map[string]any{"maxReplicas": 9, "scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "web"}}
			})
			l.put(path, func(o map[string]any) {
				o["spec"].(map[string]any)["replicas"] = 7
				wroteBy(o, "kube-controller-manager", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}}})
			})
		}, ""},
		"a name of the cluster that a person took": {func(l lab) {
			l.put(path, func(o map[string]any) {
				o["spec"].(map[string]any)["replicas"], container(o)["image"] = 7, "nginx:1-fix"
				wroteBy(o, "kube-controller-manager", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}, "f:template": image("web")["f:spec"].(map[string]any)["f:template"]}})
			})
		}, "Deployment/web differs; spec.replicas 2 > 7 by kube-controller-manager; spec.template.spec.containers[web].image nginx:1 > nginx:1-fix by kube-controller-manager"},
		"the number that a person set": {func(l lab) {
			l.put(path, func(o map[string]any) {
				o["spec"].(map[string]any)["replicas"] = 7
				wroteBy(o, "kubectl", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}}})
			})
		}, "Deployment/web differs; spec.replicas 2 > 7 by kubectl"},
		"what only the cluster has": {func(l lab) {
			l.put(path, func(o map[string]any) {
				spec := o["spec"].(map[string]any)
				spec["progressDeadlineSeconds"], o["status"] = 600, map[string]any{"replicas": 2}
			})
		}, ""},
		"what a person added": {func(l lab) {
			l.put(path, func(o map[string]any) {
				inner := o["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
				inner["hostNetwork"] = true
				inner["containers"] = append(inner["containers"].([]any), map[string]any{"name": "proxy", "image": "mesh", "imagePullPolicy": "Always", "securityContext": map[string]any{"privileged": true}})
				wroteBy(o, "kubectl-edit", map[string]any{"f:spec": map[string]any{"f:template": map[string]any{"f:spec": map[string]any{"f:hostNetwork": map[string]any{}}}}})
			})
			l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["more"] = "canary" })
		}, "ConfigMap/a differs; data.more hidden\nDeployment/web differs; spec.template.spec.containers[proxy].image <nil> > mesh; spec.template.spec.containers[proxy].securityContext.privileged <nil> > true; spec.template.spec.hostNetwork <nil> > true by kubectl-edit"},
		"an annotation that its writer took away": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) { delete(metadataOf(o)["labels"].(map[string]any), managedBy) })
		}, "ConfigMap/a differs; metadata.labels[app.kubernetes.io/managed-by] Helm > <nil>"},
		"a value that can be secret": {func(l lab) {
			l.put("/api/v1/namespaces/shop/secrets/login", func(o map[string]any) { o["data"] = map[string]any{"password": "UFJJVkFURQ=="} })
			l.put(objectsAt+"a", func(o map[string]any) { o["data"] = map[string]any{"color": "PRIVATE"} })
		}, "ConfigMap/a differs; data.color hidden\nSecret/login differs; data.password hidden"},
		"what somebody wrote in the second in which Helm did": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				o["data"] = map[string]any{"color": "PRIVATE"}
				wroteBy(o, "helm", map[string]any{"f:data": map[string]any{}})
				metadata := metadataOf(o)
				at := metadata["managedFields"].([]any)[0].(map[string]any)["time"]
				wroteBy(o, "Rancher", map[string]any{"f:data": map[string]any{"f:color": map[string]any{}}})
				metadata["managedFields"].([]any)[1].(map[string]any)["time"] = at
			})
		}, "ConfigMap/a differs; data.color hidden by Rancher"},
		"an object that is gone": {func(l lab) { l.api.mu.Lock(); defer l.api.mu.Unlock(); delete(l.objects, path) }, "Deployment/web missing"},
		"an object of another release": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				metadataOf(o)["annotations"] = map[string]any{releaseName: "other", releaseNamespace: "shop"}
			})
		}, "ConfigMap/a taken"},
	} {
		t.Run(name, func(t *testing.T) {
			l := begin(t)
			c.change(l)
			answer, got := l.beside(1)
			expect(t, got, c.want)
			total := int64(0)
			for _, state := range []string{asStored, differs, absent, taken, unknown} {
				total += answer["counts"].(map[string]any)[state].(int64)
			}
			expect(t, total, int64(3))
			if name == "the number that an autoscaler set" {
				expect(t, answer["byCluster"], int64(1))
			}
		})
	}
	t.Run("without the right to change it", func(t *testing.T) {
		l := begin(t)
		l.put(path, func(o map[string]any) { container(o)["image"] = "nginx:1-fix" })
		l.deny = func(verb, resource, _ string) bool { return verb == "patch" && resource == "deployments" }
		answer, got := l.beside(1)
		expect(t, got, "Deployment/web differs untried; spec.template.spec.containers[web].image nginx:1 > nginx:1-fix")
		expect(t, []any{answer["counts"].(map[string]any)["untried"], answer["objects"].([]any)[0].(map[string]any)["needs"]}, []any{int64(1), "patch deployments.apps in shop"})
	})
	added := func(l lab, by string) {
		l.put(path, func(o map[string]any) {
			o["spec"].(map[string]any)["progressDeadlineSeconds"], o["spec"].(map[string]any)["paused"] = 600, true
			wroteBy(o, "helm", map[string]any{"f:spec": map[string]any{"f:progressDeadlineSeconds": map[string]any{}}})
			if by != "" {
				wroteBy(o, by, map[string]any{"f:spec": map[string]any{"f:paused": map[string]any{}}})
			}
		})
		l.deny = func(verb, resource, _ string) bool { return verb == "update" && resource == "deployments" }
	}
	t.Run("without the word of the server on what was added", func(t *testing.T) {
		for _, by := range []string{"kubectl", "omniview", "omniview-kubernetes", "helm-dashboard", "my-helm"} {
			l := begin(t)
			added(l, by)
			_, got := l.beside(1)
			expect(t, got, "Deployment/web differs; spec.paused <nil> > true by "+by)
		}
	})
	t.Run("without anybody who can say who added it", func(t *testing.T) {
		for _, by := range []string{"helm", "helm-controller", "terraform-provider-helm_v3.1.0_x5"} {
			l := begin(t)
			added(l, by)
			answer, got := l.beside(1)
			expect(t, got, "Deployment/web unsure")
			expect(t, answer["objects"].([]any)[0].(map[string]any)["needs"], "update deployments.apps in shop")
		}
	})
	t.Run("an edit in the editor of this plugin", func(t *testing.T) {
		for _, denied := range []bool{false, true} {
			l := begin(t)
			l.put(objectsAt+"a", func(o map[string]any) {
				o["data"] = map[string]any{"color": "canary-red", "more": "canary-x"}
				wroteBy(o, "omniview", map[string]any{"f:data": map[string]any{"f:color": map[string]any{}, "f:more": map[string]any{}}})
			})
			l.deny = func(verb, resource, _ string) bool {
				return denied && verb != "get" && verb != "list" && resource == "configmaps"
			}
			_, got := l.beside(1)
			want := "ConfigMap/a differs; data.color hidden by omniview; data.more hidden by omniview"
			if denied {
				want = strings.Replace(want, "differs", "differs untried", 1)
			}
			expect(t, got, want)
		}
	})
	t.Run("a repair of what is not deployed any more", func(t *testing.T) {
		l := lab{newAPI(t), New()}
		l.install(manifest)
		l.record(1, common.StatusSuperseded, manifest)
		l.record(2, common.StatusDeployed, manifest)
		p, err := l.Plan(t.Context(), l.api, shop, Options{To: 1, Repair: true, Wait: WaitHooks, Timeout: time.Minute, OnFailure: Leave})
		if text := printed(p); err != nil || p["ready"] != false || !strings.Contains(text, "is not deployed any more") {
			t.Error(err, text)
		}
	})
	t.Run("a repair says what it leaves", func(t *testing.T) {
		l := begin(t)
		l.put(path, func(o map[string]any) {
			container(o)["image"] = "nginx:1-fix"
			inner := o["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
			inner["containers"] = append(inner["containers"].([]any), map[string]any{"name": "debug", "image": "busybox", "securityContext": map[string]any{"privileged": true}})
		})
		l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["more"] = "canary" })
		o := options()
		o.To = 1
		p, err := l.Plan(t.Context(), l.api, shop, o)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		for _, it := range p["objects"].([]any) {
			object := it.(map[string]any)
			for _, it := range listIn(object["stays"]) {
				place := it.(map[string]any)
				got[place["path"].(string)] = fmt.Sprint(object["action"], " ", place["root"], " ", place["live"])
			}
		}
		pod := "spec.template.spec.containers[debug]"
		expect(t, got, map[string]string{pod + ".image": "change " + pod + " busybox", pod + ".securityContext.privileged": "change " + pod + " true", "data.more": "same data.more <nil>"})
		if text := printed(p); !strings.Contains(text, "Leaves what others put into ConfigMap/a and Deployment/web") && !strings.Contains(text, "Leaves what others put into Deployment/web and ConfigMap/a") || strings.Contains(text, "canary") {
			t.Error(text)
		}
	})
	t.Run("what nobody may read", func(t *testing.T) {
		l := begin(t)
		l.deny = func(verb, resource, _ string) bool { return verb == "get" && resource == "configmaps" }
		answer, got := l.beside(1)
		expect(t, got, "ConfigMap/a unknown")
		expect(t, answer["objects"].([]any)[0].(map[string]any)["needs"], "get configmaps in shop")
	})
	t.Run("a kind that is not served any more", func(t *testing.T) {
		l := lab{newAPI(t), New()}
		l.record(1, common.StatusDeployed, configMap("a", "blue")+"---\napiVersion: gone.test/v1\nkind: Widget\nmetadata: {name: w}\n")
		l.install(configMap("a", "red"))
		l.reset()
		_, got := l.beside(1)
		expect(t, got, "ConfigMap/a differs; data.color hidden\nWidget/w unknown")
	})
}

// What the server makes of a value each time is no difference that anybody can repair.
func TestWhatTheServerWritesEachTimeIsNoDrift(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, configMap("a", "blue"))
	l.install(configMap("a", "mirror/blue"))
	l.reset()
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.verb != "patch" && c.verb != "update" {
			return false
		}
		if r.URL.Query().Get("dryRun") != "All" {
			t.Error("a patch without the mark of a dry run")
		}
		answer(w, 200, l.get(objectsAt+"a"))
		return true
	}
	_, got := l.beside(1)
	expect(t, got, "")
}

// Objects that are as they were stored need one read, and no dry run. A cluster that hangs leaves the rest unknown.
func TestAComparisonIsBounded(t *testing.T) {
	var body strings.Builder
	for i := range 300 {
		body.WriteString(configMap(fmt.Sprint("m-", i), "blue"))
	}
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusDeployed, body.String())
	l.install(body.String())
	l.put(objectsAt+"m-7", func(o map[string]any) { o["data"] = map[string]any{"color": "red"} })
	l.reset()
	reads, patches := 0, 0
	l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
		l.api.mu.Lock()
		defer l.api.mu.Unlock()
		if c.verb == "patch" {
			patches++
		} else if c.verb == "get" && strings.HasPrefix(c.name, "m-") {
			reads++
		}
		return false
	}
	_, got := l.beside(1)
	expect(t, []any{got, reads < 310, patches}, []any{"ConfigMap/m-7 differs; data.color hidden", true, 1})

	synctest.Test(t, func(t *testing.T) {
		l := lab{newAPI(t), New()}
		l.record(1, common.StatusDeployed, body.String())
		l.reset()
		l.on = func(_ http.ResponseWriter, r *http.Request, c call) bool {
			if !strings.HasPrefix(c.name, "m-") {
				return false
			}
			<-r.Context().Done()
			return true
		}
		before := time.Now()
		answer, _ := l.beside(1)
		expect(t, []any{time.Since(before), answer["counts"].(map[string]any)[unknown], len(answer["objects"].([]any)), answer["moreObjects"]}, []any{comparesWithin, int64(300), maxLiveObjects, int64(100)})

		ctx, leave := context.WithTimeout(t.Context(), time.Second) // Who leaves takes it along.
		defer leave()
		before = time.Now()
		if _, err := l.CompareLive(ctx, l.api, shop, 1, ""); err == nil || time.Since(before) != time.Second {
			t.Error(err, time.Since(before))
		}
	})
}

// An empty value that comes or goes in a custom object is a change, and a repair that leaves it says so.
func TestAnEmptyValueIsAChange(t *testing.T) {
	const at = "/apis/db.test/v1/namespaces/shop/databases/one"
	for _, form := range []string{"{}", "[]", `""`, "0", "false", "null"} {
		for _, comes := range []bool{true, false} {
			t.Run(fmt.Sprint(form, " comes: ", comes), func(t *testing.T) {
				manifest := "apiVersion: db.test/v1\nkind: Database\nmetadata: {name: one}\nspec: {size: 1"
				if !comes {
					manifest += ", all: " + form
				}
				manifest += "}\n"
				l := lab{newAPI(t), New()}
				l.record(1, common.StatusDeployed, manifest)
				l.install(manifest)
				l.put(at, func(o map[string]any) {
					spec := o["spec"].(map[string]any)
					if delete(spec, "all"); comes {
						var value any
						if err := json.Unmarshal([]byte(form), &value); err != nil {
							t.Fatal(err)
						}
						spec["all"] = value
					}
				})
				l.reset()
				answer, got := l.beside(1)
				said := "<nil> > " + form
				if !comes {
					said = form + " > <nil>"
				}
				expect(t, []any{got, answer["counts"].(map[string]any)[asStored]}, []any{"Database/one differs; spec.all " + said, int64(0)})
				o := options()
				o.To = 1
				p, err := l.Plan(t.Context(), l.api, shop, o)
				if err != nil {
					t.Fatal(err)
				}
				if text := printed(p); !strings.Contains(text, "Leaves what others put into Database/one") {
					t.Error(text)
				}
			})
		}
	}
}

// The API server drops the status of a kind that has it apart, whatever a manifest states. Elsewhere it is a field like any other.
func TestTheStatusOfAManifestIsNoChangeWhereTheServerDropsIt(t *testing.T) {
	for _, status := range []string{"{}", "{phase: Ready}"} {
		for kind, keeps := range map[string]bool{"Database": false, "Plain": true} {
			manifest := "apiVersion: db.test/v1\nkind: " + kind + "\nmetadata: {name: one}\nspec: {size: 1}\nstatus: " + status + "\n"
			l := lab{newAPI(t), New()}
			l.record(1, common.StatusDeployed, manifest)
			l.install(manifest)
			l.put("/apis/db.test/v1/namespaces/shop/"+strings.ToLower(kind)+"s/one", func(o map[string]any) { delete(o, "status") })
			l.reset()
			_, got := l.beside(1)
			o := options()
			o.To = 1
			p, err := l.Plan(t.Context(), l.api, shop, o)
			if err != nil {
				t.Fatal(err)
			}
			text := printed(p["warnings"])
			expect(t, []any{kind, status, got != "", strings.Contains(text, "changed since"), strings.Contains(text, "Leaves what others")}, []any{kind, status, keeps, keeps, keeps})
		}
	}
}

// Whether a repair changes something is what the dry run of the rollback says, with the version of Helm that would run it.
func TestOnlyTheDryRunSaysWhatARepairDoes(t *testing.T) {
	const at = "/apis/networking.k8s.io/v1/namespaces/shop/networkpolicies/inside"
	policy := "apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: {name: inside}\nspec: {podSelector: {}, ingress: [{from: [{podSelector: {}}]}]}\n"
	opened := func(o map[string]any) {
		from := o["spec"].(map[string]any)["ingress"].([]any)[0].(map[string]any)["from"].([]any)
		from[0].(map[string]any)["namespaceSelector"] = map[string]any{}
	}
	for name, c := range map[string]struct {
		change func(lab)
		repair string
	}{
		"nothing differs":                    {func(lab) {}, repairNothing},
		"a list that is replaced as a whole": {func(l lab) { l.put(at, opened) }, repairChanges},
		"a key that Helm does not see":       {func(l lab) { l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["more"] = "x" }) }, repairNothing},
		"an object that is gone":             {func(l lab) { l.api.mu.Lock(); defer l.api.mu.Unlock(); delete(l.objects, at) }, ""},
		"no right to try":                    {func(l lab) { l.put(at, opened); l.deny = func(verb, _, _ string) bool { return verb == "patch" } }, ""},
		"a newer revision that failed is on top": {func(l lab) {
			l.record(2, common.StatusFailed, policy+"---\n"+configMap("a", "blue")+configMap("b", "x"))
		}, ""},
		"and it had more in an object than before": {func(l lab) {
			l.record(2, common.StatusFailed, policy+"---\n"+strings.Replace(configMap("a", "blue"), "color: blue", "color: blue, more: x", 1))
			l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["more"] = "x" })
		}, repairChanges},
	} {
		t.Run(name, func(t *testing.T) {
			l := lab{newAPI(t), New()}
			manifest := policy + "---\n" + configMap("a", "blue")
			l.record(1, common.StatusDeployed, manifest)
			l.install(manifest)
			c.change(l)
			l.reset()
			answer, got := l.beside(1)
			if answer["repair"] != c.repair {
				t.Error(got, answer["repair"], c.repair)
			}
		})
	}
}

// Helm writes the number of the manifest over the one of an autoscaler, which sets its own again. That is said only of one that is at
// work, before the change and after it. Everywhere else the number is a change like any other.
func TestAnAutoscalerSetsItsNumberAgain(t *testing.T) {
	const (
		scaler = `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: web}
spec: {minReplicas: 3, maxReplicas: 9, scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}}
---
`
		scalerAt = "/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers/web"
	)
	two, none := deployment("nginx:1", "web", 2), deployment("nginx:1", "web", 0)
	bare := strings.Replace(two, "replicas: 2", "minReadySeconds: 0", 1)
	renamed, other := strings.Replace(scaler, "metadata: {name: web}", "metadata: {name: new}", 1), strings.Replace(scaler, "Deployment, name: web", "Deployment, name: api", 1)
	lower := strings.Replace(scaler, "maxReplicas: 9", "maxReplicas: 3", 1)
	paused := strings.Replace(scaler, "spec: {", "spec: {behavior: {scaleUp: {selectPolicy: Disabled}}, ", 1)
	for name, c := range map[string]struct {
		one, two string
		live     int
		change   func(lab)
		// back is what is said of a rollback to the revision before, and repair what a repair would do.
		back, repair string
	}{
		"at work":                            {one: scaler + two, two: scaler + two, live: 7, back: scalerSets, repair: repairScaled},
		"the manifest states none":           {one: scaler + bare, two: scaler + bare, live: 7, repair: repairNothing},
		"somebody set 0":                     {one: scaler + two, two: scaler + two, live: 0, repair: repairChanges},
		"the manifest states 0":              {one: scaler + none, two: scaler + none, live: 7, repair: repairChanges},
		"the change deletes it":              {one: two, two: scaler + two, live: 7, back: scalerDeleted, repair: repairScaled},
		"the change gives it another name":   {one: renamed + two, two: scaler + two, live: 7, repair: repairScaled},
		"the change gives it another target": {one: other + two, two: scaler + two, live: 7, repair: repairScaled},
		"the change pauses it":               {one: paused + two, two: scaler + two, live: 7, repair: repairScaled},
		"paused":                             {one: paused + two, two: paused + two, live: 7, repair: repairChanges},
		"the change limits it to fewer":      {one: lower + two, two: scaler + two, live: 7, repair: repairScaled},
		"not able to scale": {one: scaler + two, two: scaler + two, live: 7, repair: repairChanges, change: func(l lab) {
			l.put(scalerAt, func(o map[string]any) {
				o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "AbleToScale", "status": "False"}}}
			})
		}},
		"without metrics": {one: scaler + two, two: scaler + two, live: 7, repair: repairChanges, change: func(l lab) {
			l.put(scalerAt, func(o map[string]any) {
				o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "ScalingActive", "status": "False"}}}
			})
		}},
		"two of them": {one: scaler + two, two: scaler + two, live: 7, repair: repairChanges, change: func(l lab) {
			l.put(strings.TrimSuffix(scalerAt, "web")+"more", func(o map[string]any) {
				o["apiVersion"], o["kind"], metadataOf(o)["name"] = "autoscaling/v2", "HorizontalPodAutoscaler", "more"
				o["spec"] = map[string]any{"maxReplicas": 9, "scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "web"}}
			})
		}},
	} {
		t.Run(name, func(t *testing.T) {
			l := lab{newAPI(t), New()}
			l.record(1, common.StatusSuperseded, c.one)
			l.record(2, common.StatusDeployed, c.two)
			l.install(c.two)
			l.put("/apis/apps/v1/namespaces/shop/deployments/web", func(o map[string]any) { o["spec"].(map[string]any)["replicas"] = c.live })
			if c.change != nil {
				c.change(l)
			}
			l.reset()
			answer, _ := l.beside(2)
			o := options()
			o.To = 1
			p, err := l.Plan(t.Context(), l.api, shop, o)
			if err != nil {
				t.Fatal(err)
			}
			var back any = ""
			for _, it := range p["objects"].([]any) {
				if object := it.(map[string]any); object["scaled"] != nil {
					back = object["name"].(string) + " " + object["scaled"].(string)
				}
			}
			want := ""
			if c.back != "" {
				want = "web " + c.back
			}
			expect(t, []any{answer["repair"], back}, []any{c.repair, want})
		})
	}
}

// A controller that writes its status between the read and the question makes the version old. That is no reason not to know.
func TestAnObjectThatIsWrittenWhileItIsComparedIsKnown(t *testing.T) {
	path := "/apis/apps/v1/namespaces/shop/deployments/web"
	for writes, want := range map[int]string{1: "", maxReads - 1: "", 100: "Deployment/web unsure"} {
		l := lab{newAPI(t), New()}
		manifest := deployment("nginx:1", "web", 1)
		l.record(1, common.StatusDeployed, manifest)
		l.install(manifest)
		l.put(path, func(o map[string]any) { o["spec"].(map[string]any)["progressDeadlineSeconds"] = 600 })
		l.reset()
		asked := 0
		l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
			if c.verb == "update" && c.resource == "deployments" {
				if asked++; asked <= writes {
					l.put(path, func(o map[string]any) { o["status"] = map[string]any{"observedGeneration": asked} })
				}
			}
			return false
		}
		answer, got := l.beside(1)
		expect(t, []any{writes, got, asked}, []any{writes, want, min(writes+1, maxReads)})
		if want != "" {
			expect(t, answer["objects"].([]any)[0].(map[string]any)["reason"], "It changed at the same time.")
		}
	}
}

func listIn(value any) []any {
	out, _ := value.([]any)
	return out
}
