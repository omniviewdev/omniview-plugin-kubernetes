package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/discovery/fake"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
)

func parityQuery(selector string) resourcev2.NativeQueryRequest {
	return resourcev2.NativeQueryRequest{
		Target:   nativeTestEnumerate(nil).Target,
		Language: "kubernetes-label-selector.v1",
		Query: resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"labelSelector": {Kind: "string", String: selector},
		}},
		PageSize: 2,
	}
}

func TestNativeParityLabelQueryBindsSelectorAndUsesAllNamespaces(t *testing.T) {
	var calls atomic.Int32
	client := nativeTestHTTPClient(t, func(request *http.Request) *unstructured.UnstructuredList {
		assert.Equal(t, "/apis/sample.example/v1/widgets", request.URL.Path)
		assert.Equal(t, "app in (api,worker),!disabled", request.URL.Query().Get("labelSelector"))
		// The page holds one record, so the List asks for exactly one.
		assert.Equal(t, "1", request.URL.Query().Get("limit"))
		list := nativeTestList(nativeTestObject("native-name", "selected"))
		if calls.Add(1) == 1 {
			assert.Empty(t, request.URL.Query().Get("continue"))
			list.SetContinue("server-next")
		} else {
			assert.Equal(t, "server-next", request.URL.Query().Get("continue"))
		}
		return list
	})
	request := parityQuery("app in (api,worker),!disabled")
	request.PageSize = 1
	page, err := NativeQuery(context.Background(), nil, client, nativeTestGVR, true, request, nativeTestRepresentation())
	require.NoError(t, err)
	require.NotNil(t, page.NextCursor)
	require.Len(t, page.Records, 1)
	assert.Equal(t, "selected", page.Records[0].Reference.Address.Scope[0].Value)
	request.Cursor = page.NextCursor
	changed := request
	changed.Query = parityQuery("app=other").Query
	_, err = NativeQuery(context.Background(), nil, client, nativeTestGVR, true, changed, nativeTestRepresentation())
	require.Error(t, err)
	assert.Equal(t, int32(1), calls.Load(), "selector changes must fail before native acquisition")
	page, err = NativeQuery(context.Background(), nil, client, nativeTestGVR, true, request, nativeTestRepresentation())
	require.NoError(t, err)
	assert.Nil(t, page.NextCursor)
	assert.Equal(t, int32(2), calls.Load())
}

func TestNativeParityCollects500WithBoundedNativePages(t *testing.T) {
	assert.Equal(t, 256, int(resourcev2.MaxPageRecords))
	var calls atomic.Int32
	var limits []string
	var mutex sync.Mutex
	client := nativeTestHTTPClient(t, func(request *http.Request) *unstructured.UnstructuredList {
		assert.Equal(t, "/apis/sample.example/v1/widgets", request.URL.Path)
		calls.Add(1)
		limit, err := strconv.Atoi(request.URL.Query().Get("limit"))
		assert.NoError(t, err)
		mutex.Lock()
		limits = append(limits, request.URL.Query().Get("limit"))
		mutex.Unlock()
		// Like the API server: the continue token resumes after the last item of the
		// List that returned it, and each List returns at most its limit.
		start := 0
		if token := request.URL.Query().Get("continue"); token != "" {
			_, err := fmt.Sscanf(token, "next-%d", &start)
			assert.NoError(t, err)
		}
		end := min(start+limit, 500)
		var objects []*unstructured.Unstructured
		for index := start; index < end; index++ {
			objects = append(objects, nativeTestObject(fmt.Sprintf("widget-%03d", index), "selected"))
		}
		list := nativeTestList(objects...)
		if end < 500 {
			list.SetContinue(fmt.Sprintf("next-%d", end))
		}
		return list
	})
	request := nativeTestEnumerate(nil)
	request.PageSize = 256
	var names []string
	for {
		page, err := NativeEnumerate(context.Background(), nil, client, nativeTestGVR, true, request, nativeTestRepresentation())
		require.NoError(t, err)
		if len(names) == 0 {
			require.Len(t, page.Records, 256)
		} else {
			require.Len(t, page.Records, 244)
		}
		for _, record := range page.Records {
			names = append(names, record.Reference.Address.ID)
		}
		if page.NextCursor == nil {
			break
		}
		request.Cursor = page.NextCursor
	}
	require.Len(t, names, 500)
	assert.Equal(t, "widget-256", names[256])
	request.Cursor = nil
	request.PageSize = 500
	_, err := NativeEnumerate(context.Background(), nil, client, nativeTestGVR, true, request, nativeTestRepresentation())
	require.Error(t, err)
	// Two Lists of 256 serve the 500 objects; one List per object took 500.
	assert.Equal(t, int32(2), calls.Load())
	mutex.Lock()
	defer mutex.Unlock()
	assert.Equal(t, []string{"256", "256"}, limits)
}

func TestNativeParityRepresentationProjection(t *testing.T) {
	object := nativeTestObject("native-name", "selected")
	object.Object["metadata"].(map[string]any)["managedFields"] = []any{map[string]any{"manager": "controller", "operation": "Apply"}}
	object.Object["spec"] = map[string]any{"value": "kept"}
	for _, model := range []bool{false, true} {
		t.Run(fmt.Sprintf("model=%t", model), func(t *testing.T) {
			representation := nativeTestRepresentation()
			representation.ID = "kubernetes.object.v1/sample.example/v1"
			if model {
				representation.ID = "kubernetes.model.v1/sample.example/v1"
			}
			request := nativeTestGet("selected")
			request.Representation = representation.ID
			record, err := NativeGet(context.Background(), nil, nativeTestClient(object.DeepCopy()), nativeTestGVR, true, request, representation)
			require.NoError(t, err)
			assert.Equal(t, representation, record.Representation)
			_, managed := record.Body.Map["metadata"].Map["managedFields"]
			assert.Equal(t, !model, managed)
			assert.Equal(t, "kept", record.Body.Map["spec"].Map["value"].String)
			if model {
				assert.Equal(t, "partial", record.Coverage.Kind)
				assert.Equal(t, []string{"/metadata/managedFields"}, record.Coverage.Paths)
				assert.Equal(t, "Kubernetes model projection omits metadata.managedFields", record.Coverage.Reason)
			} else {
				assert.Equal(t, "complete", record.Coverage.Kind)
			}
		})
	}
	_, retained, err := unstructured.NestedSlice(object.Object, "metadata", "managedFields")
	require.NoError(t, err)
	assert.True(t, retained, "projection must not mutate the native object")
}

func TestNativeModelInventoryKeepsProjectionAndContinuationSeparate(t *testing.T) {
	first := nativeTestObject("first", "selected")
	first.Object["metadata"].(map[string]any)["managedFields"] = []any{map[string]any{"manager": "controller"}}
	last := nativeTestObject("last", "selected")
	client := nativeTestHTTPClient(t, func(request *http.Request) *unstructured.UnstructuredList {
		if request.URL.Path == "/apis/sample.example/v1/namespaces/empty/widgets" {
			return nativeTestList()
		}
		assert.Equal(t, "/apis/sample.example/v1/namespaces/selected/widgets", request.URL.Path)
		if cursor := request.URL.Query().Get("continue"); cursor != "" {
			assert.Equal(t, "server-next", cursor)
			return nativeTestList(last)
		}
		page := nativeTestList(first)
		page.SetContinue("server-next")
		return page
	})
	rep := resourcev2.Representation{ID: "kubernetes.model.v1/sample.example/v1", Revision: "kubernetes.model.v1/sample.example/v1"}
	ctx := context.Background()
	request := nativeTestEnumerate(nativeTestOneOf("empty", "selected"))
	request.Target.Representation = rep.ID
	request.PageSize = 1
	page, err := NativeEnumerate(ctx, nil, client, nativeTestGVR, true, request, rep)
	require.NoError(t, err)
	require.Len(t, page.Records, 1)
	assert.Equal(t, "first", page.Records[0].Reference.Address.ID)
	assert.Equal(t, nativeCompleteCoverage(), page.Coverage)
	assert.Equal(t, []string{"/metadata/managedFields"}, page.Records[0].Coverage.Paths)
	assert.NotContains(t, page.Records[0].Body.Map["metadata"].Map, "managedFields")
	require.NotNil(t, page.NextCursor, "a complete page is not a complete list")

	request.Cursor = page.NextCursor
	page, err = NativeEnumerate(ctx, nil, client, nativeTestGVR, true, request, rep)
	require.NoError(t, err)
	require.Len(t, page.Records, 1)
	assert.Equal(t, "last", page.Records[0].Reference.Address.ID)
	assert.Equal(t, nativeCompleteCoverage(), page.Coverage)
	assert.Nil(t, page.NextCursor)

	request.Target.Scope = nativeTestOneOf("empty")
	request.Cursor = nil
	page, err = NativeEnumerate(ctx, nil, client, nativeTestGVR, true, request, rep)
	require.NoError(t, err)
	assert.Empty(t, page.Records)
	assert.Equal(t, nativeCount("exact", 0), page.Count)
	assert.Equal(t, nativeCompleteCoverage(), page.Coverage)
	assert.Nil(t, page.NextCursor)
}

// TestNativeModelInventoryLive reads the fixtures in testdata/inspection.
// Apply discovery.yaml on a disposable cluster, wait for both CRDs to be
// Established, then apply instances.yaml before setting the test kubeconfig.
func TestNativeModelInventoryLive(t *testing.T) {
	path := os.Getenv("OMNIVIEW_INSPECTION_KUBECONFIG")
	if path == "" {
		t.Skip("set OMNIVIEW_INSPECTION_KUBECONFIG to the disposable inspection kind fixture")
	}
	cfg, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Contains(t, cfg.Contexts, cfg.CurrentContext)
	user := cfg.AuthInfos[cfg.Contexts[cfg.CurrentContext].AuthInfo]
	require.NotNil(t, user)
	user.Impersonate = "inspection-reader"
	user.ImpersonateGroups = []string{"system:authenticated"}
	restricted := filepath.Join(t.TempDir(), "reader")
	require.NoError(t, clientcmd.WriteToFile(*cfg, restricted))

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, provider.Close()) })
	connections := []types.Connection{
		{ID: "inventory", Name: "Inventory", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: cfg.CurrentContext, "watchScopeMode": "all"}},
		{ID: "limited", Name: "Limited", Data: map[string]any{"kubeconfig": restricted, connid.DataKeyContext: cfg.CurrentContext, "watchScopeMode": "all"}},
	}
	require.NoError(t, provider.ApplyConnections(ctx, connections))
	const widgets = "k8s:inspection.omniview.dev/widgets"
	const clusterWidgets = "k8s:inspection.omniview.dev/clusterwidgets"
	start := func(id string) (resourcev2.AccessRoute, resourcev2.Catalog) {
		t.Helper()
		status, err := provider.StartConnection(ctx, id)
		require.NoError(t, err)
		require.Equal(t, types.ConnectionStatusConnected, status.Status, "%+v", status)
		route := resourcev2.AccessRoute{Connection: id}
		catalog, err := provider.Catalog(ctx, resourcev2.CatalogRequest{Route: route})
		require.NoError(t, err)
		return route, catalog
	}
	open := func(route resourcev2.AccessRoute, catalog resourcev2.Catalog, token string, scope resourcev2.QueryScope) (*inspectionInventory, error) {
		t.Helper()
		index := slices.IndexFunc(catalog.Types, func(descriptor resourcev2.ResourceType) bool { return descriptor.Type == token })
		require.NotEqual(t, -1, index, "type %s is not in the real connection catalog", token)
		descriptor := catalog.Types[index]
		index = slices.IndexFunc(descriptor.Representations, func(rep resourcev2.Representation) bool { return rep.ID == descriptor.ModelRepresentation })
		require.NotEqual(t, -1, index, "the real catalog must admit the model for %s", token)
		representation := descriptor.Representations[index]
		emitter := &inspectionInventory{}
		bound := resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
		scope = append(scope, resourcev2.ScopeConstraint{Dimension: "name", Match: resourcev2.ScopeAny})
		err := provider.OpenSource(bound, resourcev2.SourceOpenRequest{
			SessionID:   "inspection",
			Generation:  "inventory",
			Target:      resourcev2.ReadTarget{Provider: catalog.Provider, Authority: "inspection-authority", Route: route, Type: token, Scope: scope, Representation: representation.ID},
			Mode:        resourcev2.SourceModeSnapshot,
			Acquisition: resourcev2.SourceAcquisition{Kind: resourcev2.SourceAcquisitionEnumerate},
			Limits:      resourcev2.SourceLimits{MaxFrameBytes: resourcev2.MaxSourceFrameBytes, MaxBatchItems: 1},
			Binding:     resourcev2.RepresentationBinding{Representation: representation},
		}, emitter)
		return emitter, err
	}
	requireInventory := func(emitter *inspectionInventory, namespace string, names ...string) {
		t.Helper()
		require.NotNil(t, emitter.coverage)
		require.Equal(t, resourcev2.EnumerationExhausted, emitter.coverage.Enumeration)
		require.Len(t, emitter.records, len(names))
		for i, record := range emitter.records {
			address := record.Reference.Address
			require.Equal(t, names[i], address.ID)
			if namespace == "" {
				require.Empty(t, address.Scope)
			} else {
				require.Equal(t, []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}, address.Scope)
			}
			require.Equal(t, []string{"/metadata/managedFields"}, record.Coverage.Paths)
			require.NotContains(t, record.Body.Map["metadata"].Map, "managedFields")
		}
	}

	route, catalog := start("inventory")
	empty, err := open(route, catalog, widgets, nativeTestOneOf("inspection-empty"))
	require.NoError(t, err)
	requireInventory(empty, "inspection-empty")
	bothNamespaces := nativeTestOneOf("inspection-empty", "inspection-populated")
	paged, err := open(route, catalog, widgets, bothNamespaces)
	require.NoError(t, err)
	requireInventory(paged, "inspection-populated", "alpha", "beta")
	global, err := open(route, catalog, clusterWidgets, nil)
	require.NoError(t, err)
	requireInventory(global, "", "global")

	_, err = provider.StopConnection(ctx, route.Connection)
	require.NoError(t, err)
	_, replacement := start("inventory")
	stale, err := open(route, catalog, widgets, bothNamespaces)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "%v", err)
	require.Empty(t, stale.records)
	require.Nil(t, stale.coverage)
	recovered, err := open(route, replacement, widgets, bothNamespaces)
	require.NoError(t, err)
	requireInventory(recovered, "inspection-populated", "alpha", "beta")

	limited, catalog := start("limited")
	denied, err := open(limited, catalog, widgets, nativeTestOneOf("inspection-populated", "inspection-z-denied"))
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err), "%v", err)
	require.Nil(t, denied.coverage, "a refused namespace must not complete the inventory")
}

type inspectionInventory struct {
	records  []resourcev2.SourceRecord
	coverage *resourcev2.SourceCoverage
}

func (e *inspectionInventory) Snapshot(_ context.Context, observations []resourcev2.SourceObservation) error {
	for _, observation := range observations {
		e.records = append(e.records, observation.Record)
	}
	return nil
}

func (e *inspectionInventory) EndSnapshot(_ context.Context, coverage resourcev2.SourceCoverage, _ string) error {
	e.coverage = &coverage
	return nil
}

func (*inspectionInventory) Changes(context.Context, []resourcev2.SourceChange, *resourcev2.SourceCoverage) error {
	return fmt.Errorf("finite inventory emitted live updates")
}

func (*inspectionInventory) Reset(_ context.Context, reason, message string) error {
	return fmt.Errorf("unexpected inventory reset %s: %s", reason, message)
}

func TestNativeParityServedVersionsAndRequestedEndpoint(t *testing.T) {
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{}}}
	for _, version := range []string{"v1", "v2"} {
		discovery.Resources = append(discovery.Resources, &metav1.APIResourceList{
			GroupVersion: "sample.example/" + version,
			APIResources: []metav1.APIResource{{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "delete"}}},
		})
	}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	binding := bindings["k8s:sample.example/widgets"]
	require.Len(t, binding.Served, 2)
	for _, version := range []string{"v1", "v2"} {
		served, ok := binding.Served["sample.example/"+version]
		require.True(t, ok)
		expectedGVR := nativeTestGVR
		expectedGVR.Version = version
		assert.Equal(t, expectedGVR, served.GVR)
		assert.Equal(t, "widgets", served.API.Name)
	}
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", &clients.ClientSet{}, bindings, nil, nativeTestAny())
	require.NoError(t, err)
	binding = snapshot.bindings["k8s:sample.example/widgets"]
	require.Len(t, binding.Descriptor.Representations, 4)
	expectedRepresentations := []string{
		"kubernetes.object.v1/sample.example/v1",
		"kubernetes.model.v1/sample.example/v1",
		"kubernetes.object.v1/sample.example/v2",
		"kubernetes.model.v1/sample.example/v2",
	}
	actualRepresentations := make([]string, 0, len(binding.Descriptor.Representations))
	for _, representation := range binding.Descriptor.Representations {
		actualRepresentations = append(actualRepresentations, representation.ID)
	}
	assert.ElementsMatch(t, expectedRepresentations, actualRepresentations)
	registration := provider.nativeRegistration(resourcev2.AccessRoute{Connection: "route"}, binding)
	require.NotNil(t, registration.Get)
	for _, representation := range binding.Descriptor.Representations {
		request := nativeTestGet("selected")
		request.Representation = representation.ID
		var path string
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			path = request.URL.Path
			object := nativeTestObject("native-name", "selected")
			writer.Header().Set("Content-Type", "application/json")
			assert.NoError(t, json.NewEncoder(writer).Encode(object))
		}))
		client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
		require.NoError(t, err)
		record, err := registration.Get(context.Background(), &clients.ClientSet{DynamicClient: client}, request)
		server.Close()
		require.NoError(t, err)
		assert.Equal(t, representation.ID, record.Representation.ID)
		version := representation.ID[len(representation.ID)-2:]
		assert.Equal(t, "/apis/sample.example/"+version+"/namespaces/selected/widgets/native-name", path)
	}
}

func TestNativeParityDeleteUsesObservedHTTPPreconditions(t *testing.T) {
	for _, expected := range []*string{nil, mutationToken("rv:opaque/9")} {
		t.Run(fmt.Sprintf("explicit=%t", expected != nil), func(t *testing.T) {
			var deletes atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				assert.Equal(t, "/apis/sample.example/v1/namespaces/selected/widgets/native-name", request.URL.Path)
				writer.Header().Set("Content-Type", "application/json")
				if request.Method == http.MethodGet {
					assert.NoError(t, json.NewEncoder(writer).Encode(nativeTestObject("native-name", "selected")))
					return
				}
				assert.Equal(t, http.MethodDelete, request.Method)
				deletes.Add(1)
				var options metav1.DeleteOptions
				assert.NoError(t, json.NewDecoder(request.Body).Decode(&options))
				if assert.NotNil(t, options.Preconditions) {
					if assert.NotNil(t, options.Preconditions.UID) {
						assert.Equal(t, "native-uid", string(*options.Preconditions.UID))
					}
					if assert.NotNil(t, options.Preconditions.ResourceVersion) {
						assert.Equal(t, "rv:opaque/9", *options.Preconditions.ResourceVersion)
					}
				}
				assert.NoError(t, json.NewEncoder(writer).Encode(&metav1.Status{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}, Status: "Success"}))
			}))
			t.Cleanup(server.Close)
			client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
			require.NoError(t, err)
			get := nativeTestGet("selected")
			request := resourcev2.MutationRequest{Route: get.Route, Reference: get.Reference, Operation: "delete", Input: resourcev2.Value{Kind: "null"}, ExpectedRevision: expected}
			_, err = NativeMutate(context.Background(), nil, client, nativeTestGVR, true, []string{"delete"}, request, nativeTestRepresentation())
			require.NoError(t, err)
			assert.Equal(t, int32(1), deletes.Load())
		})
	}
}

func TestNativeParityDeleteRejectsMissingObservedTokensAndNamespace(t *testing.T) {
	for _, missing := range []string{"uid", "revision", "namespace"} {
		t.Run(missing, func(t *testing.T) {
			object := nativeTestObject("native-name", "selected")
			get := nativeTestGet("selected")
			switch missing {
			case "uid":
				object.SetUID("")
			case "revision":
				object.SetResourceVersion("")
			case "namespace":
				get.Reference.Address.Scope = nil
			}
			client := nativeTestClient(object)
			request := resourcev2.MutationRequest{Route: get.Route, Reference: get.Reference, Operation: "delete", Input: resourcev2.Value{Kind: "null"}}
			_, err := NativeMutate(context.Background(), nil, client, nativeTestGVR, true, []string{"delete"}, request, nativeTestRepresentation())
			require.Error(t, err)
			for _, action := range client.Actions() {
				assert.NotEqual(t, "delete", action.GetVerb())
			}
			if missing == "namespace" {
				assert.Empty(t, client.Actions())
				_, err = NativeGet(context.Background(), nil, client, nativeTestGVR, true, get, nativeTestRepresentation())
				require.Error(t, err)
				assert.Empty(t, client.Actions())
			}
		})
	}
}

func TestNativeParityConfiguredNamespaceScopeBoundsFiniteAdmission(t *testing.T) {
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{{
		GroupVersion: "sample.example/v1",
		APIResources: []metav1.APIResource{{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "delete"}}},
	}}}}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	scope := nativeTestOneOf("selected")
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", &clients.ClientSet{}, bindings, nil, scope)
	require.NoError(t, err)
	descriptor := snapshot.bindings["k8s:sample.example/widgets"].Descriptor
	for _, capability := range descriptor.Capabilities {
		assert.Equal(t, nativeTestSelection(values("selected"), nil), capability.Scope, "the connection's namespaces, and any name")
	}
	var nativeCalls atomic.Int32
	registration := snapshot.registrations[descriptor.Type]
	registration.Enumerate = func(context.Context, *clients.ClientSet, resourcev2.EnumerateRequest) (resourcev2.SourcePage, error) {
		nativeCalls.Add(1)
		return resourcev2.SourcePage{}, nil
	}
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		Catalog: func(context.Context, resourcev2.CatalogRequest) (resourcev2.Catalog, error) {
			return snapshot.catalog, nil
		},
		Registrations: []resourcev2.Registration[clients.ClientSet]{registration},
	})
	require.NoError(t, err)
	catalog, err := controller.Catalog(context.Background(), resourcev2.CatalogRequest{Route: resourcev2.AccessRoute{Connection: "route"}})
	require.NoError(t, err)
	request := nativeTestEnumerate(nativeTestSelection(nil, nil))
	request.Target.Representation = descriptor.DefaultRepresentation
	ctx := resourcev2.WithCatalogRevisionForRoute(context.Background(), "kubernetes", request.Target.Route, catalog.Revision)
	_, err = controller.Enumerate(ctx, request)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Zero(t, nativeCalls.Load(), "all-namespace omission must not widen configured namespace selection")
}
