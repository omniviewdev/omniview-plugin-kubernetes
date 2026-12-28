package resource

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

// A page of one object is a point read: the host names the object by its address, and the plugin reads that object alone. The catalog says which
// dimension holds the id (the name, Dimension.SelectsID), the SDK reads a snapshot with the kind's Get, and a follow with its Source (source_point_test.go
// in resourcers). These tests open point reads through the SDK's Controller over the catalog the plugin builds, for built-in and custom kinds.

type pointCase struct {
	token     string
	gvr       schema.GroupVersionResource
	kind      string
	namespace string
	name      string
}

var pointCases = []pointCase{
	{"k8s:/pods", schema.GroupVersionResource{Version: "v1", Resource: "pods"}, "Pod", "checkout", "cart-api"},
	{"k8s:/nodes", schema.GroupVersionResource{Version: "v1", Resource: "nodes"}, "Node", "", "worker-1"},
	{"k8s:sample.example/widgets", schema.GroupVersionResource{Group: "sample.example", Version: "v1", Resource: "widgets"}, "Widget", "checkout", "w-1"},
	{"k8s:sample.example/clusterwidgets", schema.GroupVersionResource{Group: "sample.example", Version: "v1", Resource: "clusterwidgets"}, "ClusterWidget", "", "cw-1"},
}

func (c pointCase) object(name string) *unstructured.Unstructured {
	object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": c.gvr.GroupVersion().String(), "kind": c.kind}}
	object.SetName(name)
	object.SetNamespace(c.namespace)
	object.SetUID(k8stypes.UID(name + "-uid"))
	object.SetResourceVersion("1")
	return object
}

// pointBackend holds, for each case, the object the page names and a neighbour in the same namespace.
func pointBackend() *dynamicfake.FakeDynamicClient {
	kinds := map[schema.GroupVersionResource]string{}
	objects := []runtime.Object{}
	for _, c := range pointCases {
		kinds[c.gvr] = c.kind + "List"
		objects = append(objects, c.object(c.name), c.object(c.name+"-neighbour"))
	}
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds, objects...)
}

// pointController serves the plugin's own catalog (nameCatalog's kinds) through the SDK's Controller, over backend.
func pointController(t *testing.T, backend *dynamicfake.FakeDynamicClient) (*resourcev2.Controller[clients.ClientSet], *nativeCatalogSnapshot) {
	t.Helper()
	provider, snapshot := nameCatalog(t, nativeTestAny())
	provider.catalogs = map[string]*nativeCatalogSnapshot{"route": snapshot}
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{Catalog: provider.catalog, ResolveRegistration: provider.registration, ErrorClassifier: &kubeErrorClassifier{}, Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
		LoadConnections: func(context.Context) ([]types.Connection, error) {
			return []types.Connection{{ID: "route", Name: "Cluster"}}, nil
		},
		CreateClient: func(context.Context, types.Connection) (*clients.ClientSet, error) {
			return &clients.ClientSet{DynamicClient: backend}, nil
		},
		DestroyClient: func(context.Context, *clients.ClientSet) error { return nil },
	}})
	require.NoError(t, err)
	provider.Controller = controller
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(context.Background())
	require.NoError(t, err)
	_, err = controller.StartConnection(context.Background(), "route")
	require.NoError(t, err)
	return controller, snapshot
}

// pointContext carries the catalog revision the host read, as every source open does.
func pointContext(t *testing.T, controller *resourcev2.Controller[clients.ClientSet]) context.Context {
	t.Helper()
	route := resourcev2.AccessRoute{Connection: "route"}
	catalog, err := controller.Catalog(context.Background(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	return resourcev2.WithCatalogRevisionForRoute(context.Background(), "kubernetes", route, catalog.Revision)
}

// pointOpen is the host's open of the point read of c's object called name: the scope ScopeForPointRead builds and the point itself.
func pointOpen(t *testing.T, snapshot *nativeCatalogSnapshot, c pointCase, name, mode string) resourcev2.SourceOpenRequest {
	t.Helper()
	descriptor := snapshot.bindings[c.token].Descriptor
	address := resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: c.token, ID: name, Scope: []resourcev2.ScopeEntry{}}
	if c.namespace != "" {
		address.Scope = append(address.Scope, resourcev2.ScopeEntry{Dimension: "namespace", Value: c.namespace})
	}
	scope, err := resourcev2.ScopeForPointRead(address, descriptor)
	require.NoError(t, err)
	if c.namespace != "" {
		require.Equal(t, resourcev2.QueryScope{inNamespace(c.namespace), oneName(name)}, scope, "the point is its namespace and its name")
	} else {
		require.Equal(t, resourcev2.QueryScope{oneName(name)}, scope, "the point is its name")
	}
	var representation resourcev2.Representation
	for _, candidate := range descriptor.Representations {
		if candidate.ID == descriptor.DefaultRepresentation {
			representation = candidate
		}
	}
	return resourcev2.SourceOpenRequest{
		SessionID: "point-session", Generation: "point-generation", Target: nameTarget(snapshot, c.token, scope), Mode: mode,
		Acquisition: resourcev2.SourceAcquisition{Kind: resourcev2.SourceAcquisitionEnumerate},
		Limits:      resourcev2.SourceLimits{MaxFrameBytes: resourcev2.MaxSourceFrameBytes, MaxBatchItems: resourcev2.MaxSourceBatchItems},
		Binding:     resourcev2.RepresentationBinding{Representation: representation}, Point: &address,
	}
}

type pointEmitter struct {
	mu           sync.Mutex
	observations []resourcev2.SourceObservation
	ends         []resourcev2.SourceCoverage
	changes      int
	resets       int
}

func (e *pointEmitter) Snapshot(_ context.Context, observations []resourcev2.SourceObservation) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.observations = append(e.observations, observations...)
	return nil
}

func (e *pointEmitter) EndSnapshot(_ context.Context, coverage resourcev2.SourceCoverage, _ string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.ends = append(e.ends, coverage)
	return nil
}

func (e *pointEmitter) Changes(context.Context, []resourcev2.SourceChange, *resourcev2.SourceCoverage) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.changes++
	return nil
}

func (e *pointEmitter) Reset(context.Context, string, string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.resets++
	return nil
}

// verbs are the requests the API server received, in order.
func verbs(backend *dynamicfake.FakeDynamicClient) []string {
	asked := []string{}
	for _, action := range backend.Actions() {
		asked = append(asked, action.GetVerb())
	}
	return asked
}

func TestNativeCatalogAdmitsAPointReadOfEveryKindThatServesGet(t *testing.T) {
	_, snapshot := nameCatalog(t, nativeTestAny())
	for _, c := range pointCases {
		for _, mode := range []string{resourcev2.SourceModeSnapshot, resourcev2.SourceModeSnapshotAndUpdates} {
			descriptor, err := resourcev2.AdmitPointRead(snapshot.catalog, pointOpen(t, snapshot, c, c.name, mode))
			require.NoError(t, err, "%s %s", c.token, mode)
			require.Equal(t, c.token, descriptor.Type)
		}
	}
}

// A kind that cannot be read by name (no get) declares no dimension that selects its id: the host keeps reading its collection, and never asks for a
// point read the kind could not serve.
func TestNativeCatalogNameSelectsNoIDOfAKindWithoutGet(t *testing.T) {
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}},
		}},
		{GroupVersion: "sample.example/v1", APIResources: []metav1.APIResource{
			{Name: "listonlies", Kind: "ListOnly", Namespaced: true, Verbs: metav1.Verbs{"list", "watch"}},
			{Name: "reviews", Kind: "Review", Verbs: metav1.Verbs{"create"}},
		}},
	}}}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar(), helmTypes: helmResourceTypes()}
	provider.helmAncillary = helm.NewHelmAncillary(provider.logger)
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateCatalog(snapshot.catalog))
	selects := map[string]bool{}
	for _, descriptor := range snapshot.catalog.Types {
		for _, dimension := range descriptor.QueryDimensions {
			if dimension.Name == "name" {
				selects[descriptor.Type] = dimension.SelectsID
			}
		}
	}
	require.Equal(t, map[string]bool{helm.ReleaseType: true, helmreleases.RunType: true, "k8s:/pods": true, "k8s:sample.example/listonlies": false, "k8s:sample.example/reviews": false}, selects)
}

func TestPointSnapshotReadsTheObjectByGetAndNeverLists(t *testing.T) {
	backend := pointBackend()
	controller, snapshot := pointController(t, backend)
	for _, c := range pointCases {
		t.Run(c.token, func(t *testing.T) {
			backend.ClearActions()
			emitter := &pointEmitter{}
			require.NoError(t, controller.OpenSource(pointContext(t, controller), pointOpen(t, snapshot, c, c.name, resourcev2.SourceModeSnapshot), emitter))
			require.Len(t, emitter.observations, 1, "the object and not its neighbour")
			require.Equal(t, c.name, emitter.observations[0].Record.Reference.Address.ID)
			require.Equal(t, c.name+"-uid", *emitter.observations[0].Record.Reference.Incarnation)
			require.Len(t, emitter.ends, 1)
			require.Equal(t, resourcev2.EnumerationExhausted, emitter.ends[0].Enumeration)
			require.Equal(t, []string{"get"}, verbs(backend), "one GET; the collection is never listed")
		})
	}
}

func TestPointSnapshotOfAnObjectThatIsNotThereIsCompleteAndEmpty(t *testing.T) {
	backend := pointBackend()
	controller, snapshot := pointController(t, backend)
	for _, c := range pointCases {
		t.Run(c.token, func(t *testing.T) {
			backend.ClearActions()
			emitter := &pointEmitter{}
			require.NoError(t, controller.OpenSource(pointContext(t, controller), pointOpen(t, snapshot, c, "ghost", resourcev2.SourceModeSnapshot), emitter))
			require.Empty(t, emitter.observations)
			require.Len(t, emitter.ends, 1, "a complete snapshot without the object is how the page learns it is not there")
			require.Equal(t, resourcev2.EnumerationExhausted, emitter.ends[0].Enumeration)
			require.Equal(t, []string{"get"}, verbs(backend))
		})
	}
}

// A person allowed to get one object and neither to list its collection nor to watch it opens its page: the follow delivers the object it read,
// then ends with the denial of the watch, once.
func TestPointFollowWhoseWatchIsRefusedServesItsSnapshotThenTheDenial(t *testing.T) {
	backend := pointBackend()
	refused := 0
	backend.PrependReactor("list", "*", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{}, "", errors.New("RBAC: list"))
	})
	backend.PrependWatchReactor("*", func(clienttesting.Action) (bool, watch.Interface, error) {
		refused++
		return true, nil, apierrors.NewForbidden(schema.GroupResource{}, "", errors.New("RBAC: watch"))
	})
	controller, snapshot := pointController(t, backend)
	for _, c := range pointCases {
		t.Run(c.token, func(t *testing.T) {
			backend.ClearActions()
			refused = 0
			emitter := &pointEmitter{}
			ctx, cancel := context.WithTimeout(pointContext(t, controller), 10*time.Second)
			defer cancel()
			err := controller.OpenSource(ctx, pointOpen(t, snapshot, c, c.name, resourcev2.SourceModeSnapshotAndUpdates), emitter)
			require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err), "%v", err)
			require.Len(t, emitter.observations, 1)
			require.Equal(t, c.name, emitter.observations[0].Record.Reference.Address.ID)
			require.Len(t, emitter.ends, 1)
			require.Zero(t, emitter.changes)
			require.Zero(t, emitter.resets)
			require.Equal(t, []string{"get", "watch"}, verbs(backend), "the object is read, then the watch from its revision is asked for once; nothing is listed")
			require.Equal(t, 1, refused)
		})
	}
}
