package resource

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/tools/cache"
)

func (f *helmFixture) client(t *testing.T) *clients.ClientSet {
	t.Helper()
	f.provider.mu.RLock()
	defer f.provider.mu.RUnlock()
	for client := range f.provider.helmClients.open {
		return client
	}
	t.Fatal("no release was read")
	return nil
}

// moduleFixture is the plugin's side of the edge on a connection that runs.
func moduleFixture(t *testing.T, server *kubetest.Server) (*helmFixture, *moduleCluster) {
	t.Helper()
	server.Put(helmtest.Release("team", "web", 1, "deployed", nil))
	f := startHelmFixture(t, server.URL)
	_, leave := f.open(t, helm.ReleaseType, "helm.release.index", "")
	leave()
	server.Requests()
	return f, newModuleCluster(f.provider, f.client(t), "lab")
}

// told follows a query and answers its events in words.
func told(t *testing.T, c *moduleCluster, query cluster.Query) (events <-chan string, ended <-chan error) {
	t.Helper()
	words, done := make(chan string, 100), make(chan error, 1)
	ctx, cancel := context.WithCancel(t.Context())
	stopped := make(chan struct{})
	t.Cleanup(func() { cancel(); <-stopped })
	go func() {
		defer close(stopped)
		done <- c.Follow(ctx, query, func(event cluster.Event) error {
			switch {
			case event.Synced:
				words <- "synced"
			case event.Gone != nil:
				words <- "gone " + event.Gone.Namespace + "/" + event.Gone.Name
			default:
				words <- "set " + event.Set.GetNamespace() + "/" + event.Set.GetName()
			}
			return nil
		})
	}()
	return words, done
}

func heard(t *testing.T, events <-chan string, want ...string) {
	t.Helper()
	for _, word := range want {
		select {
		case got := <-events:
			require.Equal(t, word, got)
		case <-time.After(5 * time.Second):
			t.Fatalf("no %s", word)
		}
	}
}

// Of a Secret or a ConfigMap nobody needs more than that it is there, so its contents stay in the cluster.
func TestAModuleReadsNoContentsItHasNoUseFor(t *testing.T) {
	server := helmServer(t)
	for _, kind := range []string{"secrets", "configmaps"} {
		server.Object("/api/v1/namespaces/team/"+kind+"/login", helmObject("Any", "v1", "team", "login", map[string]any{"data": map[string]any{"password": "aHVudGVyMg=="}}))
	}
	putHelmDeployment(server, "team", "web", 1)
	_, c := moduleFixture(t, server)
	for _, kind := range []string{"secrets", "configmaps"} {
		object, err := c.Get(t.Context(), cluster.Ref{Kind: cluster.Kind{Resource: kind}, Namespace: "team", Name: "login"})
		require.NoError(t, err)
		require.Equal(t, "login", object.GetName())
		require.NotContains(t, fmt.Sprint(object.Object), "aHVudGVyMg")
	}
	page, next, err := c.Heads(t.Context(), cluster.Query{Kind: cluster.Kind{Resource: "configmaps"}, Namespace: "team"}, "")
	require.NoError(t, err)
	require.Empty(t, next)
	require.Len(t, page, 1)
	require.Equal(t, "login", page[0].Name)
	workload, err := c.Get(t.Context(), cluster.Ref{Kind: cluster.Kind{Group: "apps", Resource: "deployments"}, Namespace: "team", Name: "web"})
	require.NoError(t, err)
	require.Contains(t, workload.Object, "status")
	// The release index lists and watches Secrets and ConfigMaps by their metadata, and may still be starting, so what it asks is no part of what was looked at.
	// No list or watch may read contents, whenever it starts, and the looks themselves are these and no more.
	counts, _ := server.Requests()
	looks := map[string]int{}
	for request, n := range counts {
		words := strings.Fields(request)
		if (words[0] == "list" || words[0] == "watch") && len(words) > 1 && (words[1] == "secrets" || words[1] == "configmaps") {
			require.Equal(t, "metadata", words[len(words)-1], "%q reads contents", request)
		}
		if strings.Contains(request, "/login") || strings.Contains(request, "deployments") {
			looks[request] = n
		}
	}
	require.Equal(t, map[string]int{"get secrets/login in team metadata": 1, "get configmaps/login in team metadata": 1, "get deployments/web in team": 1}, looks)
}

func TestAFollowOfOneNamespaceHearsNothingOfAnother(t *testing.T) {
	server := helmServer(t)
	putHelmDeployment(server, "team", "web", 1)
	putHelmDeployment(server, "other", "web", 1)
	f, c := moduleFixture(t, server)
	f.open(t, "k8s:apps/deployments", "", "") // The watch of every namespace, which the follow joins.
	events, _ := told(t, c, cluster.Query{Kind: cluster.Kind{Group: "apps", Resource: "deployments"}, Namespace: "team"})
	heard(t, events, "set team/web", "synced")
	putHelmDeployment(server, "other", "web", 0)
	server.Object("/apis/apps/v1/namespaces/team/deployments/web", nil)
	heard(t, events, "gone team/web")
}

func TestAFollowEndsWhenItsClusterStopsAnswering(t *testing.T) {
	server := helmServer(t)
	_, c := moduleFixture(t, server)
	unhealthy := make(chan struct{})
	c.health = func(context.Context, *clients.ClientSet, interface{ LastSyncResourceVersion() string }) (<-chan struct{}, func(), error) {
		return unhealthy, func() {}, nil
	}
	events, ended := told(t, c, cluster.Query{Kind: cluster.Kind{Resource: "pods"}, Namespace: "team"})
	heard(t, events, "synced")
	close(unhealthy)
	select {
	case err := <-ended:
		require.ErrorIs(t, err, errWatchLost)
	case <-time.After(5 * time.Second):
		t.Fatal("the module is not told")
	}
}

// An informer that missed a delete names the object as it last knew it.
func TestAMissedDeleteIsStillADelete(t *testing.T) {
	events := newModuleEvents(cluster.Query{Kind: cluster.Kind{Resource: "pods"}})
	pod := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"namespace": "team", "name": "web"}}}
	events.OnDelete(cache.DeletedFinalStateUnknown{Key: "team/web", Obj: pod})
	require.Equal(t, &cluster.Ref{Kind: cluster.Kind{Resource: "pods"}, Namespace: "team", Name: "web"}, events.take()["team/web"].Gone)
}

func TestAModuleHearsOfAnotherCatalog(t *testing.T) {
	server := helmServer(t)
	f, c := moduleFixture(t, server)
	_, err := c.Resolve(t.Context(), "example.com/v1", "Widget")
	require.ErrorIs(t, err, cluster.ErrNotServed)
	changed := c.Changed()
	server.Serve("example.com/v1", "Widget", "widgets", true)
	expireRefresh(f.provider, "lab")
	session, _ := refreshTestContext("lab")
	require.NoError(t, f.provider.refreshNativeCatalog(session, "lab", c.client))
	select {
	case <-changed:
	case <-time.After(5 * time.Second):
		t.Fatal("the module is not told")
	}
	served, err := c.Resolve(t.Context(), "example.com/v1", "Widget")
	require.NoError(t, err)
	require.Equal(t, cluster.Served{Kind: cluster.Kind{Group: "example.com", Resource: "widgets"}, Namespaced: true}, served)
}

// discard takes a stream and says when its snapshot is there.
type discard struct {
	resourcev2.SourceEmitter
	ready chan struct{}
}

func (discard) Snapshot(context.Context, []resourcev2.SourceObservation) error { return nil }

func (d discard) EndSnapshot(context.Context, resourcev2.SourceCoverage, string) error {
	close(d.ready)
	return nil
}

func (discard) Changes(context.Context, []resourcev2.SourceChange, *resourcev2.SourceCoverage) error {
	return nil
}

func TestReleasesEndWithTheirConnection(t *testing.T) {
	server := helmServer(t)
	f, c := moduleFixture(t, server)
	registrations := f.provider.helmRegistrations()
	releases := registrations[slices.IndexFunc(registrations, func(r resourcev2.Registration[clients.ClientSet]) bool { return r.Type == helm.ReleaseType })]
	before, err := f.provider.helmClient(t.Context(), c.client, f.route)
	require.NoError(t, err)
	stream := discard{ready: make(chan struct{})}
	ended := make(chan error, 1)
	go func() {
		ended <- releases.Source(t.Context(), c.client, resourcev2.SourceRequest{Target: resourcev2.ReadTarget{
			Route: f.route, Provider: f.catalog.Provider, Authority: "host", Type: helm.ReleaseType, Representation: "helm.release",
			Scope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeAny}, {Dimension: "name", Match: resourcev2.ScopeAny}},
		}}, stream)
	}()
	<-stream.ready
	// Helm's records are what the releases follow. The connection's own watches (of API services, of definitions) come up when they will and are not theirs.
	following := func() int { return server.WatchesOf("secrets") + server.WatchesOf("configmaps") }
	require.Eventually(t, func() bool { return following() > 0 }, time.Minute, 5*time.Millisecond, "the releases are not followed")
	c.client.ShutdownInformers()
	// The bounds below only keep a test that fails from hanging: what is awaited comes at once when it comes at all.
	select {
	case err := <-ended:
		require.Error(t, err)
	case <-time.After(time.Minute):
		t.Fatal("the releases are still followed")
	}
	require.Eventually(t, func() bool { return following() == 0 }, time.Minute, 5*time.Millisecond, "a watch of Helm's records outlives the releases")
	require.Eventually(t, func() bool {
		f.provider.helmClients.mu.Lock()
		defer f.provider.helmClients.mu.Unlock()
		return len(f.provider.helmClients.open) == 0
	}, time.Minute, 5*time.Millisecond, "what was read with a login outlives it")
	require.NotNil(t, before)
}

func TestHelmReadsHaveSpansWithoutNames(t *testing.T) {
	exporter := captureSpans(t)
	server := helmServer(t)
	server.Put(helmtest.Release("team", "web", 2, "deployed", map[string]any{"manifest": helmManifest("web")}))
	f, _ := moduleFixture(t, server)
	exporter.Reset()
	f.open(t, helm.ReleaseType, "helm.release", "")
	target := resourcev2.ReadTarget{
		Route: f.route, Provider: f.catalog.Provider, Authority: "host", Type: helm.ReleaseType, Representation: "helm.release",
		Scope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &[]string{"team"}}, {Dimension: "name", Match: resourcev2.ScopeOneOf, Values: &[]string{"web"}}},
	}
	_, err := f.provider.Enumerate(f.ctx, resourcev2.EnumerateRequest{Target: target})
	require.NoError(t, err)
	input, err := resourcev2.ValueFromNative(map[string]any{"from": 1, "to": 2})
	require.NoError(t, err)
	reference := resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: f.catalog.Provider, Authority: "host", Type: helm.ReleaseType, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}, ID: "web"}}
	_, err = f.provider.Action(f.ctx, resourcev2.ActionRequest{Route: f.route, Reference: reference, Action: "helm.release.compare", Input: input})
	require.NoError(t, err)

	found := map[string][]map[string]string{}
	for _, span := range exporter.GetSpans() {
		found[span.Name] = append(found[span.Name], spanAttributes(span))
	}
	lists := found["kubernetes.helm.release.list"]
	require.Len(t, lists, 2)
	require.Equal(t, []string{"1", "false"}, []string{lists[0]["items"], lists[0]["named"]}, "the start of the open list")
	require.Equal(t, []string{"1", "true"}, []string{lists[1]["items"], lists[1]["named"]})
	require.Len(t, found["kubernetes.helm.action"], 1)
	require.Equal(t, "helm.release.compare", found["kubernetes.helm.action"][0]["action"])
	require.NotContains(t, fmt.Sprint(lists), "web")
}

func TestARefusedListIsAnErrorInItsSpan(t *testing.T) {
	exporter := captureSpans(t)
	server := helmServer(t)
	f, c := moduleFixture(t, server)
	exporter.Reset()
	next := observedHelmSource(func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error {
		return errors.New("hunter2")
	})
	require.Error(t, next(f.ctx, c.client, resourcev2.SourceRequest{}, discard{}))
	// The requests of the fixture have spans too, and one of them can end after the reset.
	spans := slices.DeleteFunc(exporter.GetSpans(), func(span tracetest.SpanStub) bool { return span.Name != "kubernetes.helm.release.list" })
	require.Len(t, spans, 1)
	require.Equal(t, "failure", spanAttributes(spans[0])["outcome"])
	require.NotContains(t, fmt.Sprint(spans[0].Attributes, spans[0].Status, spans[0].Events), "hunter2")
}

// The module may not import the login gate, so that both word it alike is asked here.
func TestTheModuleKnowsAPathThatTheLoginGateRefused(t *testing.T) {
	require.Equal(t, kubeauth.PathRefused, cluster.PathRefusedMessage)
	require.True(t, cluster.LoggingIn(&url.Error{Op: "Get", Err: kubeauth.ErrLoggingIn}))
}
