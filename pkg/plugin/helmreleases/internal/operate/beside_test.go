package operate

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

func accepting(o Options, ids ...string) Options {
	o.Accept = ids
	return o
}

func inStore(o Options, store string) Options {
	o.Storage = store
	return o
}

// checkIn is one check of a plan, or nil.
func checkIn(plan map[string]any, id string) map[string]any {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c
		}
	}
	return nil
}

// Two clients with other stores installed one name. The marks of the objects fit both releases.
func TestTheObjectsOfAReleaseInTheOtherStoreStay(t *testing.T) {
	for _, failed := range []string{inSecrets, inConfigMaps} {
		healthy := inConfigMaps
		if failed == inConfigMaps {
			healthy = inSecrets
		}
		t.Run(failed, func(t *testing.T) {
			l := lab{newAPI(t), New()}
			l.recordIn(failed, 1, common.StatusFailed, second+configMap("mine", "x"))
			l.recordIn(healthy, 1, common.StatusDeployed, second)
			l.install(second + configMap("mine", "x"))
			if _, err := l.PlanUninstall(t.Context(), l.api, shop, awayOptions()); sdk.ErrorCode(err) != "INVALID_INPUT" {
				t.Error("it did not ask for the store:", err)
			}
			plan := l.plansAway(inStore(awayOptions(), failed))
			expect(t, actions(plan), "ConfigMap/a notOurs, ConfigMap/b notOurs, ConfigMap/new notOurs, ConfigMap/mine delete")
			it := checkIn(plan, "otherStore")
			expect(t, []any{it["state"], it["blocks"], plan["ready"]}, []any{fail, false, true})
			run := l.goesAway(plan)
			expect(t, []any{run["state"], l.color("a"), l.color("b"), l.color("new"), l.color("mine")}, []any{succeeded, "blue", "same", "extra", "none"})
			// It is alone now, and an uninstall of it deletes its objects.
			plan = l.plansAway(awayOptions())
			expect(t, []any{stateOf(plan, "otherStore"), actions(plan)}, []any{pass, "ConfigMap/a delete, ConfigMap/b delete, ConfigMap/new delete"})
		})
	}
}

// The revision that is deployed there can name more than the newest one.
func TestEveryLivingRevisionOfTheOtherStoreCounts(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusFailed, second)
	l.recordIn(inConfigMaps, 1, common.StatusDeployed, configMap("a", "blue"))
	l.recordIn(inConfigMaps, 2, common.StatusFailed, configMap("b", "same"))
	l.install(second)
	expect(t, actions(l.plansAway(inStore(awayOptions(), inSecrets))), "ConfigMap/a notOurs, ConfigMap/b notOurs, ConfigMap/new delete")
	old := lab{newAPI(t), New()}
	old.record(1, common.StatusDeployed, second)
	old.recordIn(inConfigMaps, 1, common.StatusUninstalled, second)
	old.install(second)
	plan := old.plansAway(inStore(awayOptions(), inSecrets))
	expect(t, []any{stateOf(plan, "otherStore"), plan["ready"], plan["counts"].(map[string]any)[remove]}, []any{pass, true, int64(3)})
}

func TestAChangeBesideAReleaseInTheOtherStoreIsRefused(t *testing.T) {
	back := newLab(t)
	back.recordIn(inConfigMaps, 4, common.StatusDeployed, second)
	plan := back.planned(inStore(options(), inSecrets))
	expect(t, []any{stateOf(plan, "otherStore"), plan["ready"]}, []any{fail, false})
	up := newUpgradeLab(t, nil)
	up.recordIn(inConfigMaps, 4, common.StatusDeployed, second)
	plan = up.plans(inStore(upgradeOptions(), inSecrets), ofRepository(""))
	expect(t, []any{stateOf(plan, "otherStore"), plan["ready"]}, []any{fail, false})
}

func TestAnUnreadRecordOfTheOtherStoreNeedsAYes(t *testing.T) {
	l := newLab(t)
	l.recordIn(inConfigMaps, 1, common.StatusDeployed, configMap("a", "blue"))
	l.put("/api/v1/namespaces/shop/configmaps/sh.helm.release.v1.web.v1", func(o map[string]any) { o["data"] = map[string]any{"release": "PRIVATE"} })
	it := checkIn(l.plansAway(inStore(awayOptions(), inSecrets)), "otherStore")
	expect(t, []any{it["state"], it["blocks"], it["accept"]}, []any{unknown, true, "otherStore"})
	plan := l.plansAway(accepting(inStore(awayOptions(), inSecrets), "otherStore"))
	expect(t, plan["ready"], true)
}

// A rollback after a failure runs the hooks of the former revision, and the upgrade asks for them.
func TestTheObjectOfABackHookNeedsAYes(t *testing.T) {
	l := newUpgradeLab(t, nil)
	l.record(3, common.StatusDeployed, second, hooked(release.HookPreRollback))
	l.theirs()
	o := upgradeOptions()
	expect(t, stateOf(l.plans(o, ofRepository("")), "hookObjects"), pass)
	o.OnFailure = RollBack
	expect(t, stateOf(l.plans(o, ofRepository("")), "hookObjects"), fail)
}

// blindFor has one store refuse to be listed.
func (l lab) blindFor(resource string) {
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.verb == "list" && it.resource == resource {
			answer(w, 403, problem(403, "Forbidden", `configmaps is forbidden: User "x" cannot list resource "configmaps": PRIVATE`))
			return true
		}
		return false
	}
}

func TestAStoreThatNobodyMayReadNeedsAYes(t *testing.T) {
	for name, plans := range map[string]func(*testing.T, ...string) (lab, map[string]any){
		"rollback": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newLab(t)
			l.blindFor("configmaps")
			return l, l.planned(accepting(options(), yes...))
		},
		"upgrade": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newUpgradeLab(t, nil)
			l.blindFor("configmaps")
			return l.lab, l.plans(accepting(upgradeOptions(), yes...), ofRepository(""))
		},
		"install": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newInstallLab(t, nil)
			l.blindFor("configmaps")
			return l.lab, l.plans(accepting(installOptions(), yes...), "")
		},
		"uninstall": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newLab(t)
			l.blindFor("configmaps")
			return l, l.plansAway(accepting(awayOptions(), yes...))
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, plan := plans(t)
			it := checkIn(plan, "otherStore")
			expect(t, []any{it["state"], it["blocks"], it["accept"], plan["ready"]}, []any{unknown, true, "otherStore", false})
			l, plan := plans(t, "otherStore")
			it = checkIn(plan, "otherStore")
			expect(t, []any{it["state"], it["blocks"], plan["ready"]}, []any{unknown, false, true})
			given := input(t, plan)
			if said, _ := given["accepted"].(string); !strings.Contains(said, "ConfigMaps") {
				t.Error("the question does not name it:", said)
			}
			run := map[string]func(map[string]any) (map[string]any, error){
				"rollback":  func(in map[string]any) (map[string]any, error) { return l.Rollback(t.Context(), l.api, shop, in) },
				"upgrade":   func(in map[string]any) (map[string]any, error) { return l.Upgrade(t.Context(), l.api, shop, in) },
				"install":   func(in map[string]any) (map[string]any, error) { return l.Install(t.Context(), l.api, shop, in) },
				"uninstall": func(in map[string]any) (map[string]any, error) { return l.Uninstall(t.Context(), l.api, shop, in) },
			}[name]
			_, _ = run(given)
			<-l.Run(shop).done
			expect(t, l.seen()["state"], succeeded)
		})
	}
}

// The other store is looked at once more right before the run.
func TestAReleaseThatAppearsInTheOtherStore(t *testing.T) {
	away := newLab(t)
	plan := away.plansAway(awayOptions())
	away.recordIn(inConfigMaps, 1, common.StatusDeployed, second)
	away.reset()
	run := away.goesAway(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], away.wrote()}, []any{refused, "planDiffers", []string(nil)})
	back := newLab(t)
	given := input(t, back.planned(options()))
	back.recordIn(inConfigMaps, 1, common.StatusDeployed, second)
	back.reset()
	_, _ = back.Rollback(t.Context(), back.api, shop, given)
	expect(t, []any{back.seen()["state"], back.wrote()}, []any{refused, []string(nil)})
	up := newUpgradeLab(t, nil)
	plan = up.plans(upgradeOptions(), ofRepository(""))
	up.recordIn(inConfigMaps, 1, common.StatusDeployed, second)
	up.reset()
	expect(t, []any{up.does(plan)["state"], up.wrote()}, []any{refused, []string(nil)})
}

// The run is known, and it did not make this object, whatever its marks say.
func TestWhatAKnownRunDidNotMakeIsNotOurs(t *testing.T) {
	l := newInstallLab(t, nil)
	plan := l.plans(installOptions(), "")
	l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
		if it.String() == "create secrets sh.helm.release.v1.web.v1" && !it.dry {
			l.puts(objectsAt+"a", "web")
			l.put(objectsAt+"a", func(o map[string]any) { metadataOf(o)["labels"] = map[string]any{managedBy: "Helm"} })
		}
		return false
	}
	expect(t, outcomeOf(l.does(plan))["code"], "objectTaken")
	l.on = nil
	expect(t, actions(l.plansAway(awayOptions())), "ConfigMap/a notOurs, ConfigMap/b gone")
}

// theirs puts an object of somebody without any mark where a hook of the release has its name.
func (l lab) theirs(change ...func(map[string]any)) {
	l.put(jobsAt+"hook", func(o map[string]any) {
		o["apiVersion"], o["kind"] = "batch/v1", "Job"
		m := metadataOf(o)
		m["name"], m["namespace"], m["creationTimestamp"] = "hook", "shop", "2026-01-01T00:00:00Z"
		for _, f := range change {
			f(o)
		}
	})
}

func TestAnObjectWithTheNameOfAHookNeedsAYes(t *testing.T) {
	for name, plans := range map[string]func(*testing.T, ...string) (lab, map[string]any){
		"rollback": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newLab(t, hooked(release.HookPreRollback))
			l.theirs()
			return l, l.planned(accepting(options(), yes...))
		},
		"upgrade": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newUpgradeLab(t, map[string]string{"web/templates/h.yaml": strings.ReplaceAll(freshHook, "install", "upgrade")})
			l.theirs()
			return l.lab, l.plans(accepting(upgradeOptions(), yes...), ofRepository(""))
		},
		"uninstall": func(t *testing.T, yes ...string) (lab, map[string]any) {
			l := newAwayLab(t, hooked(release.HookPreDelete))
			l.theirs()
			return l, l.plansAway(accepting(awayOptions(), yes...))
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, plan := plans(t)
			it := checkIn(plan, "hookObjects")
			expect(t, []any{it["state"], it["blocks"], it["accept"], plan["ready"]}, []any{fail, true, "hookObjects", false})
			_, plan = plans(t, "hookObjects")
			expect(t, plan["ready"], true)
			if said, _ := input(t, plan)["accepted"].(string); !strings.Contains(said, "Job/hook") {
				t.Error("the question does not name it:", said)
			}
			if !slices.Contains(warned(plan), "hookObjects") {
				t.Error(warned(plan))
			}
		})
	}
	l := newInstallLab(t, map[string]string{"web/templates/h.yaml": freshHook})
	l.theirs()
	expect(t, l.plans(accepting(installOptions(), "hookObjects"), "")["ready"], false)
}

// The record says when the hook ran, and the object was made then and is what the hook makes.
func TestTheObjectOfAnEarlierRunIsTheHooksOwn(t *testing.T) {
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	ran := func(r *release.Release) {
		hooked(release.HookPreDelete)(r)
		r.Hooks[0].LastRun = release.HookExecution{Phase: release.HookPhaseSucceeded, StartedAt: at, CompletedAt: at.Add(5 * time.Second)}
	}
	made := func(o map[string]any) {
		o["spec"] = map[string]any{"template": map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"name": "x", "image": "x", "args": []any{"canary-hook"}}}}}}
	}
	for name, c := range map[string]struct {
		change func(map[string]any)
		want   string
	}{
		"its own":         {made, pass},
		"another content": {func(o map[string]any) { made(o); o["spec"] = map[string]any{"suspend": true} }, fail},
		"another time":    {func(o map[string]any) { made(o); metadataOf(o)["creationTimestamp"] = "2026-01-01T01:00:00Z" }, fail},
	} {
		t.Run(name, func(t *testing.T) {
			l := newAwayLab(t, ran)
			l.theirs(c.change)
			expect(t, stateOf(l.plansAway(awayOptions()), "hookObjects"), c.want)
		})
	}
	never := newAwayLab(t, hooked(release.HookPreDelete))
	never.theirs(made)
	expect(t, stateOf(never.plansAway(awayOptions()), "hookObjects"), fail)
}

// This process saw what its own hook made.
func TestAHookOfThisProcessIsKnown(t *testing.T) {
	l := newLab(t, hooked(release.HookPreRollback))
	l.ends("Complete")
	expect(t, stateOf(l.planned(options()), "hookObjects"), pass)
	_, _ = l.Rollback(t.Context(), l.api, shop, input(t, l.planned(options())))
	expect(t, l.seen()["state"], succeeded)
	l.on = nil
	o := options()
	o.To = 3
	expect(t, stateOf(l.planned(o), "hookObjects"), pass)
	l.put(jobsAt+"hook", func(o map[string]any) {
		metadataOf(o)["uid"], metadataOf(o)["creationTimestamp"] = "another", "2020-01-01T00:00:00Z"
	})
	expect(t, stateOf(l.planned(o), "hookObjects"), fail)
}

func TestAnUninstallOfWhatFluxHasNeedsAYes(t *testing.T) {
	for tool, mark := range map[string]func(map[string]any){
		"Flux": func(o map[string]any) {
			metadataOf(o)["labels"] = map[string]any{managedBy: "Helm", "kustomize.toolkit.fluxcd.io/name": "theirs"}
		},
		"Argo CD": func(o map[string]any) {
			metadataOf(o)["annotations"].(map[string]any)["argocd.argoproj.io/tracking-id"] = "theirs"
		},
	} {
		l := newAwayLab(t)
		l.put(objectsAt+"a", mark)
		plan := l.plansAway(awayOptions())
		it := checkIn(plan, "manager")
		expect(t, []any{it["state"], it["blocks"], it["accept"], plan["ready"]}, []any{fail, true, "manager", false})
		plan = l.plansAway(accepting(awayOptions(), "manager"))
		expect(t, plan["ready"], true)
		if said, _ := input(t, plan)["accepted"].(string); !strings.Contains(said, tool) || !strings.Contains(said, "ConfigMap/a") {
			t.Error("the question does not name it:", said)
		}
	}
}

func binding(to string, subjects ...any) func(map[string]any) {
	return func(o map[string]any) {
		o["kind"], o["apiVersion"] = "ClusterRoleBinding", rbac+"/v1"
		o["roleRef"], o["subjects"] = map[string]any{"apiGroup": rbac, "kind": "ClusterRole", "name": to}, subjects
	}
}

func accountOf(name string) map[string]any {
	return map[string]any{"kind": "ServiceAccount", "name": name, "namespace": "shop"}
}

func TestRightsThatWaitForAnAccount(t *testing.T) {
	const bindingsAt = "/apis/" + rbac + "/v1/clusterrolebindings/"
	made := "---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: waited}\n"
	for name, c := range map[string]struct {
		text    string
		subject any
		want    string
	}{
		"an account that is made": {made, accountOf("waited"), "ServiceAccount/waited true [admin][ServiceAccount/shop/waited]"},
		"all of the namespace":    {made, map[string]any{"kind": "Group", "name": "system:serviceaccounts:shop"}, "ServiceAccount/waited true [admin][ServiceAccount/shop/waited]"},
		"every account":           {made, map[string]any{"kind": "Group", "name": "system:serviceaccounts"}, "ServiceAccount/waited true [admin][ServiceAccount/shop/waited]"},
		"another account":         {made, accountOf("other"), ""},
		"the default account":     {podOf("containers: [{name: x, image: x}]"), accountOf("default"), "Pod/x true [admin][ServiceAccount/shop/default]"},
		"a modest default":        {podOf("containers: [{name: x, image: x}]"), accountOf("other"), ""},
		"an existing account":     {podOf("serviceAccountName: there, containers: [{name: x, image: x}]"), accountOf("there"), "Pod/x true [otherAccount admin][ServiceAccount/shop/there]"},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/x.yaml": c.text})
			l.put(bindingsAt+"waiting", binding("cluster-admin", c.subject))
			expect(t, told_(l.plans(installOptions(), "")), c.want)
		})
	}
	l := newInstallLab(t, map[string]string{"web/templates/x.yaml": made})
	l.blindFor("clusterrolebindings")
	expect(t, told_(l.plans(installOptions(), "")), "ServiceAccount/waited unknown account")
}

// The binding of the chart is told with its role, also when it is in the cluster already.
func TestTheWaysOfOneAccountAreToldOnce(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/x.yaml": "---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: waited}\n---\napiVersion: " + rbac + "/v1\nkind: ClusterRoleBinding\nmetadata: {name: own}\nroleRef: {apiGroup: " + rbac + ", kind: ClusterRole, name: cluster-admin}\nsubjects: [{kind: ServiceAccount, name: waited, namespace: shop}]\n"})
	l.put("/apis/"+rbac+"/v1/clusterrolebindings/own", func(o map[string]any) {
		binding("cluster-admin", accountOf("waited"))(o)
		metadataOf(o)["name"] = "own"
	})
	expect(t, told_(l.plans(installOptions(), "")), "ClusterRoleBinding/own true [admin][ServiceAccount/shop/waited]")
}

func TestTheOtherRightsThatWereSilent(t *testing.T) {
	role := func(group, resource, verb string) string {
		return roleOf("ClusterRole", "x", fmt.Sprintf("{apiGroups: ['%s'], resources: ['%s'], verbs: ['%s']}", group, resource, verb))
	}
	for name, c := range map[string]struct{ text, want string }{
		"writes ConfigMaps":     {role("", "configmaps", "update"), "ClusterRole/x true [configMaps][]"},
		"labels namespaces":     {role("", "namespaces", "patch"), "ClusterRole/x true [namespaces][]"},
		"writes bindings":       {role(rbac, "clusterrolebindings", "create"), "ClusterRole/x true [bindings][]"},
		"proxies":               {role("", "services/proxy", "get"), "ClusterRole/x true [proxy][]"},
		"forwards ports":        {role("", "pods/portforward", "create"), "ClusterRole/x true [proxy][]"},
		"network policies":      {role("networking.k8s.io", "networkpolicies", "delete"), "ClusterRole/x true [networkPolicies][]"},
		"the old group":         {role("extensions", "deployments", "create"), "ClusterRole/x true [workloads][]"},
		"a claim":               {podOf("containers: [{name: x, image: x}], volumes: [{name: v, persistentVolumeClaim: {claimName: theirs}}]"), "Pod/x false [otherClaim][]"},
		"a ConfigMap":           {podOf("containers: [{name: x, image: x, envFrom: [{configMapRef: {name: theirs}}]}]"), "Pod/x false [otherConfigMap][]"},
		"a ConfigMap as volume": {podOf("containers: [{name: x, image: x}], volumes: [{name: v, configMap: {name: theirs}}]"), "Pod/x false [otherConfigMap][]"},
		"the root certificate":  {podOf("containers: [{name: x, image: x}], volumes: [{name: v, projected: {sources: [{configMap: {name: kube-root-ca.crt}}]}}]"), ""},
		"a pull secret":         {podOf("imagePullSecrets: [{name: theirs}], containers: [{name: x, image: x}]"), "Pod/x false [otherSecret][]"},
		"a port of the node":    {podOf("containers: [{name: x, image: x, ports: [{containerPort: 1, hostPort: 1}]}]"), "Pod/x false [hostPorts][]"},
		"unconfined":            {podOf("securityContext: {seccompProfile: {type: Unconfined}}, containers: [{name: x, image: x}]"), "Pod/x false [unconfined][]"},
		"unmasked":              {podOf("containers: [{name: x, image: x, securityContext: {procMount: Unmasked}}]"), "Pod/x false [unconfined][]"},
		"a kernel setting":      {podOf("securityContext: {sysctls: [{name: kernel.msgmax, value: '1'}]}, containers: [{name: x, image: x}]"), "Pod/x false [unconfined][]"},
		"a chosen node":         {podOf("nodeName: master, containers: [{name: x, image: x}]"), "Pod/x false [chosenNode][]"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newInstallLab(t, map[string]string{"web/templates/x.yaml": c.text})
			expect(t, told_(l.plans(installOptions(), "")), c.want)
		})
	}
}
