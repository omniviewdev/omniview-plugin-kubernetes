package releases

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// place is a kind that an open release follows.
type place struct{ api, kind, resource string }

var churned = []place{
	{"apps/v1", "Deployment", "deployments"},
	{"apps/v1", "StatefulSet", "statefulsets"},
	{"apps/v1", "DaemonSet", "daemonsets"},
	{"apps/v1", "ReplicaSet", "replicasets"},
	{"batch/v1", "Job", "jobs"},
	{"v1", "Pod", "pods"},
	{"v1", "Service", "services"},
	{"discovery.k8s.io/v1", "EndpointSlice", "endpointslices"},
	{"networking.k8s.io/v1", "Ingress", "ingresses"},
	{"policy/v1", "PodDisruptionBudget", "poddisruptionbudgets"},
	{"autoscaling/v1", "HorizontalPodAutoscaler", "horizontalpodautoscalers"},
}

func (p place) path(name string) string {
	root := "/apis/" + p.api
	if p.api == "v1" {
		root = "/api/v1"
	}
	return root + "/namespaces/payments/" + p.resource + "/" + name
}

// churnedNames are few, so that objects come back under a name that another one had, with another owner.
var churnedNames = []string{"web", "api", "db"}

func churnedObject(random *rand.Rand, p place, name string) map[string]any {
	of := churnedNames[random.IntN(len(churnedNames))]
	owner := ""
	switch p.kind {
	case "ReplicaSet":
		owner = "Deployment/" + of
	case "Pod":
		owner = []string{"ReplicaSet/", "StatefulSet/", "DaemonSet/", "Job/"}[random.IntN(4)] + of
	}
	out := controlled(p.kind, name, owner, nil)
	out["apiVersion"] = p.api
	metadata := out["metadata"].(map[string]any)
	n := random.IntN(3)
	switch p.kind {
	case "Service":
		out["spec"] = map[string]any{"type": "ClusterIP", "ports": []any{map[string]any{"port": 80 + n}}}
	case "EndpointSlice":
		metadata["labels"] = map[string]any{"kubernetes.io/service-name": of}
		if random.IntN(6) == 0 {
			delete(metadata, "labels")
		}
		var endpoints []any
		for i := range n {
			endpoints = append(endpoints, map[string]any{"conditions": map[string]any{"ready": random.IntN(2) == 0}, "targetRef": map[string]any{"kind": "Pod", "name": churnedNames[i], "uid": "Pod/" + churnedNames[i]}})
		}
		out["endpoints"] = endpoints
	case "Ingress":
		out["spec"] = map[string]any{"defaultBackend": map[string]any{"service": map[string]any{"name": of}}}
	case "PodDisruptionBudget":
		out["spec"] = map[string]any{"selector": map[string]any{"matchLabels": map[string]any{"app": of}}}
		out["status"] = map[string]any{"disruptionsAllowed": n, "expectedPods": 1}
	case "HorizontalPodAutoscaler":
		out["spec"] = map[string]any{"maxReplicas": 5 + n, "scaleTargetRef": map[string]any{"kind": "Deployment", "name": of}}
	case "Pod":
		out["spec"] = map[string]any{"nodeName": "node-" + of, "containers": []any{map[string]any{"name": "app", "image": "x:1"}}}
		out["status"] = map[string]any{"phase": []string{"Pending", "Running", "Failed"}[n]}
	default:
		out["spec"] = map[string]any{"replicas": 1, "template": map[string]any{"metadata": map[string]any{"labels": map[string]any{"app": of}}}}
		out["status"] = map[string]any{"replicas": 1, "readyReplicas": n % 2, "updatedReplicas": 1, "availableReplicas": n % 2, "unavailableReplicas": 1 - n%2}
	}
	return out
}

// lasting drops the times of an answer: when something was seen depends on the reader.
func lasting(value any) any {
	switch v := value.(type) {
	case map[string]any:
		maps.DeleteFunc(v, func(name string, _ any) bool { return name == "at" || name == "since" })
		for name := range v {
			v[name] = lasting(v[name])
		}
	case []any:
		for i := range v {
			v[i] = lasting(v[i])
		}
	}
	return value
}

func toldBy(t *testing.T, s *Session) string {
	got, err := s.Read(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(got.State.Fields())
	if err != nil {
		t.Fatal(err)
	}
	var fields any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	if raw, err = json.Marshal(lasting(fields)); err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Objects of every kind come, change, go and come back while releases are opened, read, upgraded and closed. What
// stays open has to end on the answer that a new reader gets. CHURN_SEED chooses another order.
func TestOpenReleasesEndOnTheStateOfAClusterThatNeverRests(t *testing.T) {
	seed := uint64(1)
	if text := os.Getenv("CHURN_SEED"); text != "" {
		var err error
		if seed, err = strconv.ParseUint(text, 10, 64); err != nil {
			t.Fatal(err)
		}
	}
	server := kubetest.Unserved(t)
	for _, p := range churned {
		server.Serve(p.api, p.kind, p.resource, true)
	}
	revisions := map[string]int{"one": 0, "two": 0}
	upgrade := func(random *rand.Rand, name string) {
		var documents []string
		for _, p := range churned {
			if p.kind == "ReplicaSet" || p.kind == "EndpointSlice" {
				continue // Nobody installs them.
			}
			for _, object := range churnedNames {
				if random.IntN(3) != 0 {
					documents = append(documents, fmt.Sprintf("apiVersion: %s\nkind: %s\nmetadata: {name: %s}", p.api, p.kind, object))
				}
			}
		}
		revisions[name]++
		server.Put(helmtest.Release("payments", name, revisions[name], "deployed", map[string]any{"manifest": manifestOf(documents...)}))
	}
	random := rand.New(rand.NewPCG(seed, 0))
	for _, name := range []string{"one", "two"} {
		upgrade(random, name)
	}
	reader := between(t, server, func(*http.Request) int { return 0 })
	quiet := func() {}
	open := map[string]*Session{}
	for name := range revisions {
		open[name] = reader.OpenSession(t.Context(), "payments", name, quiet)
		defer open[name].Close()
	}
	watch := followed(t, reader, Scope{Namespace: "payments"})
	defer watch.Close()
	overview := reader.OpenOverview(t.Context(), watch.scopes, quiet)
	defer overview.Close()
	observe := func() {
		var sets []manifests.Set
		for _, row := range watch.Rows(watch.Stored()) {
			sets = append(sets, row.Set())
		}
		overview.Observe(t.Context(), sets, nil)
	}

	stop := make(chan struct{})
	var readers sync.WaitGroup
	reading := func(step func(*rand.Rand)) {
		own := rand.New(rand.NewPCG(seed, random.Uint64()))
		readers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
					step(own)
				}
			}
		})
	}
	for name := range revisions {
		reading(func(own *rand.Rand) {
			if _, err := open[name].Read(t.Context(), own.IntN(4) == 0); err != nil {
				t.Error(err)
			}
		})
	}
	reading(func(own *rand.Rand) {
		s := reader.OpenSession(t.Context(), "payments", []string{"one", "two"}[own.IntN(2)], quiet)
		defer s.Close()
		for range own.IntN(20) {
			if _, err := s.Read(t.Context(), false); err != nil {
				t.Error(err)
			}
		}
	})
	reading(func(*rand.Rand) { observe() })

	stands := map[string]map[string]any{}
	for step := range 4000 {
		p, name := churned[random.IntN(len(churned))], churnedNames[random.IntN(len(churnedNames))]
		var object map[string]any
		if random.IntN(3) != 0 {
			object = churnedObject(random, p, name)
		}
		stands[p.path(name)] = object
		server.Object(p.path(name), object)
		if random.IntN(100) == 0 {
			upgrade(random, []string{"one", "two"}[random.IntN(2)])
		}
		if step == 2500 {
			server.CloseWatches()
		}
		if step%20 == 0 {
			time.Sleep(time.Millisecond) // The readers get between.
		}
	}
	close(stop)
	readers.Wait()
	// A reader that saw a workload on its way up does not call the same one broken at once. Another one has no past.
	for _, p := range churned[:6] {
		for _, name := range churnedNames {
			if object := stands[p.path(name)]; object != nil {
				metadata := object["metadata"].(map[string]any)
				metadata["uid"] = "last-" + metadata["uid"].(string)
				server.Object(p.path(name), object)
			}
		}
	}

	for _, name := range slices.Sorted(maps.Keys(open)) {
		fresh := reader.OpenSession(t.Context(), "payments", name, quiet)
		defer fresh.Close()
		var got, want string
		defer func() {
			if t.Failed() {
				t.Logf("seed %d\n got %s\nwant %s", seed, got, want)
			}
		}()
		eventually(t, "release "+name+" did not end on the state of the cluster", func() bool {
			got, want = toldBy(t, open[name]), toldBy(t, fresh)
			return got == want
		})
	}
}

// What stands behind a Service follows its slices, also after one changed.
func TestEndpointsFollowTheirSlices(t *testing.T) {
	reader, server := serving(t, stored(t, 1, map[string]any{"manifest": manifestOf("apiVersion: v1\nkind: Service\nmetadata: {name: web}")}))
	serveAll(server)
	server.Object("/api/v1/namespaces/payments/services/web", owned("web", map[string]any{"kind": "Service", "apiVersion": "v1"}))
	path := "/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices/web-1"
	slice := func(ready ...bool) map[string]any {
		var endpoints []any
		for i, serves := range ready {
			endpoints = append(endpoints, map[string]any{"conditions": map[string]any{"ready": serves}, "targetRef": map[string]any{"uid": strconv.Itoa(i)}})
		}
		return controlled("EndpointSlice", "web-1", "u-web", map[string]any{"endpoints": endpoints})
	}
	session := reader.OpenSession(t.Context(), "payments", "checkout", func() {})
	defer session.Close()
	for _, step := range []struct {
		put             map[string]any
		ready, notReady int
	}{{slice(true), 1, 0}, {slice(true, false), 1, 1}, {nil, 0, 0}, {slice(false), 0, 1}, {slice(true, true), 2, 0}, {nil, 0, 0}} {
		server.Object(path, step.put)
		want := fmt.Sprintf(`"endpoints":{"state":"known","value":{"notReady":%d,"pods":[],"ready":%d}}`, step.notReady, step.ready)
		eventually(t, "the endpoints are not "+want, func() bool {
			got, err := session.Read(t.Context(), false)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(got.State.Fields())
			return err == nil && strings.Contains(string(raw), want)
		})
	}
}
