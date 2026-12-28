package helmreleases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// page keeps the last record and the last coverage that a page got.
type page struct {
	resource.SourceEmitter
	mu       sync.Mutex
	body     map[string]any
	coverage resource.SourceCoverage
	alone    int // coverages that came without a row
}

func (p *page) keep(record resource.SourceRecord) {
	native, _ := resource.NativeFromValue(record.Body)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.body, _ = native.(map[string]any)
}

func (p *page) Snapshot(_ context.Context, rows []resource.SourceObservation) error {
	for _, row := range rows {
		p.keep(row.Record)
	}
	return nil
}

func (p *page) EndSnapshot(_ context.Context, coverage resource.SourceCoverage, _ string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.coverage = coverage
	return nil
}

func (p *page) Changes(_ context.Context, changes []resource.SourceChange, coverage *resource.SourceCoverage) error {
	for _, change := range changes {
		if change.Observation != nil {
			p.keep(change.Observation.Record)
		}
	}
	if coverage != nil {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.coverage = *coverage
		if len(changes) == 0 {
			p.alone++
		}
	}
	return nil
}

func (p *page) says(path ...string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var value any = p.body
	for _, name := range path {
		fields, _ := value.(map[string]any)
		value = fields[name]
	}
	raw, _ := json.Marshal(value)
	return string(raw)
}

func (p *page) stale() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, limitation := range p.coverage.Limitations {
		if strings.HasPrefix(limitation, "Stale since ") {
			return limitation
		}
	}
	return ""
}

func (p *page) until(t *testing.T, want string, path ...string) {
	t.Helper()
	until(t, func() bool { return strings.Contains(p.says(path...), want) }, func() string { return p.says(path...) + ", want " + want })
}

func until(t *testing.T, done func() bool, told func() string) {
	t.Helper()
	for range 6000 { // A minute. It is a limit for what never comes, not for a slow machine.
		if done() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal(told())
}

func everyKind(server *kubetest.Server) {
	for _, kind := range [][3]string{
		{"v1", "Pod", "pods"},
		{"v1", "Service", "services"},
		{"v1", "ConfigMap", "configmaps"},
		{"apps/v1", "Deployment", "deployments"},
		{"apps/v1", "ReplicaSet", "replicasets"},
		{"batch/v1", "Job", "jobs"},
		{"policy/v1", "PodDisruptionBudget", "poddisruptionbudgets"},
		{"autoscaling/v1", "HorizontalPodAutoscaler", "horizontalpodautoscalers"},
		{"discovery.k8s.io/v1", "EndpointSlice", "endpointslices"},
		{"networking.k8s.io/v1", "Ingress", "ingresses"},
	} {
		server.Serve(kind[0], kind[1], kind[2], true)
	}
}

func openPage(t *testing.T, format, manifest string, prepare func(*kubetest.Server)) (*kubetest.Server, *page) {
	t.Helper()
	server := kubetest.InMemory(t)
	everyKind(server)
	server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": manifest}))
	prepare(server)
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
	target.Representation = format
	out := &page{}
	follow(t, p, ctx, target, out)
	out.until(t, "state", "health")
	return server, out
}

const (
	oneDeployment = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"
	oneService    = "apiVersion: v1\nkind: Service\nmetadata: {name: api}"
)

func ofCheckout(kind, apiVersion, name string, more map[string]any) map[string]any {
	out := map[string]any{"apiVersion": apiVersion, "kind": kind, "metadata": map[string]any{
		"name": name, "uid": kind + "/" + name, "annotations": map[string]any{"meta.helm.sh/release-name": "checkout", "meta.helm.sh/release-namespace": "payments"},
	}}
	for field, value := range more {
		out[field] = value
	}
	return out
}

func putEnded(server *kubetest.Server, name, owner, reason string) {
	server.Object("/api/v1/namespaces/payments/pods/"+name, map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": name, "uid": name, "creationTimestamp": "2026-12-01T10:00:00Z", "ownerReferences": []any{map[string]any{"uid": owner, "controller": true}}},
		"status":   map[string]any{"phase": "Failed", "reason": reason},
	})
}

func TestAnOldEvictedPodIsNoCause(t *testing.T) {
	_, page := openPage(t, liveFormat.ID, oneDeployment, func(s *kubetest.Server) {
		w := workload{s}
		w.deployment("checkout", 2, 2, 2, 1, "ReplicaSetUpdated")
		w.replicaSet("web-1", 1)
		w.pod("web-1-new", "web-1", "ContainerCreating")
		w.pod("web-1-ok", "web-1", "")
		putEnded(s, "web-1-old", "web-1", "Evicted")
	})
	page.until(t, `"word":"progressing"`, "health")
	page.until(t, `"ended":1`, "objects")
	page.until(t, `"total":2`, "objects")
	if health := page.says("health"); strings.Contains(health, "Evicted") || strings.Contains(health, `"problem":true`) {
		t.Error(health)
	}
}

func TestAJobThatTriesAgainIsNoProblemYet(t *testing.T) {
	job := func(s *kubetest.Server, conditions ...any) {
		s.Object("/apis/batch/v1/namespaces/payments/jobs/migrate", ofCheckout("Job", "batch/v1", "migrate", map[string]any{"status": map[string]any{"active": 1, "failed": 1, "conditions": conditions}}))
	}
	server, page := openPage(t, liveFormat.ID, "apiVersion: batch/v1\nkind: Job\nmetadata: {name: migrate}", func(s *kubetest.Server) {
		job(s)
		putEnded(s, "m1", "Job/migrate", "Error")
	})
	page.until(t, `"pod":"m1"`, "health", "value", "cause")
	if health := page.says("health"); !strings.Contains(health, `"word":"progressing"`) || strings.Contains(health, `"problem":true`) {
		t.Error(health)
	}
	job(server, map[string]any{"type": "Failed", "status": "True", "reason": "BackoffLimitExceeded"})
	page.until(t, `"word":"degraded"`, "health")
}

// Slices that somebody wrote by hand have no owner. The label ties them to their Service.
func TestAServiceWithoutASelectorHasItsEndpoints(t *testing.T) {
	_, page := openPage(t, liveFormat.ID, oneService, func(s *kubetest.Server) {
		s.Object("/api/v1/namespaces/payments/services/api", ofCheckout("Service", "v1", "api", nil))
		for service, name := range map[string]string{"api": "api-1", "another": "another-1"} {
			s.Object("/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices/"+name, map[string]any{
				"apiVersion": "discovery.k8s.io/v1", "kind": "EndpointSlice", "metadata": map[string]any{"name": name, "uid": name, "labels": map[string]any{"kubernetes.io/service-name": service}},
				"endpoints": []any{map[string]any{"addresses": []any{"192.0.2.1"}, "conditions": map[string]any{"ready": true}}},
			})
		}
	})
	page.until(t, `"ready":1`, "services")
}

// Somebody deletes the Service of an open release, and an upgrade makes it again. The page goes on telling what happens.
func TestAPageOutlivesAServiceThatComesBack(t *testing.T) {
	const services, slices = "/api/v1/namespaces/payments/services/", "/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices/"
	const deployment = "/apis/apps/v1/namespaces/payments/deployments/web"
	runs := func(ready int) map[string]any {
		return ofCheckout("Deployment", "apps/v1", "web", map[string]any{
			"spec": map[string]any{"replicas": 2}, "status": map[string]any{"replicas": 2, "updatedReplicas": 2, "readyReplicas": ready, "availableReplicas": ready, "unavailableReplicas": 2 - ready},
		})
	}
	// Kubernetes gives a slice both: the label, and the Service as its controller.
	slice := func(name, service string, ready int) map[string]any {
		endpoints := make([]any, ready)
		for i := range endpoints {
			endpoints[i] = map[string]any{"addresses": []any{fmt.Sprintf("192.0.2.%d", i+1)}, "conditions": map[string]any{"ready": true}}
		}
		return map[string]any{"apiVersion": "discovery.k8s.io/v1", "kind": "EndpointSlice", "endpoints": endpoints, "metadata": map[string]any{
			"name": name, "uid": name, "labels": map[string]any{"kubernetes.io/service-name": "api"}, "ownerReferences": []any{map[string]any{"kind": "Service", "name": "api", "uid": service, "controller": true}},
		}}
	}
	manifest := oneDeployment + "\n---\n" + oneService
	server, page := openPage(t, liveFormat.ID, manifest, func(s *kubetest.Server) {
		s.Object(services+"api", ofCheckout("Service", "v1", "api", nil))
		s.Object(slices+"api-1", slice("api-1", "Service/api", 1))
		s.Object(deployment, runs(2))
	})
	page.until(t, `"notReady":0,"pods":[],"ready":1`, "services")

	server.Object(services+"api", nil)
	server.Object(slices+"api-1", nil)
	page.until(t, `"items":[]`, "services")

	server.Put(helmtest.Release("payments", "checkout", 1, "superseded", map[string]any{"manifest": manifest}), helmtest.Release("payments", "checkout", 2, "deployed", map[string]any{"manifest": manifest}))
	again := ofCheckout("Service", "v1", "api", nil)
	again["metadata"].(map[string]any)["uid"] = "Service/api-again"
	server.Object(services+"api", again)
	page.until(t, `"notReady":0,"pods":[],"ready":0`, "services")
	server.Object(slices+"api-2", slice("api-2", "Service/api-again", 1))
	page.until(t, `"ready":1`, "services")
	server.Object(slices+"api-2", slice("api-2", "Service/api-again", 2))
	page.until(t, `"ready":2`, "services")

	server.Object(deployment, runs(1))
	page.until(t, `"ready":1`, "health")
	server.Object(deployment, nil)
	page.until(t, `"word":"missing"`, "health")
}

// A login may read an object by name and not list its kind. Nothing tells then what changes.
func TestWhatIsNotFollowedIsNotToldAsLive(t *testing.T) {
	denied := func(kinds ...string) func(string) bool {
		return func(words string) bool {
			for _, kind := range kinds {
				if strings.HasPrefix(words, "list "+kind) || strings.HasPrefix(words, "watch "+kind) {
					return true
				}
			}
			return false
		}
	}
	_, services := openPage(t, liveFormat.ID, oneService, func(s *kubetest.Server) {
		s.Object("/api/v1/namespaces/payments/services/api", ofCheckout("Service", "v1", "api", nil))
		s.Deny = denied("services")
	})
	services.until(t, `"needs":"list and watch services in payments","state":"denied"`, "services")
	services.until(t, `"followed":false`, "objects")

	_, workloads := openPage(t, liveFormat.ID, oneDeployment, func(s *kubetest.Server) {
		workload{s}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
		s.Deny = denied("deployments")
	})
	workloads.until(t, `"needs":"list and watch deployments.apps in payments","state":"denied"`, "health")
	workloads.until(t, `"followed":false`, "objects")
	workloads.until(t, `"word":"ready"`, "objects")
}

// A page that comes back reads its release once more, and the host still has the one from before open.
func TestComingBackReadsEachObjectOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := kubetest.InMemory(t)
		everyKind(server)
		var manifest strings.Builder
		const many = 5
		for i := range many {
			fmt.Fprintf(&manifest, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: c%d}\n", i)
			server.Object(fmt.Sprintf("/api/v1/namespaces/payments/configmaps/c%d", i), ofCheckout("ConfigMap", "v1", fmt.Sprintf("c%d", i), nil))
		}
		server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": manifest.String()}))
		p := testProviderOn(t, server.Config)
		ctx, target := start(t, p)
		target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
		target.Representation = liveFormat.ID
		out := &page{}
		follow(t, p, ctx, target, out)
		out.until(t, "observed", "objects")
		time.Sleep(time.Minute)
		server.Requests()
		server.Object("/api/v1/namespaces/payments/configmaps/c0", nil)
		answer, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
		if err != nil {
			t.Fatal(err)
		}
		// Who asks once gets what is there now, and not what the open page had.
		if body, _ := json.Marshal(answer.Records); len(answer.Records) != 1 || !strings.Contains(string(body), "absent") {
			t.Errorf("answered %s", body)
		}
		out.until(t, "absent", "objects")
		synctest.Wait()
		counts, _ := server.Requests()
		for i := range many {
			if n := counts[fmt.Sprintf("get configmaps/c%d in payments metadata", i)]; n != 1 {
				t.Errorf("c%d was read %d times: %v", i, n, counts)
			}
		}
	})
}

// manyObjects is an open release of so many ConfigMaps.
type manyObjects struct {
	*testing.T
	server *kubetest.Server
	p      *provider
	ctx    context.Context
	target resource.ReadTarget
	out    *page
	close  context.CancelFunc
}

func openMany(t *testing.T, many int, deny func(string) bool) manyObjects {
	server := kubetest.InMemory(t)
	everyKind(server)
	var manifest strings.Builder
	for i := range many {
		fmt.Fprintf(&manifest, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: c%d}\n", i)
		server.Object(fmt.Sprintf("/api/v1/namespaces/payments/configmaps/c%d", i), ofCheckout("ConfigMap", "v1", fmt.Sprintf("c%d", i), nil))
	}
	server.Deny = deny
	server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": manifest.String()}))
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
	target.Representation = liveFormat.ID
	m := manyObjects{T: t, server: server, p: p, ctx: ctx, target: target, out: &page{}}
	own, cancel := context.WithCancel(ctx)
	t.Cleanup(cancel)
	m.close = cancel
	follow(t, p, own, target, m.out)
	return m
}

// once reads the release once, and answers how many records came and what they say.
func (m manyObjects) once(format string) (int, string) {
	m.Helper()
	target := m.target
	target.Representation = format
	answer, err := m.p.Enumerate(m.ctx, resource.EnumerateRequest{Target: target})
	if err != nil {
		m.Fatal(err)
	}
	body, _ := json.Marshal(answer.Records)
	return len(answer.Records), string(body)
}

// asked is how often the ConfigMaps were asked for since the last call, by name and by list.
func (m manyObjects) asked() (names, lists int) {
	synctest.Wait()
	counts, _ := m.server.Requests()
	for what, n := range counts {
		if strings.HasPrefix(what, "get configmaps/c") {
			names += n
		} else if what == "list configmaps in payments metadata" {
			lists += n
		}
	}
	return names, lists
}

// What a person looks at inside of a release is no reason to ask again for all that was refused.
func TestALookAtOneObjectAsksForNothingElse(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := openMany(t, 30, func(words string) bool {
			return strings.Contains(words, "configmaps/") || strings.HasPrefix(words, "list configmaps in payments")
		})
		m.out.until(t, "denied", "objects")
		time.Sleep(time.Minute)
		m.asked()
		reference := m.p.from(m.target).reference(releases.Key{Namespace: "payments", Name: "checkout"})
		for i := range 5 {
			input, _ := resource.ValueFromNative(map[string]any{"revision": 1, "apiVersion": "v1", "kind": "ConfigMap", "name": fmt.Sprintf("c%d", i)})
			if _, err := m.p.Action(m.ctx, resource.ActionRequest{Route: m.target.Route, Reference: reference, Action: manifestAction, Input: input}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Second)
		}
		if names, _ := m.asked(); names != 30 { // Once, because the refusal is a minute old.
			t.Errorf("five looks read %d objects by name", names)
		}
	})
}

// A question with a login that expired can bring up a helper that opens a browser. So only a press asks it again.
func TestALoginIsAskedAgainOnlyAtAPress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := kubetest.InMemory(t)
		everyKind(server)
		server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: c0}\n---\n" + oneService}))
		var asked atomic.Int32
		p := testProviderOn(t, kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/configmaps/c0") || strings.Contains(r.URL.Path, "/services") {
				asked.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`)
				return
			}
			server.ServeHTTP(w, r)
		})))
		ctx, target := start(t, p)
		target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
		target.Representation = liveFormat.ID
		m := manyObjects{T: t, server: server, p: p, ctx: ctx, target: target, out: &page{}}
		follow(t, p, ctx, target, m.out)
		m.out.until(t, "unauthenticated", "objects")
		time.Sleep(time.Hour)
		synctest.Wait()
		asked.Store(0)
		m.once(detailFormat.ID)
		time.Sleep(time.Minute)
		synctest.Wait()
		if n := asked.Load(); n != 0 {
			t.Errorf("an opening asked the login %d times", n)
		}
		m.once(liveFormat.ID)
		synctest.Wait()
		if asked.Load() == 0 {
			t.Error("a press did not ask")
		}
	})
}

type noLogin struct{}

func (noLogin) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("getting credentials: exec: executable login-helper failed with exit code 1")
}

// The program that makes the login can fail before any request is sent. That is no cluster that is away.
func TestALoginThatNobodyCouldMakeIsRefused(t *testing.T) {
	server := kubetest.InMemory(t)
	server.Config.Wrap(func(http.RoundTripper) http.RoundTripper { return noLogin{} })
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{{Dimension: "namespace", Match: "any"}, {Dimension: "name", Match: "any"}}
	if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); resource.ErrorCode(err) != "UNAUTHORIZED" {
		t.Errorf("a list says %v", err)
	}
}

// A proxy can refuse one path with a login that is good. A new login does not help there.
func TestAPathThatIsRefusedAsksForNoLogin(t *testing.T) {
	server := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401,"message":"Login not accepted"}`)
	}))
	p := testProviderOn(t, server)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{{Dimension: "namespace", Match: "any"}, {Dimension: "name", Match: "any"}}
	if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); resource.ErrorCode(err) != "UNAVAILABLE" {
		t.Errorf("a list says %v", err)
	}
}

// Who asks once gets what is there now, also a moment after the page read it, and with nobody left to read it.
func TestOneReadIsOfNow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := openMany(t, 3, nil)
		m.out.until(t, "observed", "objects")
		time.Sleep(3 * time.Second)
		m.server.Object("/api/v1/namespaces/payments/configmaps/c0", nil)
		if _, body := m.once(liveFormat.ID); !strings.Contains(body, "absent") {
			t.Error("a deleted object is told as there")
		}

		m.server.Delete("payments", "sh.helm.release.v1.checkout.v1")
		time.Sleep(2 * time.Second)
		synctest.Wait()
		began := time.Now()
		if n, _ := m.once(liveFormat.ID); n != 0 || time.Since(began) > time.Second {
			t.Errorf("%d records of a release that is gone, after %v", n, time.Since(began))
		}
	})
}

func TestAPageThatClosesEndsNoOtherRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slow := make(chan struct{})
		var late atomic.Bool
		m := openMany(t, 3, func(words string) bool {
			if late.Load() && strings.Contains(words, "configmaps/") {
				<-slow
			}
			return false
		})
		m.out.until(t, "observed", "objects")
		time.Sleep(time.Minute)
		late.Store(true)
		done := make(chan int, 1)
		go func() { n, _ := m.once(liveFormat.ID); done <- n }()
		time.Sleep(time.Second)
		m.close()
		time.Sleep(time.Second)
		close(slow)
		if n := <-done; n != 1 {
			t.Errorf("%d records", n)
		}
	})
}

// Many objects of one kind are one list of their metadata, and are read by name only where that is refused.
func TestManyObjectsOfAKindAreListed(t *testing.T) {
	for name, c := range map[string]struct {
		many, others, names, lists int
		refused                    bool
	}{
		"a few":                   {many: 20, names: 20},
		"many":                    {many: 300, lists: 1},
		"a list that is refused":  {many: 300, names: 300, lists: 1, refused: true},
		"pages":                   {many: 700, lists: 2},
		"a multitude beside them": {many: 30, others: 1500, names: 30, lists: 1},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := openMany(t, 0, func(words string) bool { return c.refused && words == "list configmaps in payments metadata" }) // Its kinds are known then.
				var manifest strings.Builder
				for i := range c.many {
					fmt.Fprintf(&manifest, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: c%d}\n", i)
					if i != 7 {
						m.server.Object(fmt.Sprintf("/api/v1/namespaces/payments/configmaps/c%d", i), ofCheckout("ConfigMap", "v1", fmt.Sprintf("c%d", i), nil))
					}
				}
				for i := range c.others {
					m.server.Object(fmt.Sprintf("/api/v1/namespaces/payments/configmaps/a%d", i), ofCheckout("ConfigMap", "v1", fmt.Sprintf("a%d", i), nil))
				}
				m.asked()
				m.server.Put(helmtest.Release("payments", "checkout", 2, "deployed", map[string]any{"manifest": manifest.String()}))
				m.out.until(t, `"name":"c1"`, "objects")
				m.out.until(t, "observed", "objects")
				if names, lists := m.asked(); names != c.names || lists != c.lists {
					t.Errorf("%d objects took %d reads by name and %d lists, want %d and %d", c.many, names, lists, c.names, c.lists)
				}
				told := m.out.says("objects")
				if n := strings.Count(told, `"state":"observed"`); n != c.many-1 || strings.Count(told, `"state":"absent"`) != 1 {
					t.Errorf("%d of %d objects are there", n, c.many)
				}
			})
		})
	}
}

// A cluster can take a connection and never answer.
func TestAListOfReleasesEndsWithoutAnAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := kubetest.InMemory(t)
		everyKind(server)
		hang := make(chan struct{})
		defer close(hang)
		server.Deny = func(string) bool { <-hang; return false }
		p := testProviderOn(t, server.Config)
		ctx, target := start(t, p)
		target.Scope = resource.QueryScope{{Dimension: "namespace", Match: "any"}, {Dimension: "name", Match: "any"}}
		ended := make(chan error, 1)
		go func() { _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); ended <- err }()
		select {
		case err := <-ended:
			if err == nil {
				t.Error("it says that there are no releases")
			}
		case <-time.After(5 * time.Minute):
			t.Error("it still waits after five minutes")
		}
	})
}

// Nobody tells a list when a right comes back. One read of the health of a release says that somebody looks.
func TestAListAsksAgainForARefusedHealth(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := kubetest.InMemory(t)
		everyKind(server)
		server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": oneDeployment}))
		workload{server}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
		var allowed atomic.Bool
		server.Deny = func(words string) bool { return !allowed.Load() && strings.HasPrefix(words, "list deployments") }
		p := testProviderOn(t, server.Config)
		ctx, target := start(t, p)
		target.Scope = resource.QueryScope{{Dimension: "namespace", Match: "any"}, {Dimension: "name", Match: "any"}}
		target.Representation = healthFormat.ID
		out := &page{}
		follow(t, p, ctx, target, out)
		out.until(t, `"state":"denied"`, "health")
		look := func() map[string]int {
			server.Requests()
			one := target
			one.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
			if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: one}); err != nil {
				t.Fatal(err)
			}
			synctest.Wait()
			counts, _ := server.Requests()
			return counts
		}
		time.Sleep(time.Hour)
		if counts := look(); counts["list deployments"] != 1 {
			t.Errorf("a look asked %v", counts)
		}
		allowed.Store(true)
		time.Sleep(time.Minute)
		if !strings.Contains(out.says("health"), "denied") {
			t.Error("it was asked for by itself")
		}
		look()
		out.until(t, `"word":"ready"`, "health")
		if counts := look(); counts["list deployments"] != 0 {
			t.Errorf("a health that is known was asked for again: %v", counts)
		}
	})
}

func TestAnAutoscalerCanGoDownToNothing(t *testing.T) {
	_, page := openPage(t, liveFormat.ID, oneDeployment, func(s *kubetest.Server) {
		workload{s}.deployment("checkout", 1, 1, 0, 0, "NewReplicaSetAvailable")
		for name, spec := range map[string]map[string]any{"zero": {"minReplicas": 0}, "unset": {}} {
			spec["maxReplicas"], spec["scaleTargetRef"] = 5, map[string]any{"kind": "Deployment", "name": "web"}
			s.Object("/apis/autoscaling/v1/namespaces/payments/horizontalpodautoscalers/"+name, map[string]any{"apiVersion": "autoscaling/v1", "kind": "HorizontalPodAutoscaler", "metadata": map[string]any{"name": name, "uid": name}, "spec": spec})
		}
	})
	page.until(t, `"min":1,"name":"unset"`, "autoscalers")
	page.until(t, `"min":0,"name":"zero"`, "autoscalers")
}

func TestAWorkloadWithoutTheMarksOfHelmIsCounted(t *testing.T) {
	server, page := openPage(t, healthFormat.ID, oneDeployment, func(s *kubetest.Server) { workload{s}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable") })
	page.until(t, `"word":"ready"`, "health")
	if health := page.says("health"); strings.Contains(health, "unmarked") {
		t.Error(health)
	}
	workload{server}.deployment("", 1, 1, 1, 1, "NewReplicaSetAvailable")
	server.Object("/apis/apps/v1/namespaces/payments/deployments/web", map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment", "metadata": map[string]any{"name": "web", "uid": "another", "generation": 1}, "spec": map[string]any{"replicas": 1},
		"status": map[string]any{"observedGeneration": 1, "replicas": 1, "updatedReplicas": 1, "readyReplicas": 1, "availableReplicas": 1},
	})
	page.until(t, `"unmarked":1`, "health")
}

// Flux keeps the records in the namespace of its own object, and installs into another one.
func TestARecordCanBeStoredBesideAnotherNamespace(t *testing.T) {
	server := kubetest.InMemory(t)
	everyKind(server)
	server.Put(helmtest.Release("flux-system", "checkout", 1, "deployed", map[string]any{"namespace": "payments", "manifest": oneDeployment}))
	workload{server}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{oneOf("namespace", "flux-system"), oneOf("name", "checkout")}
	for _, format := range []string{healthFormat.ID, liveFormat.ID, detailFormat.ID} {
		target.Representation = format
		out := &page{}
		follow(t, p, ctx, target, out)
		out.until(t, `"namespace":"flux-system"`, "metadata")
		out.until(t, `"payments"`, "installedIn")
		if format != detailFormat.ID {
			out.until(t, `"word":"ready"`, "health")
		}
	}
	reference := p.from(target).reference(releases.Key{Namespace: "flux-system", Name: "checkout"})
	input, _ := resource.ValueFromNative(map[string]any{"revision": 1, "apiVersion": "apps/v1", "kind": "Deployment", "name": "web"})
	if _, err := p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: reference, Action: manifestAction, Input: input}); err != nil {
		t.Error(err)
	}
}

// A host keeps sources open that nobody looks at. Only the releases that were opened last cost watches.
func TestOnlyTheLastOpenedReleasesAreFollowed(t *testing.T) {
	const visited, follows, perRelease = 30, 4, 7 // Deployments, ReplicaSets, Pods, Services, slices, ingresses and the like, one namespace each
	server := kubetest.InMemory(t)
	everyKind(server)
	manifest := oneDeployment + "\n---\n" + oneService
	for i := range visited {
		server.Put(helmtest.Release(fmt.Sprintf("team-%02d", i), "checkout", 1, "deployed", map[string]any{"manifest": manifest}))
	}
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Representation = liveFormat.ID
	pages := make([]*page, visited)
	one := func(i int) resource.QueryScope {
		return resource.QueryScope{oneOf("namespace", fmt.Sprintf("team-%02d", i)), oneOf("name", "checkout")}
	}
	for i := range pages {
		pages[i] = &page{}
		target.Scope = one(i)
		follow(t, p, ctx, target, pages[i])
		pages[i].until(t, "missing", "health")
	}
	// One watch of its records for each release, and those of the cluster for a few.
	want := visited + follows*(perRelease+1)
	// A page closes its watches before it says that it rests.
	resting := func() (n int) {
		for _, page := range pages {
			if page.stale() != "" {
				n++
			}
		}
		return n
	}
	until(t, func() bool { return server.Watches() == want && resting() == visited-follows }, func() string {
		return fmt.Sprintf("%d watches, want %d, and %d releases rest", server.Watches(), want, resting())
	})
	for i, page := range pages {
		if rests := i < visited-follows; (page.stale() != "") != rests || rests && !strings.Contains(page.stale(), "only the 4 releases opened last are followed") {
			t.Errorf("release %d: %q", i, page.stale())
		}
	}

	// A read brings it back, and another one rests for it.
	server.Object("/apis/apps/v1/namespaces/team-00/deployments/web", map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment", "metadata": map[string]any{"name": "web", "uid": "web", "generation": 1, "annotations": map[string]any{"meta.helm.sh/release-name": "checkout", "meta.helm.sh/release-namespace": "team-00"}},
		"spec": map[string]any{"replicas": 1}, "status": map[string]any{"observedGeneration": 1, "replicas": 1, "updatedReplicas": 1, "readyReplicas": 1, "availableReplicas": 1},
	})
	if health := pages[0].says("health"); !strings.Contains(health, "missing") {
		t.Fatalf("a release that rests moved: %s", health)
	}
	revived := func(i, rests int) {
		t.Helper()
		until(t, func() bool {
			return pages[i].stale() == "" && pages[i].says("stale") == "null" && pages[rests].stale() != "" && pages[rests].says("stale") != "null" && server.Watches() == want
		}, func() string {
			return fmt.Sprintf("%q, %q, %d watches", pages[i].stale(), pages[rests].stale(), server.Watches())
		})
	}
	pages[0].until(t, `T`, "stale")
	if stale := pages[visited-1].says("stale"); stale != "null" {
		t.Fatalf("a release that is followed is stale since %s", stale)
	}
	reference := p.from(target).reference(releases.Key{Namespace: "team-00", Name: "checkout"})
	if _, err := p.Get(ctx, resource.GetRequest{Route: target.Route, Reference: reference, Representation: liveFormat.ID}); err != nil {
		t.Fatal(err)
	}
	pages[0].until(t, `"word":"ready"`, "health")
	revived(0, visited-follows)
	// A page reads one release as a query without updates.
	target.Scope = one(1)
	if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); err != nil {
		t.Fatal(err)
	}
	revived(1, visited-follows+1)
	for i, page := range pages {
		page.mu.Lock()
		if page.alone != 0 { // A host would not tell its window.
			t.Errorf("release %d got %d coverages without a row", i, page.alone)
		}
		page.mu.Unlock()
	}
}

// A host drops a row that is what it was, and with it a coverage that changed.
func TestAnOutageMarksOneRowOfAList(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := kubetest.Unserved(t)
		everyKind(server)
		for _, name := range []string{"a", "b", "c"} {
			server.Put(helmtest.Release("payments", name, 1, "deployed", nil))
		}
		var down atomic.Bool
		p := testProviderOn(t, kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if down.Load() {
				http.Error(w, "private", http.StatusServiceUnavailable)
				return
			}
			server.ServeHTTP(w, r)
		})))
		ctx, target := start(t, p)
		rows := &marks{rows: make(map[string]bool)}
		follow(t, p, ctx, target, rows)
		stale := func() (n int) {
			rows.mu.Lock()
			defer rows.mu.Unlock()
			for _, marked := range rows.rows {
				if marked {
					n++
				}
			}
			return n
		}
		time.Sleep(5 * time.Second)
		if n := stale(); n != 0 {
			t.Fatalf("%d rows are stale before the outage", n)
		}
		down.Store(true)
		server.CloseWatches()
		time.Sleep(5 * time.Second)
		if n := stale(); n != 1 {
			t.Fatalf("%d rows are stale in the outage", n)
		}
		down.Store(false)
		time.Sleep(time.Minute)
		if n := stale(); n != 0 {
			t.Fatalf("%d rows are stale after the outage", n)
		}
	})
}

// marks keeps which rows of a list say that they are stale.
type marks struct {
	resource.SourceEmitter
	mu   sync.Mutex
	rows map[string]bool
}

func (m *marks) keep(record resource.SourceRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, m.rows[record.Reference.Address.ID] = record.Body.Map["stale"]
}

func (m *marks) Snapshot(_ context.Context, rows []resource.SourceObservation) error {
	for _, row := range rows {
		m.keep(row.Record)
	}
	return nil
}

func (m *marks) EndSnapshot(context.Context, resource.SourceCoverage, string) error { return nil }

func (m *marks) Changes(_ context.Context, changes []resource.SourceChange, _ *resource.SourceCoverage) error {
	for _, change := range changes {
		if change.Observation != nil {
			m.keep(change.Observation.Record)
		}
	}
	return nil
}

// During a rollout the Pods of two revisions run beside each other, and each says which one it is of.
func TestAPodSaysWhichRevisionItIsOf(t *testing.T) {
	const web = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {template: {spec: {containers: [{name: app, image: 'web:%d', env: [{name: KEY, value: hunter2}]}]}}}"
	set := func(server *kubetest.Server, name string, image int) {
		server.Object("/apis/apps/v1/namespaces/payments/replicasets/"+name, map[string]any{
			"apiVersion": "apps/v1", "kind": "ReplicaSet",
			"metadata": map[string]any{
				"name": name, "uid": name, "annotations": map[string]any{"deployment.kubernetes.io/revision": fmt.Sprint(image)},
				"ownerReferences": []any{map[string]any{"uid": "Deployment/web", "controller": true}},
			},
			"spec": map[string]any{"replicas": 1, "template": map[string]any{"spec": map[string]any{"restartPolicy": "Always", "containers": []any{
				map[string]any{"name": "app", "image": fmt.Sprintf("web:%d", image), "imagePullPolicy": "IfNotPresent", "env": []any{map[string]any{"name": "KEY", "value": "hunter2"}}},
			}}}},
		})
	}
	_, page := openPage(t, liveFormat.ID, fmt.Sprintf(web, 1), func(server *kubetest.Server) {
		server.Put(helmtest.Release("payments", "checkout", 2, "deployed", map[string]any{"manifest": fmt.Sprintf(web, 2)}))
		server.Object("/apis/apps/v1/namespaces/payments/deployments/web", ofCheckout("Deployment", "apps/v1", "web", map[string]any{"spec": map[string]any{"replicas": 1}}))
		set(server, "web-1", 1)
		set(server, "web-2", 2)
		set(server, "web-9", 9) // Changed by hand.
	})
	page.mu.Lock()
	defer page.mu.Unlock()
	said := fmt.Sprint(page.body["objects"])
	for _, want := range []string{"name:web-1 newest:false ready:0 revision:1 template:1", "name:web-2 newest:false ready:0 revision:2 template:2", "name:web-9 newest:true ready:0 revision:9 uid"} {
		if !strings.Contains(said, want) {
			t.Errorf("%q is missing: %s", want, said)
		}
	}
	if strings.Contains(said, "hunter2") {
		t.Error("a value of the template left the plugin")
	}
}

// A row can have a health although a kind that explains it is refused, and then the health is not what says so.
func TestAListSaysThatSomethingInARowIsRefused(t *testing.T) {
	for _, kind := range []string{"deployments", "pods", "replicasets"} {
		t.Run(kind, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				server := kubetest.InMemory(t)
				everyKind(server)
				server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": oneDeployment}))
				workload{server}.deployment("checkout", 1, 0, 1, 1, "ProgressDeadlineExceeded")
				var allowed atomic.Bool
				server.Deny = func(words string) bool { return !allowed.Load() && strings.HasPrefix(words, "list "+kind) }
				p := testProviderOn(t, server.Config)
				ctx, target := start(t, p)
				target.Scope = resource.QueryScope{{Dimension: "namespace", Match: "any"}, {Dimension: "name", Match: "any"}}
				target.Representation = healthFormat.ID
				out := &page{}
				follow(t, p, ctx, target, out)
				out.until(t, `"refused":true`, "health")
				allowed.Store(true)
				time.Sleep(time.Minute)
				if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); err != nil {
					t.Fatal(err)
				}
				out.until(t, `"pods":{"state":"known"}`, "health")
				if got := out.says("health"); strings.Contains(got, "refused") {
					t.Errorf("still refused: %s", got)
				}
			})
		})
	}
}
