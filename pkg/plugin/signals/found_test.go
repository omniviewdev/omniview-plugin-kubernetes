package signals

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/tools/cache"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdksignals "github.com/omniviewdev/plugin-sdk/pkg/signals"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

func clusterObject(kind, apiVersion, namespace, name string, rest map[string]any) *unstructured.Unstructured {
	out := map[string]any{"apiVersion": apiVersion, "kind": kind, "metadata": map[string]any{"namespace": namespace, "name": name}}
	for key, value := range rest {
		out[key] = value
	}
	return &unstructured.Unstructured{Object: out}
}

func service(namespace, name string, rest map[string]any) *unstructured.Unstructured {
	return clusterObject("Service", "v1", namespace, name, rest)
}

func balanced(namespace, name, host string, port int64) *unstructured.Unstructured {
	return service(namespace, name, map[string]any{
		"spec":   map[string]any{"type": "LoadBalancer", "ports": []any{map[string]any{"name": "http", "port": port}}},
		"status": map[string]any{"loadBalancer": map[string]any{"ingress": []any{map[string]any{"hostname": host}}}},
	})
}

func ingress(namespace, name string, tls []any, rules ...any) *unstructured.Unstructured {
	return clusterObject("Ingress", "networking.k8s.io/v1", namespace, name, map[string]any{"spec": map[string]any{"tls": tls, "rules": rules}})
}

func rule(host, path, backend string) map[string]any {
	return map[string]any{"host": host, "http": map[string]any{"paths": []any{
		map[string]any{"path": path, "pathType": "Prefix", "backend": map[string]any{"service": map[string]any{"name": backend}}},
	}}}
}

// holding is a provider over a connection that holds sources of the resources that are named, and the client it lists with.
func holding(t *testing.T, held []schema.GroupVersionResource, objects ...runtime.Object) (*provider, *dynamicfake.FakeDynamicClient) {
	t.Helper()
	backend := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{servicesGVR: "ServiceList", ingressesGVR: "IngressList"}, objects...)
	set := &clients.ClientSet{DynamicClient: backend}
	t.Cleanup(set.ShutdownInformers)
	for _, gvr := range held {
		lease, err := set.AcquireInformer(t.Context(), "", gvr, cache.ResourceEventHandlerFuncs{})
		require.NoError(t, err)
		require.Eventually(t, func() bool { return set.Holds("", gvr) }, 5*time.Second, time.Millisecond)
		t.Cleanup(func() { _ = lease.Close() })
	}
	return &provider{sets: func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, set)
	}, groups: func(string) ([]string, bool) { return []string{"apps", "networking.k8s.io"}, true }}, backend
}

func find(t *testing.T, p *provider) (sdksignals.FoundSources, error) {
	t.Helper()
	found, err := p.FindSources(t.Context(), sdksignals.FindSourcesRequest{Connection: "c", Deadline: time.Second})
	if err == nil {
		require.NoError(t, found.Validate())
	}
	return found, err
}

func TestWhatLooksLikeASourceIsSaidFromWhatTheConnectionAlreadyHolds(t *testing.T) {
	p, backend := holding(t, []schema.GroupVersionResource{servicesGVR, ingressesGVR},
		service("monitoring", "prometheus-server", nil),
		service("monitoring", "kube-prometheus-stack-prometheus", nil),
		service("monitoring", "prometheus-operated", nil),
		service("monitoring", "kube-prometheus-stack-grafana", nil),
		service("monitoring", "alertmanager", nil),
		service("lone", "prometheus-operated", nil),
		balanced("shared", "grafana", "grafana.lb.example", 3000),
		ingress("monitoring", "web", []any{map[string]any{"hosts": []any{"*.acme.io"}}},
			rule("prometheus.acme.io", "/", "prometheus-server"),
			rule("plain.acme.org", "/prom", "prometheus-server"),
			rule("", "/", "kube-prometheus-stack-grafana"),
			rule("docs.acme.io", "/", "documentation")),
	)
	before := len(backend.Actions())

	found, err := find(t, p)

	require.NoError(t, err)
	said := map[string]string{}
	for _, one := range found.Sources {
		said[one.Type+" "+one.Where] = one.Address
	}
	assert.Equal(t, map[string]string{
		"prometheus Ingress monitoring/web":                              "https://prometheus.acme.io",
		"prometheus Service monitoring/kube-prometheus-stack-prometheus": "http://kube-prometheus-stack-prometheus.monitoring.svc",
		"grafana Service monitoring/kube-prometheus-stack-grafana":       "",
		"grafana Service shared/grafana":                                 "http://grafana.lb.example:3000",
		"prometheus Service lone/prometheus-operated":                    "http://prometheus-operated.lone.svc",
	}, said)
	assert.Len(t, backend.Actions(), before, "something was asked of the cluster to find them")
}

func TestAPathOfAnIngressIsPartOfTheAddressAndAWildcardHostIsNone(t *testing.T) {
	p, _ := holding(t, []schema.GroupVersionResource{servicesGVR, ingressesGVR},
		ingress("a", "path", nil, rule("plain.acme.org", "/prom", "prometheus")),
		ingress("a", "wild", nil, rule("*.acme.org", "/", "grafana")),
		ingress("a", "regex", nil, rule("regex.acme.org", "/graf(/|$)(.*)", "grafana")),
	)

	found, err := find(t, p)

	require.NoError(t, err)
	said := map[string]string{}
	for _, one := range found.Sources {
		said[one.Where] = one.Address
	}
	assert.Equal(t, map[string]string{"Ingress a/path": "http://plain.acme.org/prom", "Ingress a/wild": "", "Ingress a/regex": "http://regex.acme.org"}, said)
}

func TestWhatIsNotHeldIsNotKnownAndNothingIsListedForIt(t *testing.T) {
	p, backend := holding(t, nil, service("monitoring", "prometheus", nil))

	_, err := find(t, p)

	require.Error(t, err)
	assert.Empty(t, backend.Actions())

	// Services alone are held: what they say is said.
	p, _ = holding(t, []schema.GroupVersionResource{servicesGVR}, service("monitoring", "prometheus", nil))
	found, err := find(t, p)
	require.NoError(t, err)
	require.Len(t, found.Sources, 1)
	assert.Equal(t, sdksignals.FoundSource{Type: "prometheus", Name: "prometheus", Where: "Service monitoring/prometheus", Address: "", ObjectKind: "Service"}, found.Sources[0])
}

func TestAServiceIsSaidToBeReachedOnlyInsideTheClusterOnlyWhereEveryWayInWasRead(t *testing.T) {
	inside := "http://prometheus.monitoring.svc:9090"
	plain := service("monitoring", "prometheus", map[string]any{"spec": map[string]any{"type": "ClusterIP", "ports": []any{map[string]any{"port": int64(9090)}}}})
	nodes := service("monitoring", "prometheus", map[string]any{"spec": map[string]any{"type": "NodePort", "ports": []any{map[string]any{"port": int64(9090)}}}})
	outside := service("monitoring", "prometheus", map[string]any{"spec": map[string]any{"externalIPs": []any{"10.1.2.3"}, "ports": []any{map[string]any{"port": int64(9090)}}}})
	both := []schema.GroupVersionResource{servicesGVR, ingressesGVR}
	for name, c := range map[string]struct {
		held    []schema.GroupVersionResource
		service runtime.Object
		groups  []string
		known   bool
		want    string
	}{
		"every way in was read":             {both, plain, []string{"apps"}, true, inside},
		"the ingresses were not read":       {[]schema.GroupVersionResource{servicesGVR}, plain, []string{"apps"}, true, ""},
		"gateways may lead to it":           {both, plain, []string{"gateway.networking.k8s.io"}, true, ""},
		"a mesh may lead to it":             {both, plain, []string{"networking.istio.io"}, true, ""},
		"other routes may lead to it":       {both, plain, []string{"traefik.io"}, true, ""},
		"what the cluster serves is unread": {both, plain, nil, false, ""},
		"its nodes answer for it":           {both, nodes, []string{"apps"}, true, ""},
		"an address of its own":             {both, outside, []string{"apps"}, true, ""},
	} {
		p, _ := holding(t, c.held, c.service)
		p.groups = func(string) ([]string, bool) { return c.groups, c.known }

		found, err := find(t, p)

		require.NoError(t, err, name)
		require.Len(t, found.Sources, 1, name)
		assert.Equal(t, c.want, found.Sources[0].Address, name)
	}
}

func TestAServiceThatARuleOfNoHostOrADefaultBackendLeadsToIsNotSaidToBeInside(t *testing.T) {
	ports := map[string]any{"spec": map[string]any{"ports": []any{map[string]any{"port": int64(80)}}}}
	p, _ := holding(t, []schema.GroupVersionResource{servicesGVR, ingressesGVR},
		service("a", "grafana", ports), service("b", "grafana", ports), service("c", "grafana", ports),
		ingress("a", "hostless", nil, rule("", "/", "grafana")),
		clusterObject("Ingress", "networking.k8s.io/v1", "b", "default", map[string]any{"spec": map[string]any{
			"defaultBackend": map[string]any{"service": map[string]any{"name": "grafana"}},
		}}),
	)

	found, err := find(t, p)

	require.NoError(t, err)
	said := map[string]string{}
	for _, one := range found.Sources {
		said[one.Where] = one.Address
	}
	assert.Equal(t, map[string]string{"Service a/grafana": "", "Service b/grafana": "", "Service c/grafana": "http://grafana.c.svc:80"}, said)
}

func withUID(object *unstructured.Unstructured, uid string) *unstructured.Unstructured {
	object.SetUID(types.UID(uid))
	return object
}

// Each source says the object that it was found as, by its uid and its kind, and where it is reached from where that is known.
func TestEachSourceSaysWhatItWasFoundAsAndWhereItIsReachedFrom(t *testing.T) {
	plain := map[string]any{"spec": map[string]any{"type": "ClusterIP", "ports": []any{map[string]any{"port": int64(9090)}}}}
	nodes := map[string]any{"spec": map[string]any{"type": "NodePort", "ports": []any{map[string]any{"port": int64(9090)}}}}
	p, _ := holding(t, []schema.GroupVersionResource{servicesGVR, ingressesGVR},
		withUID(service("inside", "prometheus", plain), "s-inside"),
		withUID(service("nodes", "prometheus", nodes), "s-nodes"),
		withUID(balanced("outside", "grafana", "grafana.lb.example", 3000), "s-outside"),
		withUID(ingress("web", "front", nil, rule("prometheus.acme.org", "/", "prometheus")), "i-front"),
	)

	found, err := find(t, p)

	require.NoError(t, err)
	assert.Equal(t, []string{"Service", "Ingress"}, found.ReadKinds)
	said := map[string][3]string{}
	for _, one := range found.Sources {
		said[one.Where] = [3]string{one.ID, one.ObjectKind, string(one.Reach)}
	}
	assert.Equal(t, map[string][3]string{
		"Service inside/prometheus": {"s-inside", "Service", "inside"},
		"Service nodes/prometheus":  {"s-nodes", "Service", ""},
		"Service outside/grafana":   {"s-outside", "Service", "outside"},
		"Ingress web/front":         {"i-front", "Ingress", "outside"},
	}, said)
}

// A kind is read where all of its objects are: a host keeps what it was told of a kind that an answer does not name.
func TestAKindIsNamedAsReadOnlyWhereAllOfItIsHeld(t *testing.T) {
	p, _ := holding(t, []schema.GroupVersionResource{servicesGVR},
		service("monitoring", "prometheus", nil), ingress("web", "front", nil, rule("grafana.acme.org", "/", "grafana")))
	require.NoError(t, p.sets(t.Context(), resourcev2.AccessRoute{}, func(ctx context.Context, set *clients.ClientSet) error {
		lease, err := set.AcquireInformer(ctx, "web", ingressesGVR, cache.ResourceEventHandlerFuncs{})
		require.NoError(t, err)
		t.Cleanup(func() { _ = lease.Close() })
		require.Eventually(t, func() bool { return set.Holds("web", ingressesGVR) }, 5*time.Second, time.Millisecond)
		return nil
	}))

	found, err := find(t, p)

	require.NoError(t, err)
	assert.Equal(t, []string{"Service"}, found.ReadKinds)
	said := map[string]string{}
	for _, one := range found.Sources {
		said[one.Where] = one.ObjectKind
	}
	assert.Equal(t, map[string]string{"Service monitoring/prometheus": "Service", "Ingress web/front": ""}, said)
}

func TestOneNamespaceOrTypeDoesNotPushTheOthersOut(t *testing.T) {
	objects := []runtime.Object{service("quiet", "prometheus", nil), service("quiet", "grafana", nil)}
	for i := range sdksignals.MaxFoundSourcesSent + 1 {
		objects = append(objects, service("loud", fmt.Sprintf("x%03d-grafana", i), nil))
	}
	p, _ := holding(t, []schema.GroupVersionResource{servicesGVR, ingressesGVR}, objects...)

	found, err := p.FindSources(t.Context(), sdksignals.FindSourcesRequest{Connection: "c", Deadline: time.Second})

	require.NoError(t, err)
	kept := found.Cleaned()
	assert.True(t, kept.More)
	said := map[string]bool{}
	for _, one := range kept.Sources[:sdksignals.MaxFoundSources] { // What a host shows of them.
		said[one.Where] = true
	}
	assert.True(t, said["Service quiet/prometheus"] && said["Service quiet/grafana"], "a namespace full of one kind pushed the others out")
}
