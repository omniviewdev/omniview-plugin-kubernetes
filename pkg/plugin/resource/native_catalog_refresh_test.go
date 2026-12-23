package resource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// refreshHTTPFixture serves actual discovery documents, not FakeDiscovery's
// preassembled response. OpenAPI is unavailable unless a test installs it.
type refreshHTTPFixture struct {
	mu        sync.Mutex
	documents map[string]string
	requests  map[string]int
	fail      string
	url       string
	hook      func(http.ResponseWriter, *http.Request) bool
	// down holds the paths that answer 503 for as long as they are in it (setDown); a hook is not needed for the common case and cannot be replaced by another helper.
	down map[string]bool
	// slow holds the paths that answer late, or never (setSlow); waiting and peakWaiting count the requests inside that wait, now and at most. released ends every wait when the
	// test does, so that the server can close.
	slow                 map[string]time.Duration
	waiting, peakWaiting int
	released             chan struct{}
}

func newRefreshHTTPFixture(t *testing.T) (*refreshHTTPFixture, *clients.ClientSet) {
	t.Helper()
	f := &refreshHTTPFixture{documents: map[string]string{}, requests: map[string]int{}, released: make(chan struct{})}
	f.setVersions(t, "v1", "v2")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.requests[r.URL.Path]++
		body, ok := f.documents[r.URL.Path]
		fail, hook, down := f.fail, f.hook, f.down[r.URL.Path]
		delay, slow := f.slow[r.URL.Path]
		f.mu.Unlock()
		if down {
			respondUnavailable(w, r)
			return
		}
		if slow && !f.holdRequest(r.Context(), delay) {
			return // the client gave up, or the test ended
		}
		if hook != nil && hook(w, r) {
			return
		}
		if r.URL.Path == fail {
			http.Error(w, "discovery unavailable", http.StatusServiceUnavailable)
			return
		}
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(f.released) }) // runs first: a request that is still waiting must not keep the server from closing
	f.url = server.URL
	d, err := discovery.NewDiscoveryClientForConfig(&rest.Config{Host: server.URL})
	require.NoError(t, err)
	return f, &clients.ClientSet{DiscoveryClient: d, KubeClient: k8sfake.NewClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system", UID: types.UID("http-cluster-uid")}})}
}

func (f *refreshHTTPFixture) setVersions(t *testing.T, versions ...string) {
	t.Helper()
	encode := func(value any) string { data, err := json.Marshal(value); require.NoError(t, err); return string(data) }
	group := metav1.APIGroup{Name: "refresh.example"}
	documents := map[string]string{
		"/api":    encode(metav1.APIVersions{Versions: []string{"v1"}}),
		"/api/v1": encode(metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}}}}),
	}
	for _, version := range versions {
		gv := "refresh.example/" + version
		group.Versions = append(group.Versions, metav1.GroupVersionForDiscovery{GroupVersion: gv, Version: version})
		documents["/apis/"+gv] = encode(metav1.APIResourceList{GroupVersion: gv, APIResources: []metav1.APIResource{{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}}}})
	}
	if len(group.Versions) != 0 {
		group.PreferredVersion = group.Versions[0]
	}
	documents["/apis"] = encode(metav1.APIGroupList{Groups: []metav1.APIGroup{group}})
	f.mu.Lock()
	f.documents = documents
	f.mu.Unlock()
}

func (f *refreshHTTPFixture) count(path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	if path != "" {
		return f.requests[path]
	}
	total := 0
	for _, count := range f.requests {
		total += count
	}
	return total
}

func refreshTestProvider() *kubernetesProvider {
	p := &kubernetesProvider{Controller: new(resourcev2.Controller[clients.ClientSet]), catalogs: map[string]*nativeCatalogSnapshot{}, logger: zap.NewNop().Sugar(), connections: &kubeConnectionProvider{}, helmTypes: helm.HelmResourceTypes()}
	p.helmAncillary = helm.NewHelmAncillary(p.logger, p.nativeKinds)
	return p
}

func refreshTestContext(id string) (context.Context, sdktypes.Connection) {
	connection := sdktypes.Connection{ID: id}
	return resourcev2.WithSession(context.Background(), resourcev2.Session{Connection: &connection}), connection
}

func expireRefresh(p *kubernetesProvider, id string) {
	p.mu.Lock()
	p.catalogs[id].nextRefresh = time.Now().Add(-time.Second)
	p.mu.Unlock()
}

type refreshTimeoutSettings struct {
	settings.Provider
	read func() (any, error)
}

func (p refreshTimeoutSettings) GetSettingValue(string) (any, error) { return p.read() }

type refreshWaitContext struct {
	context.Context
	entered chan struct{}
	once    sync.Once
}

func (c *refreshWaitContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.entered) })
	return c.Context.Done()
}

func TestNativeRefreshSettingsFailureIsSharedAndCached(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	p := refreshTestProvider()
	ctx, connection := refreshTestContext("settings-cluster")
	require.NoError(t, p.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
	before := f.count("")
	entered, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	reads := 0
	configured := resourcev2.WithSession(ctx, resourcev2.Session{
		Connection: &connection,
		PluginConfig: refreshTimeoutSettings{read: func() (any, error) {
			reads++
			close(entered)
			<-release
			return nil, errors.New("settings unavailable")
		}},
	})
	require.NoError(t, p.refreshNativeCatalog(configured, connection.ID, client), "cached success must not read settings")
	require.Zero(t, reads)
	expireRefresh(p, connection.ID)
	owner := make(chan error, 1)
	go func() { owner <- p.refreshNativeCatalog(configured, connection.ID, client) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("owned refresh did not read settings")
	}
	waitCtx := &refreshWaitContext{Context: configured, entered: make(chan struct{})}
	waiter := make(chan error, 1)
	go func() { waiter <- p.refreshNativeCatalog(waitCtx, connection.ID, client) }()
	select {
	case <-waitCtx.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("concurrent caller did not join owned refresh")
	}
	unblock()
	var ownerErr error
	select {
	case ownerErr = <-owner:
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(ownerErr))
	case <-time.After(5 * time.Second):
		t.Fatal("settings failure did not finish owned refresh")
	}
	select {
	case err := <-waiter:
		require.Same(t, ownerErr, err, "waiter must receive shared settings failure")
	case <-time.After(5 * time.Second):
		t.Fatal("settings failure did not release waiter")
	}
	require.Same(t, ownerErr, p.refreshNativeCatalog(ctx, connection.ID, client), "cached failure must remain visible without a new settings lookup")
	require.Equal(t, 1, reads)
	require.Equal(t, before, f.count(""), "settings failure must not start discovery")
}

func TestNativeHTTPRefreshObservesServedVersionsOnlyWhenEligible(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	p := refreshTestProvider()
	ctx, connection := refreshTestContext("cluster-a")
	require.NoError(t, p.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
	original := p.catalogs[connection.ID]
	ids := []string{}
	for _, rep := range original.bindings["k8s:refresh.example/widgets"].Descriptor.Representations {
		ids = append(ids, rep.ID)
	}
	require.ElementsMatch(t, []string{"kubernetes.object.v1/refresh.example/v1", "kubernetes.model.v1/refresh.example/v1", "kubernetes.object.v1/refresh.example/v2", "kubernetes.model.v1/refresh.example/v2"}, ids)
	require.WithinDuration(t, time.Now().Add(30*time.Second), original.nextRefresh, 2*time.Second)
	before := f.count("")
	f.setVersions(t, "v2", "v3")
	f.mu.Lock()
	f.documents["/apis/refresh.example/v3"] = `{"groupVersion":"refresh.example/v3","resources":[{"name":"widgets","kind":"Widget","namespaced":true,"verbs":["get","list"]},{"name":"gadgets","kind":"Gadget","verbs":["get","list"]}]}`
	f.mu.Unlock()
	require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
	require.Equal(t, before, f.count(""), "ineligible refresh must make no HTTP request")
	require.Same(t, original, p.catalogs[connection.ID])
	require.NotContains(t, original.bindings, "k8s:refresh.example/gadgets")
	expireRefresh(p, connection.ID)
	require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
	updated := p.catalogs[connection.ID]
	require.NotSame(t, original, updated)
	require.Contains(t, updated.bindings, "k8s:refresh.example/gadgets")
	ids = nil
	for _, rep := range updated.bindings["k8s:refresh.example/widgets"].Descriptor.Representations {
		ids = append(ids, rep.ID)
	}
	require.ElementsMatch(t, []string{"kubernetes.object.v1/refresh.example/v2", "kubernetes.model.v1/refresh.example/v2", "kubernetes.object.v1/refresh.example/v3", "kubernetes.model.v1/refresh.example/v3"}, ids)
	openAPI := f.count("/openapi/v3/apis/refresh.example/v2")
	expireRefresh(p, connection.ID)
	require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
	require.Same(t, updated, p.catalogs[connection.ID], "unchanged support must reuse snapshot")
	require.Equal(t, updated.catalog.Revision, p.catalogs[connection.ID].catalog.Revision)
	require.Equal(t, openAPI, f.count("/openapi/v3/apis/refresh.example/v2"), "discovery refresh must not acquire optional schemas")
}

// An open source is checked against the catalog a refresh installed, and only then: one whose type is still served goes on, and one whose type is gone ends.
func TestNativeRefreshEndsAnOpenSourceWhoseTypeIsGone(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	serve := func(resources string) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.documents["/apis/refresh.example/v1"] = `{"groupVersion":"refresh.example/v1","resources":[` + resources + `]}`
	}
	const widgets = `{"name":"widgets","kind":"Widget","namespaced":true,"verbs":["get","list","watch"]}`
	const gadgets = `{"name":"gadgets","kind":"Gadget","verbs":["get","list"]}`
	f.setVersions(t, "v1")
	serve(widgets)
	p := refreshTestProvider()
	session, connection := refreshTestContext("gone")
	change, emitted := make(chan struct{}), make(chan struct{})
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		DynamicSources: true,
		Catalog:        p.catalog,
		ResolveRegistration: func(ctx context.Context, route resourcev2.AccessRoute, token string) (resourcev2.Registration[clients.ClientSet], error) {
			registration, err := p.registration(ctx, route, token)
			if registration.Source != nil {
				registration.Source = func(ctx context.Context, _ *clients.ClientSet, _ resourcev2.SourceRequest, emitter resourcev2.SourceEmitter) error {
					for {
						select {
						case <-change:
						case <-ctx.Done():
							return ctx.Err()
						}
						if err := emitter.Changes(ctx, []resourcev2.SourceChange{}, nil); err != nil {
							return err
						}
						select {
						case emitted <- struct{}{}:
						case <-ctx.Done():
							return ctx.Err()
						}
					}
				}
			}
			return registration, err
		},
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]sdktypes.Connection, error) { return []sdktypes.Connection{connection}, nil },
			CreateClient:    func(context.Context, sdktypes.Connection) (*clients.ClientSet, error) { return client, nil },
			DestroyClient:   p.connections.DestroyClient,
			OnStart:         p.startNativeConnection,
		},
	})
	require.NoError(t, err)
	p.Controller = controller
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(t.Context())
	require.NoError(t, err)
	_, err = controller.StartConnection(t.Context(), connection.ID)
	require.NoError(t, err)
	t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })

	const token = "k8s:refresh.example/widgets"
	snapshot, route := p.catalogs[connection.ID], resourcev2.AccessRoute{Connection: connection.ID}
	descriptor := snapshot.bindings[token].Descriptor
	target := nameTarget(snapshot, token, resourcev2.QueryScope{inNamespace("shop"), {Dimension: "name", Match: resourcev2.ScopeAny}})
	target.Route = route
	catalog, err := controller.Catalog(t.Context(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	ctx := resourcev2.WithCatalogRevisionForRoute(t.Context(), "kubernetes", route, catalog.Revision)
	emitter, ended := &pointEmitter{}, make(chan error, 1)
	go func() {
		ended <- controller.OpenSource(ctx, resourcev2.SourceOpenRequest{
			SessionID: "session", Generation: "generation", Target: target, Mode: resourcev2.SourceModeSnapshotAndUpdates,
			Acquisition: resourcev2.SourceAcquisition{Kind: resourcev2.SourceAcquisitionEnumerate},
			Limits:      resourcev2.SourceLimits{MaxFrameBytes: resourcev2.MaxSourceFrameBytes, MaxBatchItems: 16},
			Binding:     resourcev2.RepresentationBinding{Representation: descriptor.Representations[0]},
		}, emitter)
	}()
	trigger := func() {
		t.Helper()
		select {
		case change <- struct{}{}:
		case err := <-ended:
			t.Fatalf("the source ended: %v", err)
		}
	}
	// An emission is over before the catalog changes under it: the source says when its frame was taken.
	emit := func() {
		t.Helper()
		trigger()
		select {
		case <-emitted:
		case err := <-ended:
			t.Fatalf("the source ended: %v", err)
		}
	}
	refresh := func() {
		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(session, connection.ID, client))
	}
	emit()
	serve(widgets + "," + gadgets)
	refresh()
	require.NotSame(t, snapshot, p.catalogs[connection.ID])
	emit()
	serve(gadgets)
	refresh()
	// The type is gone: the emission this asks for is the one that ends the source.
	trigger()
	select {
	case err := <-ended:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("the source of a type that is gone did not end")
	}
	require.Equal(t, 2, emitter.changes)
	require.Equal(t, 1, emitter.resets)
}

type changingCatalogAction struct {
	nativeActionHelper
	change func(*sdkaction.Descriptor)
}

func (h *changingCatalogAction) GetActions(ctx context.Context, client *clients.ClientSet) ([]sdkaction.Descriptor, error) {
	actions, err := h.nativeActionHelper.GetActions(ctx, client)
	if err == nil && h.change != nil {
		h.change(&actions[0])
	}
	return actions, err
}

func TestNativeCatalogRefreshTracksActionDescriptorChanges(t *testing.T) {
	_, client := newRefreshHTTPFixture(t)
	p := refreshTestProvider()
	const token = "k8s:/pods"
	p.helpers = nativeSpecializedHelpers(p.logger)
	helper := &changingCatalogAction{nativeActionHelper: p.helpers[token].(nativeActionHelper)}
	p.helpers[token] = helper
	ctx, connection := refreshTestContext("action-catalog")
	require.NoError(t, p.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })

	refresh := func() error {
		expireRefresh(p, connection.ID)
		return p.refreshNativeCatalog(ctx, connection.ID, client)
	}
	original := p.catalogs[connection.ID]
	require.NoError(t, refresh())
	require.Same(t, original, p.catalogs[connection.ID])

	helper.change = func(d *sdkaction.Descriptor) {
		d.Confirmation.Message = "The added container remains until the pod is removed."
	}
	require.NoError(t, refresh())
	changed := p.catalogs[connection.ID]
	require.Equal(t, original.catalog.Types, changed.catalog.Types)
	require.NotEqual(t, original.catalog.Revision, changed.catalog.Revision)
	require.NoError(t, refresh())
	require.Same(t, changed, p.catalogs[connection.ID])

	helper.change = func(d *sdkaction.Descriptor) { d.Confirmation = nil }
	require.Error(t, refresh())
	require.Same(t, changed, p.catalogs[connection.ID])

	helper.change = nil
	require.NoError(t, refresh())
	require.Equal(t, original.catalog.Revision, p.catalogs[connection.ID].catalog.Revision)
}

func TestNativeCatalogObservationDoesNotRefreshOrInheritRefreshErrors(t *testing.T) {
	f, p, route := newSchemaReadinessProvider(t)
	_, err := p.StartConnection(context.Background(), route.Connection)
	require.NoError(t, err)
	original, err := p.Catalog(context.Background(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	expireRefresh(p, route.Connection)
	f.mu.Lock()
	f.fail = "/api"
	f.mu.Unlock()
	before := f.count("")
	observed, err := p.Catalog(context.Background(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	require.Equal(t, original, observed)
	require.Equal(t, before, f.count(""), "default observation must not request eligible discovery")
	_, err = p.Catalog(context.Background(), resourcev2.CatalogRequest{Route: route, Refresh: true})
	require.Error(t, err, "explicit refresh owns discovery failure")
	after := f.count("")
	observed, err = p.Catalog(context.Background(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err, "failed refresh cannot poison an installed valid snapshot")
	require.Equal(t, original, observed)
	require.Equal(t, after, f.count(""))
	require.Zero(t, schemaReadinessOpenAPIRequests(f))
}

func TestNativeHTTPRefreshClustersRemainIndependent(t *testing.T) {
	fa, ca := newRefreshHTTPFixture(t)
	fb, cb := newRefreshHTTPFixture(t)
	p := refreshTestProvider()
	a, ac := refreshTestContext("a")
	b, bc := refreshTestContext("b")
	require.NoError(t, p.startNativeConnection(a, ac, ca))
	require.NoError(t, p.startNativeConnection(b, bc, cb))
	t.Cleanup(func() { p.retireNativeCatalog("a", ca); p.retireNativeCatalog("b", cb) })
	oldB, requestsB := p.catalogs["b"], fb.count("")
	fa.setVersions(t, "v3")
	expireRefresh(p, "a")
	require.NoError(t, p.refreshNativeCatalog(a, "a", ca))
	require.NoError(t, p.refreshNativeCatalog(b, "b", cb))
	require.Same(t, oldB, p.catalogs["b"])
	require.Equal(t, requestsB, fb.count(""))
	require.NotEqual(t, p.catalogs["a"].discoveryRevision, oldB.discoveryRevision)
}

func TestNativeHTTPDiscoveryFailureRetainsCatalogAndError(t *testing.T) {
	for _, path := range []string{"/api", "/apis"} {
		t.Run(path, func(t *testing.T) {
			f, client := newRefreshHTTPFixture(t)
			p := refreshTestProvider()
			ctx, connection := refreshTestContext("cluster")
			require.NoError(t, p.startNativeConnection(ctx, connection, client))
			t.Cleanup(func() { p.retireNativeCatalog("cluster", client) })
			original := p.catalogs["cluster"]
			f.mu.Lock()
			f.fail = path
			f.mu.Unlock()
			expireRefresh(p, "cluster")
			require.Error(t, p.refreshNativeCatalog(ctx, "cluster", client))
			require.Same(t, original, p.catalogs["cluster"])
			before := f.count("")
			require.Error(t, p.refreshNativeCatalog(ctx, "cluster", client))
			require.Equal(t, before, f.count(""))
			f.mu.Lock()
			f.fail = ""
			f.mu.Unlock()
			expireRefresh(p, "cluster")
			require.NoError(t, p.refreshNativeCatalog(ctx, "cluster", client))
		})
	}
}

func TestNativeHTTPDiscoveryCancellationReachesRequest(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	entered, canceled := make(chan struct{}), make(chan struct{})
	f.mu.Lock()
	f.hook = func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/api" {
			return false
		}
		close(entered)
		<-r.Context().Done()
		close(canceled)
		return true
	}
	f.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, _, err := discoverNativeResources(ctx, client.DiscoveryClient); done <- err }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("HTTP discovery did not start")
	}
	cancel()
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("HTTP request did not receive cancellation")
	}
	select {
	case err := <-done:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(5 * time.Second):
		t.Fatal("discovery did not return")
	}
}

func TestNativeHTTPDiscoveryBudgets(t *testing.T) {
	t.Run("served versions", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		versions := make([]string, maxNativeDiscoveryVersions)
		for i := range versions {
			versions[i] = fmt.Sprintf("v%d", i+1)
		}
		f.setVersions(t, versions...)
		_, _, err := discoverNativeResources(context.Background(), client.DiscoveryClient)
		require.ErrorContains(t, err, "served-version budget")
		require.Equal(t, 0, f.count("/api/v1"), "reject excessive versions before fetching resource lists")
	})
	t.Run("document bytes", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		f.mu.Lock()
		f.documents["/api"] = strings.Repeat(" ", maxNativeDiscoveryDocumentBytes+1)
		f.mu.Unlock()
		_, _, err := discoverNativeResources(context.Background(), client.DiscoveryClient)
		require.ErrorContains(t, err, "byte budget")
		require.Equal(t, 0, f.count("/apis"))
	})
	t.Run("aggregate bytes", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		f.setVersions(t, "v1", "v2", "v3", "v4", "v5", "v6")
		f.mu.Lock()
		for path, document := range f.documents {
			if strings.HasPrefix(path, "/apis/refresh.example/") {
				f.documents[path] = document + strings.Repeat(" ", 3<<20)
			}
		}
		f.mu.Unlock()
		_, _, err := discoverNativeResources(context.Background(), client.DiscoveryClient)
		require.ErrorContains(t, err, "byte budget")
	})
}

func TestNativeHTTPRefreshCoalescesAndFencesRetiredPublication(t *testing.T) {
	for _, retire := range []bool{false, true} {
		t.Run(fmt.Sprintf("retire=%t", retire), func(t *testing.T) {
			f, client := newRefreshHTTPFixture(t)
			p := refreshTestProvider()
			ctx, connection := refreshTestContext("cluster")
			require.NoError(t, p.startNativeConnection(ctx, connection, client))
			t.Cleanup(func() { p.retireNativeCatalog("cluster", client) })
			f.setVersions(t, "v3")
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			defer once.Do(func() { close(release) })
			f.mu.Lock()
			f.hook = func(w http.ResponseWriter, r *http.Request) bool {
				if r.URL.Path != "/api" {
					return false
				}
				close(entered)
				select {
				case <-release:
				case <-r.Context().Done():
				}
				return false
			}
			f.mu.Unlock()
			expireRefresh(p, "cluster")
			before := f.count("/api")
			done := make(chan error, 16)
			go func() { done <- p.refreshNativeCatalog(ctx, "cluster", client) }()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("refresh did not reach HTTP")
			}
			for i := 1; i < 16; i++ {
				go func() { done <- p.refreshNativeCatalog(ctx, "cluster", client) }()
			}
			if retire {
				p.retireNativeCatalog("cluster", client)
			}
			once.Do(func() { close(release) })
			for range 16 {
				select {
				case err := <-done:
					if retire {
						require.Error(t, err)
					} else {
						require.NoError(t, err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("refresh caller did not finish")
				}
			}
			require.Equal(t, before+1, f.count("/api"), "callers must share one discovery acquisition")
			if retire {
				require.NotContains(t, p.catalogs, "cluster")
			}
		})
	}
}

// An API group version that does not answer is named, not a reason to declare the whole catalog partial: the host refuses a connection whose catalog is
// not complete, and one broken aggregated API must not keep a user out of a working cluster.
func TestNativeHTTPUnavailableGroupVersionKeepsTheCatalogComplete(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	f.mu.Lock()
	f.fail = "/apis/refresh.example/v2"
	f.mu.Unlock()
	p := refreshTestProvider()
	ctx, connection := refreshTestContext("unavailable")
	require.NoError(t, p.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { p.retireNativeCatalog("unavailable", client) })
	snapshot := p.catalogs["unavailable"]
	require.Equal(t, "complete", snapshot.catalog.Coverage.Kind)
	require.Empty(t, snapshot.catalog.Coverage.Reason)
	require.NoError(t, resourcev2.ValidateCatalog(snapshot.catalog))
	require.Equal(t, []nativeUnavailable{{GroupVersion: "refresh.example/v2", Reason: "unavailable"}}, snapshot.unavailable)
	require.Contains(t, snapshot.bindings, "k8s:/pods")
	require.Contains(t, snapshot.bindings, "k8s:refresh.example/widgets")
	require.Len(t, snapshot.bindings["k8s:refresh.example/widgets"].Descriptor.Representations, 2)
	require.Len(t, snapshot.bindings["k8s:refresh.example/widgets"].Served, 1, "only the version that answered is served")
}

func TestNativeHTTPInitialDiscoveryFailureDoesNotPublishEmptyCatalog(t *testing.T) {
	f, client := newRefreshHTTPFixture(t)
	f.mu.Lock()
	f.fail = "/apis"
	f.mu.Unlock()
	p := refreshTestProvider()
	ctx, connection := refreshTestContext("failed")
	require.Error(t, p.startNativeConnection(ctx, connection, client))
	require.NotContains(t, p.catalogs, connection.ID)
}
