package resource

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// countingFront stands between the plugin and an API server and counts what goes through, by verb and collection.
type countingFront struct {
	url    string
	mu     sync.Mutex
	counts map[string]int
}

func newCountingFront(t *testing.T, target string, transport http.RoundTripper) *countingFront {
	t.Helper()
	address, err := url.Parse(target)
	require.NoError(t, err)
	proxy := httputil.NewSingleHostReverseProxy(address)
	proxy.FlushInterval, proxy.Transport = -1, transport
	front := &countingFront{counts: make(map[string]int)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		front.count(r)
		if transport != nil {
			r.Header.Del("Authorization") // The transport has the login of the cluster.
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { server.CloseClientConnections(); server.Close() })
	front.url = server.URL
	return front
}

func (f *countingFront) count(r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	rest := parts[min(len(parts), 2):]
	if parts[0] == "apis" {
		rest = parts[min(len(parts), 3):]
	}
	if len(rest) > 2 && rest[0] == "namespaces" {
		rest = rest[2:]
	}
	words := "other"
	switch {
	case parts[0] != "api" && parts[0] != "apis" || len(rest) == 0:
	case r.URL.Query().Get("watch") != "":
		words = "watch " + rest[0]
	case len(rest) > 1:
		words = "get " + rest[0]
	default:
		words = "list " + rest[0]
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.counts[words]++
}

// settled answers the requests since the last call, once none came for a while.
func (f *countingFront) settled(t *testing.T) map[string]int {
	t.Helper()
	sum := func() (n int) {
		f.mu.Lock()
		defer f.mu.Unlock()
		for words, count := range f.counts {
			if words != "other" {
				n += count
			}
		}
		return n
	}
	for last := -1; ; {
		now := sum()
		if now == last {
			break
		}
		last = now
		time.Sleep(300 * time.Millisecond) // Longer than the module waits before it tells a change.
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := f.counts
	f.counts = make(map[string]int)
	delete(counts, "other") // discovery at the start, and the liveness probe that all sources share
	return counts
}

// helmView is what a page has of one source.
type helmView struct {
	mu     sync.Mutex
	rows   map[string]resourcev2.SourceObservation
	ended  bool
	failed error
}

func (v *helmView) Snapshot(_ context.Context, rows []resourcev2.SourceObservation) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, row := range rows {
		v.rows[viewKey(row.Record.Reference)] = row
	}
	return nil
}

func viewKey(reference resourcev2.ResourceReference) string {
	return reference.Address.Scope[0].Value + "/" + reference.Address.ID
}

func (v *helmView) EndSnapshot(context.Context, resourcev2.SourceCoverage, string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.ended = true
	return nil
}

func (v *helmView) Changes(_ context.Context, changes []resourcev2.SourceChange, _ *resourcev2.SourceCoverage) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, change := range changes {
		if change.Observation != nil {
			v.rows[viewKey(change.Observation.Record.Reference)] = *change.Observation
		} else {
			delete(v.rows, viewKey(*change.Reference))
		}
	}
	return nil
}

func (v *helmView) Reset(context.Context, string, string) error { return nil }

func (v *helmView) row(key string) map[string]resourcev2.Value {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.rows[key].Record.Body.Map
}

// says answers the health of a release in a few words, for a comparison.
func (v *helmView) says(key string) string {
	health := v.row(key)["health"].Map
	if health["state"].String != "known" {
		return health["state"].String + " " + health["reason"].String + health["needs"].String
	}
	value := health["value"].Map
	out := value["word"].String
	if value["problem"].Bool {
		out += "!"
	}
	if value["desired"].Kind != "" {
		out += " " + value["ready"].Int + "/" + value["desired"].Int
	}
	if cause := value["cause"].Map; cause != nil {
		out += " " + cause["reason"].String
	}
	return out
}

type helmFixture struct {
	provider *kubernetesProvider
	ctx      context.Context
	route    resourcev2.AccessRoute
	catalog  resourcev2.Catalog
}

func startHelmFixture(t *testing.T, server string) *helmFixture {
	t.Helper()
	t.Setenv("HELM_DRIVER", "")
	file := filepath.Join(t.TempDir(), "config")
	writeInventoryKubeconfig(t, file, server, "lab")
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { _ = provider.Close() })
	connection := types.Connection{ID: "lab", Name: "lab", Data: map[string]any{"kubeconfig": file, connid.DataKeyContext: "lab"}}
	require.NoError(t, provider.ApplyConnections(t.Context(), []types.Connection{connection}))
	_, err = provider.StartConnection(t.Context(), "lab")
	require.NoError(t, err)
	f := &helmFixture{provider: provider, route: resourcev2.AccessRoute{Connection: "lab"}}
	f.catalog, err = provider.Catalog(t.Context(), resourcev2.CatalogRequest{Route: f.route})
	require.NoError(t, err)
	f.ctx = resourcev2.WithCatalogRevisionForRoute(t.Context(), f.catalog.Provider, f.route, f.catalog.Revision)
	return f
}

var helmSessions atomic.Int32

// open follows a type as a page does. No key reads everything; "namespace/name" reads one object.
func (f *helmFixture) open(t *testing.T, typ, format, key string) (*helmView, func()) {
	t.Helper()
	var descriptor resourcev2.ResourceType
	for _, candidate := range f.catalog.Types {
		if candidate.Type == typ {
			descriptor = candidate
		}
	}
	if format == "" {
		format = descriptor.DefaultRepresentation
	}
	index := slices.IndexFunc(descriptor.Representations, func(r resourcev2.Representation) bool { return r.ID == format })
	require.GreaterOrEqual(t, index, 0, "%s has no format %s", typ, format)
	target := resourcev2.ReadTarget{Route: f.route, Provider: f.catalog.Provider, Authority: "host", Type: typ, Representation: format, Scope: nativeServedScope(true, nativeTestAny())}
	if namespace, name, ok := strings.Cut(key, "/"); ok {
		target.Scope = resourcev2.QueryScope{
			{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &[]string{namespace}}, {Dimension: "name", Match: resourcev2.ScopeOneOf, Values: &[]string{name}},
		}
	}
	view := &helmView{rows: make(map[string]resourcev2.SourceObservation)}
	ctx, cancel := context.WithCancel(f.ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		err := f.provider.OpenSource(ctx, resourcev2.SourceOpenRequest{
			SessionID: fmt.Sprintf("s%d", helmSessions.Add(1)), Generation: "g", Target: target, Mode: resourcev2.SourceModeSnapshotAndUpdates,
			Acquisition: resourcev2.SourceAcquisition{Kind: resourcev2.SourceAcquisitionEnumerate},
			Limits:      resourcev2.SourceLimits{MaxFrameBytes: resourcev2.MaxSourceFrameBytes, MaxBatchItems: resourcev2.MaxSourceBatchItems},
			Binding:     resourcev2.RepresentationBinding{Representation: descriptor.Representations[index]},
		}, view)
		view.mu.Lock()
		view.failed = err
		view.mu.Unlock()
	}()
	var once sync.Once
	leave := func() { once.Do(func() { cancel(); <-done }) }
	t.Cleanup(leave)
	require.Eventually(t, func() bool {
		view.mu.Lock()
		defer view.mu.Unlock()
		if view.failed != nil {
			t.Fatalf("%s %s: %v", typ, format, view.failed)
		}
		return view.ended
	}, 60*time.Second, 10*time.Millisecond, "%s has no snapshot", typ)
	return view, leave
}

const (
	helmList = "helm.release.health"
	helmOpen = "helm.release.live"
)

func helmServer(t *testing.T) *kubetest.Server {
	server := kubetest.New(t)
	for _, kind := range []struct {
		apiVersion, kind, resource string
		namespaced                 bool
	}{
		{"v1", "Pod", "pods", true},
		{"v1", "Secret", "secrets", true},
		{"v1", "ConfigMap", "configmaps", true},
		{"v1", "Service", "services", true},
		{"v1", "Namespace", "namespaces", false},
		{"apps/v1", "Deployment", "deployments", true},
		{"apps/v1", "ReplicaSet", "replicasets", true},
		{"apps/v1", "StatefulSet", "statefulsets", true},
		{"apps/v1", "DaemonSet", "daemonsets", true},
		{"batch/v1", "Job", "jobs", true},
		{"discovery.k8s.io/v1", "EndpointSlice", "endpointslices", true},
		{"networking.k8s.io/v1", "Ingress", "ingresses", true},
		{"policy/v1", "PodDisruptionBudget", "poddisruptionbudgets", true},
		{"autoscaling/v2", "HorizontalPodAutoscaler", "horizontalpodautoscalers", true},
	} {
		server.Serve(kind.apiVersion, kind.kind, kind.resource, kind.namespaced)
	}
	server.Object("/api/v1/namespaces/kube-system", map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "kube-system", "uid": "cluster"}})
	return server
}

func helmManifest(name string) string {
	return "---\n# Source: web/templates/deployment.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: " + name + "\n" +
		"---\n# Source: web/templates/service.yaml\napiVersion: v1\nkind: Service\nmetadata:\n  name: " + name + "\n"
}

func helmObject(kind, apiVersion, namespace, name string, more map[string]any) map[string]any {
	out := map[string]any{"apiVersion": apiVersion, "kind": kind, "metadata": map[string]any{
		"name": name, "namespace": namespace, "uid": strings.ToLower(kind) + "-" + namespace + "-" + name, "generation": 1, "creationTimestamp": "2026-12-23T19:01:10Z",
		"annotations": map[string]any{"meta.helm.sh/release-name": name, "meta.helm.sh/release-namespace": namespace},
	}}
	maps.Copy(out, more)
	return out
}

func helmOwned(object map[string]any, owner string) map[string]any {
	metadata := object["metadata"].(map[string]any)
	metadata["ownerReferences"] = []any{map[string]any{"uid": owner, "controller": true, "kind": "Owner", "apiVersion": "v1", "name": "owner"}}
	metadata["annotations"] = map[string]any{"deployment.kubernetes.io/revision": "1"}
	return object
}

func putHelmDeployment(server *kubetest.Server, namespace, name string, ready int, conditions ...any) {
	server.Object("/apis/apps/v1/namespaces/"+namespace+"/deployments/"+name, helmObject("Deployment", "apps/v1", namespace, name, map[string]any{
		"spec":   map[string]any{"replicas": 1},
		"status": map[string]any{"observedGeneration": 1, "readyReplicas": ready, "updatedReplicas": 1, "unavailableReplicas": 1 - ready, "conditions": conditions},
	}))
}

func putBrokenHelmPod(server *kubetest.Server, namespace, name string) {
	set := helmOwned(helmObject("ReplicaSet", "apps/v1", namespace, name+"-1", map[string]any{"spec": map[string]any{"replicas": 1}, "status": map[string]any{}}), "deployment-"+namespace+"-"+name)
	server.Object("/apis/apps/v1/namespaces/"+namespace+"/replicasets/"+name+"-1", set)
	pod := helmOwned(helmObject("Pod", "v1", namespace, name+"-1-a", map[string]any{
		"spec": map[string]any{"containers": []any{map[string]any{"name": "web", "image": "registry.invalid/missing:1", "env": []any{map[string]any{"name": "PASSWORD", "value": "hunter2"}}}}},
		"status": map[string]any{
			"phase":      "Pending",
			"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "ContainersNotReady", "lastTransitionTime": "2026-12-23T19:01:12Z"}},
			"containerStatuses": []any{map[string]any{"name": "web", "ready": false, "restartCount": 0, "state": map[string]any{"waiting": map[string]any{
				"reason": "ImagePullBackOff", "message": `Back-off pulling image "registry.invalid/missing:1": dial tcp: lookup registry.invalid: no such host, token=hunter2`,
			}}}},
		},
	}), "replicaset-"+namespace+"-"+name+"-1")
	server.Object("/api/v1/namespaces/"+namespace+"/pods/"+name+"-1-a", pod)
}

// None of these types may be listed or watched again when another page holds it.
func requireNoRead(t *testing.T, counts map[string]int, resources ...string) {
	t.Helper()
	for _, resource := range resources {
		require.Zero(t, counts["list "+resource]+counts["watch "+resource], "%s is held already: %v", resource, counts)
	}
}

func TestHelmAddsNoReadOfATypeThatAnotherPageHolds(t *testing.T) {
	const releases, deployments = 1000, 1500
	server := helmServer(t)
	for i := range deployments {
		namespace, name := fmt.Sprintf("team-%d", i%10), fmt.Sprintf("app-%04d", i)
		putHelmDeployment(server, namespace, name, 1)
		if i < releases {
			server.Put(helmtest.Release(namespace, name, 1, "superseded", nil), helmtest.Release(namespace, name, 2, "deployed", map[string]any{"manifest": helmManifest(name)}))
		}
	}
	putHelmDeployment(server, "team-7", "app-0007", 0, map[string]any{"type": "Progressing", "status": "False", "reason": "ProgressDeadlineExceeded"})
	putBrokenHelmPod(server, "team-7", "app-0007")
	front := newCountingFront(t, server.URL, nil)
	f := startHelmFixture(t, front.url)
	front.settled(t)

	f.open(t, "k8s:apps/deployments", "", "")
	f.open(t, "k8s:/pods", "", "")
	t.Logf("Deployments and Pods:  %v", front.settled(t))

	list, _ := f.open(t, helm.ReleaseType, helmList, "")
	require.Eventually(t, func() bool {
		return list.says("team-7/app-0007") == "degraded! 0/1 ImagePullBackOff" && list.says("team-9/app-0999") == "ready 1/1"
	}, 60*time.Second, 50*time.Millisecond, "%s", list.says("team-7/app-0007"))
	counts := front.settled(t)
	t.Logf("and the Helm list:     %v", counts)
	requireNoRead(t, counts, "deployments", "pods", "statefulsets", "daemonsets", "jobs")
	require.LessOrEqual(t, counts["list secrets"], 4+40+2, "2,000 records by metadata, and 1,000 payloads in pages")
	require.Equal(t, 1, counts["watch secrets"])

	one, _ := f.open(t, helm.ReleaseType, helmOpen, "team-7/app-0007")
	require.Equal(t, "degraded! 0/1 ImagePullBackOff", one.says("team-7/app-0007"))
	counts = front.settled(t)
	t.Logf("and one open release:  %v", counts)
	requireNoRead(t, counts, "deployments", "pods", "replicasets")

	putHelmDeployment(server, "team-7", "app-0007", 1)
	server.Object("/api/v1/namespaces/team-7/pods/app-0007-1-a", nil)
	require.Eventually(t, func() bool {
		return list.says("team-7/app-0007") == "ready 1/1" && one.says("team-7/app-0007") == "ready 1/1"
	}, 20*time.Second, 20*time.Millisecond)
	counts = front.settled(t)
	t.Logf("and one rollout:       %v", counts)
	require.Empty(t, counts)

	require.NotContains(t, fmt.Sprint(list.row("team-7/app-0007"), one.row("team-7/app-0007")), "hunter2")
}

// Every object of the release can be read, and only what its Pods belong to cannot. The refusal is inside a workload then, and the page has to hear of it to ask again.
func TestARightToSeeReplicaSetsThatCameBackIsSeenAtTheNextOpening(t *testing.T) {
	server := helmServer(t)
	server.Put(helmtest.Release("shop", "web", 1, "deployed", map[string]any{"manifest": helmManifest("web")}))
	putHelmDeployment(server, "shop", "web", 0)
	putBrokenHelmPod(server, "shop", "web")
	var allowed atomic.Bool
	server.Deny = func(request string) bool { return !allowed.Load() && strings.Contains(request, "replicasets") }
	f := startHelmFixture(t, server.URL)
	const cause = "ImagePullBackOff"
	page, _ := f.open(t, helm.ReleaseType, helmOpen, "shop/web")
	require.NotContains(t, page.says("shop/web"), cause)
	require.NotEmpty(t, page.row("shop/web")["refusedAt"].String, "the page hears of no refusal, and asks nothing when it opens")

	allowed.Store(true)
	time.Sleep(1100 * time.Millisecond) // Nothing is asked for again within a second.
	require.NotContains(t, page.says("shop/web"), cause)
	target := resourcev2.ReadTarget{Route: f.route, Provider: f.catalog.Provider, Authority: "host", Type: helm.ReleaseType, Representation: "helm.release.detail", Scope: resourcev2.QueryScope{
		{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &[]string{"shop"}}, {Dimension: "name", Match: resourcev2.ScopeOneOf, Values: &[]string{"web"}},
	}}
	_, err := f.provider.Enumerate(f.ctx, resourcev2.EnumerateRequest{Target: target})
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		return strings.Contains(page.says("shop/web"), cause) && page.row("shop/web")["refusedAt"].Kind == ""
	}, 20*time.Second, 10*time.Millisecond, "%s", page.says("shop/web"))
}

func TestHelmReadsItsRecordsFromAnOpenSecretsPage(t *testing.T) {
	server := helmServer(t)
	server.Put(helmtest.Release("shop", "web", 1, "superseded", map[string]any{"manifest": helmManifest("web")}), helmtest.Release("shop", "web", 2, "deployed", map[string]any{"manifest": helmManifest("web")}))
	front := newCountingFront(t, server.URL, nil)
	f := startHelmFixture(t, front.url)
	_, leave := f.open(t, "k8s:/secrets", "", "")
	front.settled(t)

	list, _ := f.open(t, helm.ReleaseType, "helm.release", "")
	detail, _ := f.open(t, helm.ReleaseType, "helm.release.detail", "shop/web")
	require.Eventually(t, func() bool { return list.row("shop/web")["payload"].String == "read" }, 10*time.Second, 10*time.Millisecond)
	require.Len(t, detail.row("shop/web")["history"].List, 2)
	server.Put(helmtest.Release("shop", "web", 3, "deployed", map[string]any{"manifest": helmManifest("web")}))
	require.Eventually(t, func() bool {
		return list.row("shop/web")["revision"].Int == "3" && detail.row("shop/web")["revision"].Int == "3"
	}, 10*time.Second, 10*time.Millisecond)
	require.Equal(t, map[string]int{"list configmaps": 1}, front.settled(t), "the Secrets are held, and the records are in them. One look tells that ConfigMaps hold none")

	// The page closes. Helm keeps only what it needs, and misses nothing.
	leave()
	require.Eventually(t, func() bool { return front.settled(t)["watch secrets"] == 1 }, 10*time.Second, 10*time.Millisecond)
	server.Put(helmtest.Release("shop", "web", 4, "deployed", nil))
	require.Eventually(t, func() bool { return list.row("shop/web")["revision"].Int == "4" }, 10*time.Second, 10*time.Millisecond)
}

func TestHelmReleasesKeepTheirKeyFactsAndLinks(t *testing.T) {
	server := helmServer(t)
	server.Put(helmtest.Release("shop", "web", 1, "deployed", map[string]any{"manifest": helmManifest("web"), "chart": map[string]any{"metadata": map[string]any{"name": "web", "version": "1.2.3"}}}))
	f := startHelmFixture(t, server.URL)
	registered := 0
	for _, typ := range f.catalog.Types {
		if typ.Type == helm.ReleaseType {
			registered++
			require.Equal(t, []resourcev2.Dimension{{Name: "namespace"}}, typ.IdentityDimensions)
			require.Equal(t, []string{resourcev2.LinkRelationMemberOf}, typ.Links)
		}
	}
	require.Equal(t, 1, registered)
	actions, err := f.provider.GetActions(f.ctx, f.route, helm.ReleaseType)
	require.NoError(t, err)
	for _, action := range actions {
		require.False(t, action.AgentEligible(), action.ID)
	}

	list, _ := f.open(t, helm.ReleaseType, "", "")
	require.Eventually(t, func() bool { return list.row("shop/web")["payload"].String == "read" }, 10*time.Second, 10*time.Millisecond)
	list.mu.Lock()
	row := list.rows["shop/web"]
	list.mu.Unlock()
	require.NotNil(t, row.Derived)
	require.Equal(t, "web", *row.Derived.Facts["chart"].String)
	require.Len(t, row.Derived.Links, 2, "the Deployment and the Service")
}

// A person who may list Secrets and Deployments and nothing else hears which part nobody could look at.
func TestHelmHealthSaysWhatIsRefused(t *testing.T) {
	server := helmServer(t)
	server.Put(helmtest.Release("shop", "web", 1, "deployed", map[string]any{"manifest": helmManifest("web")}))
	server.Put(helmtest.Release("shop", "db", 1, "deployed", map[string]any{"manifest": "apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\n"}))
	putHelmDeployment(server, "shop", "web", 0)
	server.Deny = func(request string) bool {
		return strings.Contains(request, "statefulsets") || strings.Contains(request, "pods")
	}
	f := startHelmFixture(t, server.URL)
	list, _ := f.open(t, helm.ReleaseType, helmList, "")
	t.Cleanup(func() {
		t.Logf("%s, %s, %+v", list.says("shop/db"), list.says("shop/web"), list.row("shop/web")["health"].Map["pods"])
	})
	require.Eventually(t, func() bool {
		return list.says("shop/db") == "denied list and watch statefulsets.apps" && list.says("shop/web") == "degraded 0/1" &&
			list.row("shop/web")["health"].Map["pods"].Map["needs"].String == "list and watch pods in shop"
	}, 10*time.Second, 10*time.Millisecond)
}

// This test uses an explicitly provided disposable kind cluster only, and changes nothing in it.
// HELM_TEST_ROLLOUT names a release, namespace/name, that somebody changes while the test runs.
func TestHelmRequestsOfAKindCluster(t *testing.T) {
	path := os.Getenv("HELM_TEST_KUBECONFIG")
	if path == "" {
		t.Skip("set HELM_TEST_KUBECONFIG to the isolated kind kubeconfig")
	}
	raw, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(raw.CurrentContext, "kind-"), "expected a kind context")
	config, err := clientcmd.BuildConfigFromFlags("", path)
	require.NoError(t, err)
	transport, err := rest.TransportFor(config)
	require.NoError(t, err)
	front := newCountingFront(t, config.Host, transport)
	f := startHelmFixture(t, front.url)
	front.settled(t)

	f.open(t, "k8s:apps/deployments", "", "")
	f.open(t, "k8s:/pods", "", "")
	t.Logf("Deployments and Pods:  %v", front.settled(t))
	list, _ := f.open(t, helm.ReleaseType, helmList, "")
	require.Eventually(t, func() bool { return list.says("shop/pull-broken") == "degraded! 0/1 ImagePullBackOff" }, 30*time.Second, 100*time.Millisecond, "%s", list.says("shop/pull-broken"))
	counts := front.settled(t)
	t.Logf("and the Helm list:     %v", counts)
	requireNoRead(t, counts, "deployments", "pods")
	require.NotEqual(t, "ready 1/1", list.says("shop/checkout"))
	list.mu.Lock()
	keys := slices.Sorted(maps.Keys(list.rows))
	list.mu.Unlock()
	for _, key := range keys {
		t.Logf("  %-60s %s", key, list.says(key))
	}
	one, _ := f.open(t, helm.ReleaseType, helmOpen, "shop/checkout")
	counts = front.settled(t)
	t.Logf("and one open release:  %v", counts)
	requireNoRead(t, counts, "deployments", "pods")
	for _, sample := range []struct {
		view *helmView
		key  string
	}{{list, "shop/pull-broken"}, {list, "shop/checkout"}, {one, "shop/checkout"}} {
		native, err := resourcev2.NativeFromValue(resourcev2.Value{Kind: "map", Map: sample.view.row(sample.key)})
		require.NoError(t, err)
		t.Logf("%s", mustJSON(t, native))
	}
	if key := os.Getenv("HELM_TEST_ROLLOUT"); key != "" {
		before := list.row(key)["revision"].Int
		t.Logf("waiting for a rollout of %s", key)
		require.Eventually(t, func() bool { return list.row(key)["revision"].Int != before && list.says(key) == "ready 1/1" }, 100*time.Second, 50*time.Millisecond)
		t.Logf("and one rollout:       %v", front.settled(t))
	}
}

// A host keeps the page of every release open that a person visited.
func TestVisitedReleasesKeepFewWatches(t *testing.T) {
	const visited, follows = 8, 4 // Package helmreleases opens 30.
	server := helmServer(t)
	for i := range visited {
		namespace := fmt.Sprintf("team-%02d", i)
		server.Put(helmtest.Release(namespace, "web", 1, "deployed", map[string]any{"manifest": helmManifest("web")}))
		putHelmDeployment(server, namespace, "web", 1)
	}
	f := startHelmFixture(t, server.URL)
	f.open(t, "k8s:apps/deployments", "", "")
	f.open(t, "k8s:/pods", "", "")
	time.Sleep(time.Second)
	base := server.Watches()
	for i := range visited {
		f.open(t, helm.ReleaseType, helmOpen, fmt.Sprintf("team-%02d/web", i))
	}
	// ReplicaSets, Services, EndpointSlices, Ingresses, budgets and autoscalers, and for each release its records.
	want := visited + 6*follows
	require.Eventually(t, func() bool { return server.Watches()-base == want }, 20*time.Second, 20*time.Millisecond, "%d watches, want %d", server.Watches()-base, want)
}

func TestAWidePageTakesTheNarrowWatchesOver(t *testing.T) {
	server := helmServer(t)
	for i := range 3 {
		namespace := fmt.Sprintf("team-%d", i)
		server.Put(helmtest.Release(namespace, "web", 1, "deployed", map[string]any{"manifest": helmManifest("web")}))
		putHelmDeployment(server, namespace, "web", 0)
		putBrokenHelmPod(server, namespace, "web")
	}
	f := startHelmFixture(t, server.URL)
	view, _ := f.open(t, helm.ReleaseType, helmList, "")
	broken := func() bool {
		for i := range 3 {
			if !strings.Contains(view.says(fmt.Sprintf("team-%d/web", i)), "ImagePullBackOff") {
				return false
			}
		}
		return true
	}
	require.Eventually(t, broken, 20*time.Second, 10*time.Millisecond)
	time.Sleep(500 * time.Millisecond)
	before := server.Watches()
	f.open(t, "k8s:/pods", "", "")
	f.open(t, "k8s:apps/replicasets", "", "")
	flickered := false
	require.Eventually(t, func() bool {
		flickered = flickered || !broken()
		return server.Watches() == before+2-6 // Two wide watches for three narrow ones of each kind.
	}, 20*time.Second, 5*time.Millisecond, "%d watches, %d before", server.Watches(), before)
	require.False(t, flickered, "a row lost what it knew")
	// The wide watch feeds the list now.
	server.Object("/api/v1/namespaces/team-1/pods/web-1-a", nil)
	putHelmDeployment(server, "team-1", "web", 1)
	require.Eventually(t, func() bool { return view.says("team-1/web") == "ready 1/1" }, 10*time.Second, 10*time.Millisecond)
}

func TestAKindThatMayNotBeWatchedIsNotToldAsLive(t *testing.T) {
	server := helmServer(t)
	server.Deny = func(words string) bool { return strings.HasPrefix(words, "watch deployments") }
	server.Put(helmtest.Release("team", "web", 1, "deployed", map[string]any{"manifest": helmManifest("web")}))
	putHelmDeployment(server, "team", "web", 1)
	f := startHelmFixture(t, server.URL)
	view, _ := f.open(t, helm.ReleaseType, helmList, "")
	require.Eventually(t, func() bool { return view.says("team/web") == "denied list and watch deployments.apps" }, 20*time.Second, 10*time.Millisecond, "%s", view.says("team/web"))
	// Nobody goes on asking: the source of the kind has no reader any more.
	client := f.client(t)
	require.Eventually(t, func() bool {
		return !client.Holds("", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"})
	}, 10*time.Second, 10*time.Millisecond)
	server.Requests()
	time.Sleep(1200 * time.Millisecond) // client-go lists again after at most 1.2 s.
	counts, _ := server.Requests()
	require.Zero(t, counts["list deployments"]+counts["watch deployments"], "%v", counts)
}

// Helm is set to Secrets, and this release was installed with HELM_DRIVER=configmap. What acts on it has to find it.
func TestActionsUseTheStorageThatHoldsTheRelease(t *testing.T) {
	server := helmServer(t)
	secret := helmtest.Release("shop", "web", 3, "deployed", map[string]any{"config": map[string]any{"replicas": 2, "password": "hunter2"}, "manifest": helmManifest("web")})
	labels := map[string]any{}
	for name, value := range secret.Labels {
		labels[name] = value
	}
	server.Object("/api/v1/namespaces/shop/configmaps/"+secret.Name, map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": secret.Name, "uid": "in-a-configmap", "labels": labels}, "data": map[string]any{"release": string(secret.Data["release"])},
	})
	// Another release of that name, that nobody asks about.
	server.Put(helmtest.Release("other", "web", 9, "deployed", nil))
	f := startHelmFixture(t, server.URL)
	list, _ := f.open(t, helm.ReleaseType, "helm.release.index", "")
	list.mu.Lock()
	row := list.rows["shop/web"]
	list.mu.Unlock()
	require.Equal(t, "configmap", row.Record.Body.Map["storage"].String)
	require.NotNil(t, row.Record.SourceRevision)
	for action, input := range map[string]map[string]any{
		"get-values": {"all": false, "expectedSourceRevision": *row.Record.SourceRevision}, "get-manifest": {}, "get-history": {},
	} {
		value, err := resourcev2.ValueFromNative(input)
		require.NoError(t, err)
		answer, err := f.provider.Action(f.ctx, resourcev2.ActionRequest{Route: f.route, Reference: row.Record.Reference, Action: action, Input: value})
		require.NoError(t, err, action)
		native, err := resourcev2.NativeFromValue(answer)
		require.NoError(t, err)
		require.NotContains(t, mustJSON(t, native), "hunter2")
		require.Contains(t, mustJSON(t, native), `"success":true`)
	}
}
