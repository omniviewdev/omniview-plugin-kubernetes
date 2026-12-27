package operate

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

var shop = Key{Namespace: "shop", Name: "web"}

const (
	objectsAt = "/api/v1/namespaces/shop/configmaps/"
	secretsAt = "/api/v1/namespaces/shop/secrets/"
	jobsAt    = "/apis/batch/v1/namespaces/shop/jobs/"
	deployAt  = "/apis/apps/v1/namespaces/shop/deployments/"
)

func configMap(name, value string) string {
	return fmt.Sprintf("---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s\ndata:\n  color: %s\n", name, value)
}

func deployment(image, selector string, replicas int) string {
	return fmt.Sprintf(`---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: %d
  selector: {matchLabels: {app: %s}}
  template:
    metadata: {labels: {app: %s}}
    spec:
      containers:
      - name: web
        image: %s
        resources: {limits: {cpu: 1000m}}
        env:
        - {name: TOKEN, value: canary-%s}
`, replicas, selector, selector, image, image)
}

func job(name string, events ...release.HookEvent) *release.Hook {
	return &release.Hook{Name: name, Kind: "Job", Path: "templates/" + name, Events: events, Manifest: "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: " + name + "\nspec: {template: {spec: {containers: [{name: x, image: x, args: [canary-hook]}]}}}\n"}
}

// lab is a cluster with a release of two revisions: a is changed, old is only in the first one, new only in the second one.
type lab struct {
	*api
	*Operations
}

// onlyAsks fails for every request of a plan that a real API server would keep. Every plan of these tests goes through it.
// While a run is at work, its requests cannot be told from those of the plan.
func (l lab) onlyAsks() func() {
	l.t.Helper()
	busy := func() bool {
		return slices.ContainsFunc(l.Runs(), func(r *Run) bool { return !r.ended() })
	}
	if busy() {
		return func() {}
	}
	l.api.mu.Lock()
	from := len(l.tape)
	l.api.mu.Unlock()
	return func() {
		l.t.Helper()
		if busy() {
			return
		}
		l.api.mu.Lock()
		defer l.api.mu.Unlock()
		for _, it := range l.tape[from:] {
			if it.writes {
				l.t.Errorf("a plan writes: %s", it.what)
			}
		}
	}
}

func (l lab) Plan(ctx context.Context, from host.Connection, key Key, o Options) (map[string]any, error) {
	defer l.onlyAsks()()
	return l.Operations.Plan(ctx, from, key, o)
}

func (l lab) PlanUpgrade(ctx context.Context, from host.Connection, key Key, o Options, asked Upgrade) (map[string]any, error) {
	defer l.onlyAsks()()
	return l.Operations.PlanUpgrade(ctx, from, key, o, asked)
}

func (l lab) PlanInstall(ctx context.Context, from host.Connection, key Key, o Options, asked Upgrade) (map[string]any, error) {
	defer l.onlyAsks()()
	return l.Operations.PlanInstall(ctx, from, key, o, asked)
}

func (l lab) PlanUninstall(ctx context.Context, from host.Connection, key Key, o Options) (map[string]any, error) {
	defer l.onlyAsks()()
	return l.Operations.PlanUninstall(ctx, from, key, o)
}

func (l lab) PlanRecovery(ctx context.Context, from host.Connection, key Key, storage string) (map[string]any, error) {
	defer l.onlyAsks()()
	return l.Operations.PlanRecovery(ctx, from, key, storage)
}

func (l lab) record(revision int, status common.Status, manifest string, change ...func(*release.Release)) {
	l.t.Helper()
	l.recordIn(inSecrets, revision, status, manifest, change...)
}

func (l lab) recordIn(store string, revision int, status common.Status, manifest string, change ...func(*release.Release)) {
	r := &release.Release{
		Name: shop.Name, Namespace: shop.Namespace, Version: revision, Manifest: manifest, Config: map[string]any{"password": "canary-value"},
		Info:  &release.Info{Status: status, FirstDeployed: time.Unix(1, 0), LastDeployed: time.Unix(int64(revision), 0), Description: "Upgrade complete"},
		Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "web", Version: fmt.Sprintf("1.0.%d", revision)}},
	}
	for _, f := range change {
		f(r)
	}
	if err := l.ledger(store).driver(&revisions{seen: map[string]string{}}).Create(keyOf(shop.Name, revision), r); err != nil {
		l.t.Fatal(err)
	}
}

// install puts the objects of a manifest into the cluster, as Helm would.
func (l lab) install(manifest string) {
	client := helmClient(newGetter(l.changing().Config(), l.changing().Transport(), shop.Namespace))
	infos, err := build(client, manifest, false)
	if err != nil {
		l.t.Fatal(err)
	}
	for _, info := range infos {
		marked(info, shop.Name, shop.Namespace)
	}
	if _, err := client.Update(nil, infos, updateOptions(false, true)...); err != nil {
		l.t.Fatal(err)
	}
}

var (
	first  = configMap("a", "red") + configMap("b", "same") + configMap("old", "back")
	second = configMap("a", "blue") + configMap("b", "same") + configMap("new", "extra")
)

func newLab(t *testing.T, change ...func(*release.Release)) lab {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusSuperseded, first, change...)
	l.record(2, common.StatusDeployed, second)
	l.install(second)
	l.reset()
	return l
}

func (l lab) reset() { l.api.mu.Lock(); defer l.api.mu.Unlock(); l.writes, l.asked = nil, nil }

func options() Options {
	return Options{To: 1, Wait: WaitHooks, OnFailure: Leave, Timeout: 5 * time.Second}
}

func (l lab) planned(o Options) map[string]any {
	l.t.Helper()
	plan := func(o Options) (map[string]any, error) { return l.Plan(l.t.Context(), l.api, shop, o) }
	answer, err := plan(saysYes(o, plan))
	if err != nil {
		l.t.Fatal(err)
	}
	if _, err := sdk.ValueFromNative(answer); err != nil {
		l.t.Fatal(err)
	}
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Fatalf("the plan tells a value: %s", text)
	}
	return answer
}

func printed(v any) string { body, _ := json.Marshal(v); return string(body) }

func input(t *testing.T, plan map[string]any) map[string]any {
	t.Helper()
	execute, ok := plan["execute"].(map[string]any)
	if !ok {
		t.Fatalf("the plan is not ready: %s", printed(plan["checks"]))
	}
	return execute["input"].(map[string]any)
}

// run does a plan and answers the run as a page has it.
func (l lab) run(o Options) (map[string]any, error) {
	l.t.Helper()
	_, err := l.Rollback(l.t.Context(), l.api, shop, input(l.t, l.planned(o)))
	return l.seen(), err
}

func (l lab) seen() map[string]any {
	object := l.Run(shop).Object()
	if text := printed(object); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Errorf("the run tells a value: %s", text)
	}
	if _, err := sdk.ValueFromNative(object); err != nil {
		l.t.Error(err)
	}
	return object
}

func stateOf(plan map[string]any, id string) string {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c["state"].(string)
		}
	}
	return "none"
}

func results(run map[string]any) string {
	var out []string
	for _, s := range run["steps"].([]any) {
		s := s.(map[string]any)
		if s["kind"] == "object" || s["kind"] == "hook" {
			out = append(out, s["name"].(string)+" "+s["result"].(string))
		}
	}
	return strings.Join(out, ", ")
}

// status answers what the record of a revision says, in its label.
func (l lab) status(revision int) string {
	object := l.get(secretsAt + keyOf(shop.Name, revision))
	if object == nil {
		return "none"
	}
	labels, _ := metadataOf(object)["labels"].(map[string]any)
	status, _ := labels["status"].(string)
	return status
}

func (l lab) color(name string) string {
	object := l.get(objectsAt + name)
	if object == nil {
		return "none"
	}
	data, _ := object["data"].(map[string]any)
	color, _ := data["color"].(string)
	return color
}

func outcomeOf(run map[string]any) map[string]any { o, _ := run["outcome"].(map[string]any); return o }

func expect(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}

func TestAPlanSaysWhatTheRunDoes(t *testing.T) {
	l := newLab(t)
	l.put(objectsAt+"b", func(o map[string]any) { o["data"].(map[string]any)["color"] = "by hand" })
	plan := l.planned(options())
	expect(t, l.wrote(), []string(nil))
	expect(t, plan["ready"], true)
	expect(t, plan["counts"], map[string]any{create: int64(1), change: int64(2), same: int64(0), remove: int64(1), keep: int64(0), notOurs: int64(0), gone: int64(0), unknown: int64(0)})
	expect(t, plan["digest"], l.planned(options())["digest"])
	run, err := l.run(options())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, run["state"], succeeded)
	expect(t, results(run), "ConfigMap/a changed, ConfigMap/b changed, ConfigMap/old created, ConfigMap/new deleted")
	for _, s := range run["steps"].([]any) {
		expect(t, s.(map[string]any)["state"], passed)
	}
	expect(t, []string{l.color("a"), l.color("b"), l.color("old"), l.color("new")}, []string{"red", "same", "back", "none"})
	expect(t, []string{l.status(1), l.status(2), l.status(3)}, []string{"superseded", "superseded", "deployed"})
	expect(t, run["record"], map[string]any{"revision": int64(3), "status": "deployed", "settled": true, "previous": map[string]any{"revision": int64(2), "status": "superseded"}})
}

func TestThreeStatesOfAField(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusSuperseded, deployment("nginx:1", "web", 2))
	l.record(2, common.StatusDeployed, deployment("nginx:2", "web", 3))
	l.install(deployment("nginx:2", "web", 3))
	l.put(deployAt+"web", func(o map[string]any) {
		o["spec"].(map[string]any)["replicas"] = 5
	})
	object := l.planned(options())["objects"].([]any)[0].(map[string]any)
	expect(t, object["drift"], true)
	expect(t, object["fields"], []any{
		map[string]any{"path": "spec.replicas", "change": "changes", "hidden": false, "stored": "3", "live": "5", "after": "2"},
		map[string]any{"path": "spec.template.spec.containers[web].env[TOKEN].value", "change": "changes", "hidden": true},
		map[string]any{"path": "spec.template.spec.containers[web].image", "change": "changes", "hidden": false, "stored": "nginx:2", "live": "nginx:2", "after": "nginx:1"},
	})
}

func TestAPlanIsBlocked(t *testing.T) {
	for name, c := range map[string]struct {
		check string
		state string
		given func(lab)
		to    int
	}{
		"a pending operation":    {"pending", fail, func(l lab) { l.record(3, common.StatusPendingUpgrade, second) }, 1},
		"an uninstall that runs": {"pending", fail, func(l lab) { l.record(3, common.StatusUninstalling, second) }, 1},
		"a target that failed":   {"target", fail, func(l lab) { l.record(3, common.StatusFailed, first); l.record(4, common.StatusFailed, second) }, 3},
		"a version that is gone": {"served", fail, func(l lab) {
			l.record(3, common.StatusFailed, "apiVersion: policy/v1beta1\nkind: PodSecurityPolicy\nmetadata: {name: x}\n")
		}, 1},
		"an object nobody may read": {"read", fail, func(l lab) {
			l.deny = func(verb, resource, name string) bool {
				return verb == "get" && resource == "configmaps" && name == "a"
			}
		}, 1},
		"a permission that is gone": {"access", fail, func(l lab) {
			l.deny = func(verb, resource, _ string) bool { return verb == "delete" && resource == "configmaps" }
		}, 1},
		"storage nobody may write": {"storage", fail, func(l lab) {
			l.deny = func(verb, resource, _ string) bool { return verb == "create" && resource == "secrets" }
		}, 1},
		"an object of another one": {"ownership", fail, func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				metadataOf(o)["annotations"] = map[string]any{releaseName: "other", releaseNamespace: "shop"}
			})
		}, 1},
		"an object of nobody": {"ownership", fail, func(l lab) {
			l.put(objectsAt+"old", func(o map[string]any) {
				o["apiVersion"], o["kind"] = "v1", "ConfigMap"
				metadataOf(o)["name"], metadataOf(o)["namespace"] = "old", "shop"
			})
		}, 1},
		"an admission that refuses": {"dryRun", fail, func(l lab) {
			l.on = refuse("patch configmaps a", 403, problem(403, "Forbidden", `admission webhook "policy.example.com" denied the request: PRIVATE`))
		}, 1},
		"a creation that is refused": {"dryRun", fail, func(l lab) {
			l.on = refuse("create configmaps old", 403, problem(403, "Forbidden", "exceeded quota: PRIVATE"))
		}, 1},
		"a webhook without dry runs": {"dryRun", unknown, func(l lab) {
			l.on = refuse("patch configmaps a", 400, problem(400, "BadRequest", `admission webhook "x.example.com" does not support dry run`))
		}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			c.given(l)
			l.reset()
			o := options()
			o.To = c.to
			plan := l.planned(o)
			expect(t, stateOf(plan, c.check), c.state)
			expect(t, plan["ready"], false)
			expect(t, plan["execute"] != nil, false)
			expect(t, l.wrote(), []string(nil))
		})
	}
	t.Run("a field that cannot change", func(t *testing.T) {
		l := lab{newAPI(t), New()}
		l.record(1, common.StatusSuperseded, deployment("nginx:1", "former", 1))
		l.record(2, common.StatusDeployed, deployment("nginx:1", "web", 1))
		l.install(deployment("nginx:1", "web", 1))
		plan := l.planned(options())
		expect(t, stateOf(plan, "immutable"), fail)
		expect(t, plan["objects"].([]any)[0].(map[string]any)["reason"], "It cannot be changed in place: spec.selector.")
	})
}

func refuse(what string, code int, body any) func(http.ResponseWriter, *http.Request, call) bool {
	return func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if c.String() != what {
			return false
		}
		answer(w, code, body)
		return true
	}
}

func TestTheFenceRefusesBeforeTheFirstChange(t *testing.T) {
	for name, meanwhile := range map[string]func(lab){
		"another revision":       func(l lab) { l.record(3, common.StatusDeployed, second) },
		"the record of the head": func(l lab) { l.put(secretsAt+keyOf("web", 2), func(o map[string]any) { metadataOf(o)["note"] = "x" }) },
		"the target":             func(l lab) { l.put(secretsAt+keyOf("web", 1), func(o map[string]any) { metadataOf(o)["note"] = "x" }) },
		"an object": func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["color"] = "green" })
		},
		"an object that is made": func(l lab) { l.install(configMap("old", "other")) },
		"another owner": func(l lab) {
			l.put(objectsAt+"new", func(o map[string]any) { metadataOf(o)["annotations"].(map[string]any)[releaseName] = "other" })
		},
		"access that is taken": func(l lab) {
			l.deny = func(verb, resource, name string) bool { return resource == "configmaps" && name == "b" }
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			meanwhile(l)
			l.reset()
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, sdk.ErrorCode(err), "CONFLICT")
			expect(t, l.wrote(), []string(nil))
			run := l.seen()
			expect(t, run["state"], refused)
			expect(t, outcomeOf(run)["code"], "planDiffers")
			if _, err := l.Rollback(t.Context(), l.api, shop, given); sdk.ErrorCode(err) != "CONFLICT" {
				t.Errorf("a plan was used twice: %v", err)
			}
		})
	}
	t.Run("what no manifest states makes no plan old", func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.put(objectsAt+"a", func(o map[string]any) {
			metadataOf(o)["annotations"].(map[string]any)["controller"] = "was here"
			o["status"] = "x"
		})
		if _, err := l.Rollback(t.Context(), l.api, shop, given); err != nil {
			t.Error(err)
		}
	})
	t.Run("another input", func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		given["to"] = int64(2)
		_, err := l.Rollback(t.Context(), l.api, shop, map[string]any{"plan": given["plan"], "to": int64(2)})
		expect(t, sdk.ErrorCode(err), "INVALID_INPUT")
		expect(t, l.wrote(), []string(nil))
	})
}

func TestAnotherClientStoresTheRevisionFirst(t *testing.T) {
	l := newLab(t)
	var once atomic.Bool
	given := input(t, l.planned(options()))
	l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
		if c.verb == "create" && c.resource == "secrets" && !c.dry {
			if once.CompareAndSwap(false, true) {
				l.record(3, common.StatusPendingUpgrade, second)
			}
		}
		return false
	}
	l.reset()
	_, err := l.Rollback(t.Context(), l.api, shop, given)
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	run := l.seen()
	expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(3), l.color("a")}, []any{refused, "recordTaken", "pending-upgrade", "blue"})
}

func TestApplyingFails(t *testing.T) {
	for name, c := range map[string]struct {
		on        string
		result    string
		former    string
		onFailure string
	}{
		"at the first object":                {"patch configmaps a", "ConfigMap/a failed, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", "deployed", Leave},
		"at an object that is made":          {"create configmaps old", "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old failed, ConfigMap/new notApplied", "superseded", Leave},
		"at a deletion":                      {"delete configmaps new", "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old created, ConfigMap/new failed", "superseded", Leave},
		"and what was created is taken away": {"delete configmaps new", "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old removed, ConfigMap/new failed", "superseded", RemoveCreated},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			o := options()
			o.OnFailure = c.onFailure
			given := input(t, l.planned(o))
			l.on = refuse(c.on, 403, problem(403, "Forbidden", `is forbidden: User "x" cannot `+strings.Fields(c.on)[0]+` resource "configmaps": PRIVATE`))
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, sdk.ErrorCode(err), "PARTIAL_RESULT")
			run := l.seen()
			expect(t, results(run), c.result)
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(3), l.status(2)}, []any{failed, "denied", "failed", c.former})
			expect(t, run["record"].(map[string]any)["settled"], true)
		})
	}
}

func TestAnAnswerIsLost(t *testing.T) {
	patiently(t, 200*time.Millisecond)
	for name, c := range map[string]struct {
		lost, result string
		reached      bool
	}{
		"of a patch that was done":     {"patch configmaps a", "ConfigMap/a changed, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", true},
		"of a patch that never came":   {"patch configmaps a", "ConfigMap/a unknown, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", false},
		"of a deletion that was done":  {"delete configmaps new", "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old created, ConfigMap/new deleted", true},
		"of a deletion never received": {"delete configmaps new", "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old created, ConfigMap/new unknown", false},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				given := input(t, l.planned(options()))
				if c.reached {
					l.lose = func(it call) bool { return it.String() == c.lost }
				} else {
					l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
						if it.String() == c.lost {
							panic(http.ErrAbortHandler)
						}
						return false
					}
				}
				if _, err := l.Rollback(t.Context(), l.api, shop, given); err == nil {
					t.Error("a lost answer passed")
				}
				run := l.seen()
				expect(t, results(run), c.result)
				expect(t, []any{run["state"], l.status(3)}, []any{failed, "failed"})
			})
		})
	}
}

func hooked(events ...release.HookEvent) func(*release.Release) {
	return func(r *release.Release) { r.Hooks = []*release.Hook{job("hook", events...)} }
}

// ends has the job of a hook end some way as soon as it was created.
func (l lab) ends(condition string) {
	l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
		if c.resource == "jobs" && c.verb == "watch" {
			go func() {
				if l.get(jobsAt+"hook") != nil {
					l.put(jobsAt+"hook", func(o map[string]any) {
						o["status"] = map[string]any{"conditions": []any{map[string]any{"type": condition, "status": "True", "message": "PRIVATE"}}}
					})
				}
			}()
		}
		return false
	}
}

func TestHooks(t *testing.T) {
	t.Run("pass", func(t *testing.T) {
		l := newLab(t, hooked(release.HookPreRollback, release.HookPostRollback))
		l.ends("Complete")
		run, err := l.run(options())
		if err != nil {
			t.Fatal(err, printed(run))
		}
		expect(t, results(run), "Job/hook succeeded, ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/old created, ConfigMap/new deleted, Job/hook succeeded")
		expect(t, l.status(3), "deployed")
	})
	for name, c := range map[string]struct {
		event                 release.HookEvent
		condition, code, said string
		objects               string
		still                 int
	}{
		"before fails": {release.HookPreRollback, "Failed", "hookFailed", "Job/hook failed", "blue", 0},
		"before hangs": {release.HookPreRollback, "Suspended", "hookTimedOut", "Job/hook timedOut", "blue", 1},
		"after fails":  {release.HookPostRollback, "Failed", "hookFailed", "Job/hook failed", "red", 0},
		"after hangs":  {release.HookPostRollback, "Suspended", "hookTimedOut", "Job/hook timedOut", "red", 1},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t, hooked(c.event))
				l.ends(c.condition)
				o := options()
				o.Timeout = 1500 * time.Millisecond
				run, err := l.run(o)
				expect(t, sdk.ErrorCode(err), "PARTIAL_RESULT")
				if !strings.Contains(results(run), c.said) {
					t.Error(results(run))
				}
				expect(t, []any{outcomeOf(run)["code"], l.color("a"), l.status(3), l.status(2)}, []any{c.code, c.objects, "failed", "deployed"})
				expect(t, len(outcomeOf(run)["stillRunning"].([]any)), c.still)
			})
		})
	}
}

// at has f called, once, when a request comes, before it is served.
func (l lab) at(what string, f func()) {
	var once sync.Once
	l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
		if c.String() == what && !c.dry {
			once.Do(f)
		}
		return false
	}
}

func (l lab) halt() {
	l.Run(shop).stop(errByPerson)
}

func TestAStop(t *testing.T) {
	for name, c := range map[string]struct {
		at     string
		hook   release.HookEvent
		result string
		third  string
		second string
		color  string
	}{
		"while the plan is checked":  {"get configmaps new", "", "ConfigMap/a notApplied, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", "none", "deployed", "blue"},
		"while an object is applied": {"patch configmaps a", "", "ConfigMap/a changed, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", "failed", "superseded", "red"},
		"while the record is made":   {"create secrets " + keyOf("web", 3), "", "ConfigMap/a notApplied, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", "failed", "deployed", "blue"},
		"while a hook is started":    {"create jobs hook", release.HookPreRollback, "Job/hook stopped, ConfigMap/a notApplied, ConfigMap/b notApplied, ConfigMap/old notApplied, ConfigMap/new notApplied", "failed", "deployed", "blue"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var l lab
				if c.hook != "" {
					l = newLab(t, hooked(c.hook))
				} else {
					l = newLab(t)
				}
				given := input(t, l.planned(options()))
				l.reset()
				var after []string
				l.at(c.at, func() { l.halt(); after = l.wrote() })
				_, err := l.Rollback(t.Context(), l.api, shop, given)
				expect(t, sdk.ErrorCode(err), "CANCELLED")
				run := l.seen()
				expect(t, results(run), c.result)
				expect(t, []any{run["state"], outcomeOf(run)["code"]}, []any{stopped, "stoppedByPerson"})
				expect(t, []string{l.status(3), l.status(2), l.color("a")}, []string{c.third, c.second, c.color})
				late := slices.DeleteFunc(l.wrote()[len(after):], func(w string) bool { return strings.Contains(w, " secrets ") })
				// The request that was on its way is the only one.
				if len(late) > 1 || len(late) == 1 && late[0] != c.at {
					t.Errorf("after the stop: %v", late)
				}
				time.Sleep(200 * time.Millisecond)
				expect(t, len(slices.DeleteFunc(l.wrote()[len(after):], func(w string) bool { return strings.Contains(w, " secrets ") })), len(late))
			})
		})
	}
	t.Run("while a hook runs", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback))
			given := input(t, l.planned(options()))
			l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
				if c.String() == "watch jobs" && l.get(jobsAt+"hook") != nil {
					l.halt()
				}
				return false
			}
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{run["state"], strings.HasPrefix(results(run), "Job/hook stopped, ConfigMap/a notApplied"), outcomeOf(run)["stillRunning"], l.status(3), l.status(2)}, []any{stopped, true, []any{"batch/Job//hook"}, "failed", "deployed"})
		})
	})
	t.Run("when the connection is closed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.at("patch configmaps a", func() { l.close(); time.Sleep(50 * time.Millisecond) })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(3)}, []any{stopped, "connectionClosed", "failed"})
		})
	})
	t.Run("a caller that goes away does not stop it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			ctx, leave := context.WithCancel(t.Context())
			l.at("create secrets "+keyOf("web", 3), func() { leave(); time.Sleep(50 * time.Millisecond) })
			_, _ = l.Rollback(ctx, l.api, shop, given)
			<-l.Run(shop).done
			expect(t, []any{l.seen()["state"], l.status(3)}, []any{succeeded, "deployed"})
		})
	})
}

func TestARecordThatCannotBeWritten(t *testing.T) {
	was := settleFor
	defer func() { settleFor = was }()
	settleFor = time.Second
	third := "update secrets " + keyOf("web", 3)
	t.Run("for a moment", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			var times atomic.Int32
			l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
				if c.String() == third && times.Add(1) <= 2 {
					answer(w, 503, problem(503, "ServiceUnavailable", "PRIVATE"))
					return true
				}
				return false
			}
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{err, l.status(3), l.seen()["state"]}, []any{nil, "deployed", succeeded})
		})
	})
	t.Run("at all", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.on = refuse(third, 503, problem(503, "ServiceUnavailable", "PRIVATE"))
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, sdk.ErrorCode(err), "UNAVAILABLE") // Nobody knows the result.
			run := l.seen()
			expect(t, []any{l.status(3), run["record"].(map[string]any)["settled"], run["recovery"]}, []any{"pending-rollback", false, map[string]any{"possible": true}})
		})
	})
	t.Run("because another client changed it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback))
			given := input(t, l.planned(options()))
			at := secretsAt + keyOf("web", 3)
			l.ends("Complete")
			ends := l.on
			var once atomic.Bool
			l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
				if c.String() == "watch jobs" && once.CompareAndSwap(false, true) {
					l.put(at, func(o map[string]any) { metadataOf(o)["labels"].(map[string]any)["status"] = "failed" })
				}
				return ends(w, r, c)
			}
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			version := metadataOf(l.get(at))["resourceVersion"]
			time.Sleep(100 * time.Millisecond)
			expect(t, metadataOf(l.get(at))["resourceVersion"], version)
			expect(t, outcomeOf(l.seen())["code"], "takenOver")
		})
	})
}

func TestTwoWindowsAtOnce(t *testing.T) {
	l := newLab(t)
	one, two := input(t, l.planned(options())), input(t, l.planned(options()))
	reached, go_ := make(chan struct{}), make(chan struct{})
	l.at("patch configmaps a", func() { close(reached); <-go_ })
	done := make(chan error)
	go func() { _, err := l.Rollback(context.Background(), l.api, shop, one); done <- err }()
	<-reached
	_, err := l.Rollback(t.Context(), l.api, shop, two)
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	expect(t, stateOf(l.planned(options()), "pending"), fail)
	close(go_)
	if err := <-done; err != nil {
		t.Error(err)
	}
	expect(t, l.status(4), "none")
}

func TestARecoveryMarksOnlyWhatWasReviewed(t *testing.T) {
	l := newLab(t)
	l.record(3, common.StatusPendingRollback, first, hooked(release.HookPreRollback), func(r *release.Release) { r.Hooks[0].LastRun.Phase = release.HookPhaseRunning })
	plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
	if err != nil {
		t.Fatal(err)
	}
	expect(t, []any{plan["ready"], stateOf(plan, "record"), plan["hooks"]}, []any{true, pass, []any{map[string]any{"id": "batch/Job//hook", "event": "pre-rollback", "state": gone}}})
	l.put(secretsAt+keyOf("web", 3), func(o map[string]any) { metadataOf(o)["note"] = "the client lives" })
	_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	expect(t, l.status(3), "pending-rollback")
	plan, _ = l.PlanRecovery(t.Context(), l.api, shop, "")
	l.reset()
	if _, err := l.Recover(t.Context(), l.api, shop, input(t, plan)); err != nil {
		t.Fatal(err)
	}
	expect(t, l.wrote(), []string{"update secrets " + keyOf("web", 3)})
	expect(t, l.status(3), "failed")
	_, err = l.PlanRecovery(t.Context(), l.api, shop, "")
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	if _, err := l.run(options()); err != nil {
		t.Error(err)
	}
}

func TestAPlanExpires(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	l.plans[0].expires = l.clock.For(0)
	_, err := l.Rollback(t.Context(), l.api, shop, given)
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	expect(t, l.wrote(), []string(nil))
}

// Helm 3 patches as "helm" too. Helm 4 takes such fields over before it applies, so they are no conflict.
func TestOnlyAnotherManagerIsAConflict(t *testing.T) {
	cause := func(manager, field string) metav1.StatusCause {
		return metav1.StatusCause{Type: metav1.CauseTypeFieldManagerConflict, Message: `conflict with "` + manager + `" using apps/v1`, Field: field}
	}
	for want, causes := range map[string][]metav1.StatusCause{
		"Helm takes over its own fields first, which a dry run cannot show.": {cause("helm", ".spec.replicas")},
		"kubectl manages what would change: spec.paused.":                    {cause("helm", ".spec.replicas"), cause("kubectl", ".spec.paused")},
	} {
		got := explain(&apierrors.StatusError{ErrStatus: metav1.Status{Reason: metav1.StatusReasonConflict, Code: 409, Message: "Apply failed with 2 conflicts: conflicts" + strings.TrimPrefix(causes[0].Message, "conflict"), Details: &metav1.StatusDetails{Causes: causes}}}, "x")
		if got.text != want || got.untried != (len(causes) == 1) {
			t.Errorf("%+v, want %q", got, want)
		}
	}
}
