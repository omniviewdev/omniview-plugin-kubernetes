package resource

import (
	"context"
	"net/http"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	ktypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/clientcmd"
)

const podPhaseType = "k8s:/pods"

func podPhaseRequest(namespace string, pageSize uint32) resourcev2.EnumerateRequest {
	target := nativeTestEnumerate(nativeServedScope(true, nativeTestOneOf(namespace))).Target
	target.Type = podPhaseType
	target.Representation = nativePodPhaseRepresentationID
	return resourcev2.EnumerateRequest{Target: target, PageSize: pageSize}
}

func podPhaseTestObject(name string, status map[string]any) *unstructured.Unstructured {
	pod := nativeTestObject(name, "selected")
	pod.SetKind("Pod")
	pod.SetAPIVersion("v1")
	pod.SetUID(ktypes.UID("uid-" + name))
	pod.SetAnnotations(map[string]string{"internal": "not part of the phase representation"})
	pod.Object["spec"] = map[string]any{"nodeName": "internal-node"}
	pod.Object["status"] = status
	return pod
}

func podPhaseTestList(rv, token string, items ...*unstructured.Unstructured) *unstructured.UnstructuredList {
	list := nativeTestList(items...)
	list.SetKind("PodList")
	list.SetAPIVersion("v1")
	list.SetResourceVersion(rv)
	list.SetContinue(token)
	return list
}

func TestNativePodPhaseEnumeratesOneExactNamespace(t *testing.T) {
	terminating := podPhaseTestObject("terminating", map[string]any{"phase": "Running", "reason": "ContainerWaiting"})
	terminating.SetDeletionTimestamp(&metav1.Time{Time: time.Unix(1, 0).UTC()})
	unreported := podPhaseTestObject("unreported", map[string]any{"reason": "not a phase"})
	null := podPhaseTestObject("null", map[string]any{"phase": nil})
	future := podPhaseTestObject("future", map[string]any{"phase": "FuturePhase"})
	var calls atomic.Int32
	client := nativeTestHTTPClient(t, func(request *http.Request) *unstructured.UnstructuredList {
		assert.Equal(t, "/api/v1/namespaces/selected/pods", request.URL.Path)
		options := request.URL.Query()
		assert.Equal(t, "2", options.Get("limit"))
		if calls.Add(1) == 1 {
			assert.Len(t, options, 1, "no phase, field or label selector narrows the census")
			return podPhaseTestList("collection-rv", "continue-here", terminating, unreported)
		}
		assert.Len(t, options, 2)
		assert.Equal(t, "continue-here", options.Get("continue"))
		return podPhaseTestList("collection-rv", "", null, future)
	})
	request := podPhaseRequest("selected", 2)
	derive := facts.NewNative("", "pods", "Pod", facts.NewKinds(0))
	first, err := NativeEnumerate(t.Context(), derive, client, nativePodPhaseGVR, true, request, nativePodPhaseRepresentation)
	require.NoError(t, err)
	require.NotNil(t, first.NextCursor)
	request.Cursor = first.NextCursor
	last, err := NativeEnumerate(t.Context(), derive, client, nativePodPhaseGVR, true, request, nativePodPhaseRepresentation)
	require.NoError(t, err)
	require.Nil(t, last.NextCursor)
	require.EqualValues(t, 2, calls.Load(), "one native List per accepted page")
	for _, page := range []resourcev2.SourcePage{first, last} {
		require.Len(t, page.Records, 2)
		require.Equal(t, resourcev2.ConsistencyPointInTime, page.Consistency)
		require.Equal(t, "collection-rv", *page.SourceRevision)
		require.Equal(t, "complete", page.Coverage.Kind)
	}
	for index, tc := range []struct {
		name   string
		status map[string]any
	}{
		{"terminating", map[string]any{"phase": "Running"}},
		{"unreported", map[string]any{}},
		{"null", map[string]any{"phase": nil}},
		{"future", map[string]any{"phase": "FuturePhase"}},
	} {
		row := []resourcev2.SourcePage{first, last}[index/2].Records[index%2]
		expected, err := resourcev2.ValueFromNative(map[string]any{"status": tc.status})
		require.NoError(t, err)
		require.Equal(t, expected, row.Body, "only raw phase is published")
		require.Nil(t, row.Derived, "no display, image, part or history facts are published")
		require.Equal(t, resourcev2.ResourceAddress{Provider: request.Target.Provider, Authority: request.Target.Authority, Type: podPhaseType, ID: tc.name, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "selected"}}}, row.Reference.Address)
		require.Equal(t, "uid-"+tc.name, *row.Reference.Incarnation)
		require.Equal(t, "rv:opaque/9", *row.SourceRevision, "object revision is not collection revision")
	}
}

func TestNativePodPhaseRefusesUnpinnedContinuation(t *testing.T) {
	for _, tc := range []struct{ reason, initialRV, continuedRV string }{
		{"missing initial revision", "", "unused"},
		{"missing continuation revision", "first", ""},
		{"changed continuation revision", "first", "different"},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			var calls atomic.Int32
			client := nativeTestHTTPClient(t, func(request *http.Request) *unstructured.UnstructuredList {
				if calls.Add(1) == 1 {
					return podPhaseTestList(tc.initialRV, "continuation", podPhaseTestObject("pod-1", map[string]any{"phase": "Pending"}))
				}
				assert.Equal(t, "continuation", request.URL.Query().Get("continue"), "never restart at a new snapshot")
				return podPhaseTestList(tc.continuedRV, "", podPhaseTestObject("pod-2", map[string]any{"phase": "Succeeded"}))
			})
			request := podPhaseRequest("selected", 1)
			page, err := NativeEnumerate(t.Context(), nil, client, nativePodPhaseGVR, true, request, nativePodPhaseRepresentation)
			if tc.initialRV != "" {
				require.NoError(t, err)
				require.NotNil(t, page.NextCursor)
				request.Cursor = page.NextCursor
				page, err = NativeEnumerate(t.Context(), nil, client, nativePodPhaseGVR, true, request, nativePodPhaseRepresentation)
				require.EqualValues(t, 2, calls.Load())
			} else {
				require.EqualValues(t, 1, calls.Load())
			}
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
			require.Empty(t, page.Records)
		})
	}
}

func TestNativePodPhaseRefusesOtherAcquisitions(t *testing.T) {
	var calls atomic.Int32
	client := &clients.ClientSet{DynamicClient: nativeTestHTTPClient(t, func(*http.Request) *unstructured.UnstructuredList {
		calls.Add(1)
		return podPhaseTestList("rv", "")
	})}
	request := podPhaseRequest("selected", 3)
	binding := nativeType{GVR: nativePodPhaseGVR, API: metav1.APIResource{Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}}, Descriptor: resourcev2.ResourceType{
		Type: podPhaseType, Representations: []resourcev2.Representation{{ID: "kubernetes.object.v1/v1", Revision: "kubernetes.object.v1/v1"}, nativePodPhaseRepresentation},
	}}
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	registration := provider.nativeRegistration(request.Target.Route, binding)
	ctx := t.Context()
	for _, scope := range []resourcev2.QueryScope{nil, nativeTestAny(), nativeTestOneOf(), nativeTestOneOf("selected", "other"), {
		{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: new([]string{"selected"})},
		{Dimension: "name", Match: resourcev2.ScopeOneOf, Values: new([]string{"one-pod"})},
	}} {
		bad := request
		bad.Target.Scope = scope
		_, err := registration.Enumerate(ctx, client, bad)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	}
	get := nativeTestGet("selected")
	get.Reference.Address.Type = podPhaseType
	get.Representation = nativePodPhaseRepresentationID
	_, err := registration.Get(ctx, client, get)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	_, err = registration.NativeQuery(ctx, client, resourcev2.NativeQueryRequest{
		Target: request.Target, Language: nativeLabelSelectorLanguage, PageSize: 3,
		Query: resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{"labelSelector": {Kind: "string", String: "app=demo"}}},
	})
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	err = registration.Source(ctx, client, resourcev2.SourceRequest{Target: request.Target, Representation: nativePodPhaseRepresentation}, nil)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Zero(t, calls.Load(), "must refuse before any Kubernetes acquisition")
}

// Opt-in to a populated, read-only test namespace. Never create objects or start a watch.
func TestNativePodPhaseAgainstCluster(t *testing.T) {
	config, namespace := os.Getenv("OMNIVIEW_TEST_POD_PHASE_KUBECONFIG"), os.Getenv("OMNIVIEW_TEST_POD_PHASE_NAMESPACE")
	if config == "" || namespace == "" {
		t.Skip("set OMNIVIEW_TEST_POD_PHASE_KUBECONFIG and OMNIVIEW_TEST_POD_PHASE_NAMESPACE for a populated read-only namespace")
	}
	kubeconfig, err := clientcmd.LoadFromFile(config)
	require.NoError(t, err)
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer func() {
		cancel()
		require.NoError(t, provider.Close())
	}()
	ctx = resourcev2.WithSession(ctx, resourcev2.Session{PluginConfig: refreshTimeoutSettings{read: func() (any, error) {
		return 5, nil
	}}})
	connection := types.Connection{ID: "pod-phase-cluster", Name: "Pod Phase verification", Data: map[string]any{
		"kubeconfig": config, connid.DataKeyContext: kubeconfig.CurrentContext, "watchScopeMode": "all",
	}}
	require.NoError(t, provider.ApplyConnections(ctx, []types.Connection{connection}))
	status, err := provider.StartConnection(ctx, connection.ID)
	require.NoError(t, err)
	require.Equal(t, types.ConnectionStatusConnected, status.Status)
	request := podPhaseRequest(namespace, 3)
	request.Target.Route.Connection = connection.ID
	catalog, err := provider.Catalog(ctx, resourcev2.CatalogRequest{Route: request.Target.Route})
	require.NoError(t, err)
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, request.Target.Route, catalog.Revision)
	descriptor, err := resourcev2.AdmitCatalogOperation(catalog, request)
	require.NoError(t, err)
	require.Contains(t, descriptor.Representations, nativePodPhaseRepresentation)
	require.NotEqual(t, nativePodPhaseRepresentationID, descriptor.DefaultRepresentation)
	require.NotEqual(t, nativePodPhaseRepresentationID, descriptor.ModelRepresentation)
	schema, err := provider.ResolveSchema(ctx, resourcev2.SchemaRequest{Route: request.Target.Route, Type: request.Target.Type, Target: resourcev2.SchemaTarget{Representation: &nativePodPhaseRepresentation}})
	require.NoError(t, err)
	require.Equal(t, "available", schema.State)
	require.NoError(t, resourcev2.ValidateSchemaBinding(schema))

	var revision string
	phases := map[string]int{}
	seen := map[string]bool{}
	for current := 0; ; current++ {
		require.Less(t, current, 32, "bounded fixture census")
		page, err := provider.Enumerate(ctx, request)
		require.NoError(t, err)
		require.Equal(t, resourcev2.ConsistencyPointInTime, page.Consistency)
		require.NotNil(t, page.SourceRevision)
		if current == 0 {
			revision = *page.SourceRevision
			require.NotEmpty(t, revision)
			require.NotNil(t, page.NextCursor, "choose a namespace with more than 3 Pods to exercise a real continuation")
		}
		require.Equal(t, revision, *page.SourceRevision)
		for _, row := range page.Records {
			require.Equal(t, nativePodPhaseRepresentation, row.Representation)
			require.Equal(t, []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}, row.Reference.Address.Scope)
			require.Nil(t, row.Derived)
			require.False(t, seen[row.Reference.Address.ID], "no duplicates across Kubernetes List pages")
			seen[row.Reference.Address.ID] = true
			require.NotEmpty(t, *row.Reference.Incarnation)
			require.NotEmpty(t, *row.SourceRevision)
			for key := range row.Body.Map {
				require.Equal(t, "status", key)
			}
			for key := range row.Body.Map["status"].Map {
				require.Equal(t, "phase", key)
			}
			phase := row.Body.Map["status"].Map["phase"]
			phases[phase.Kind+":"+phase.String]++
		}
		if page.NextCursor == nil {
			t.Logf("namespace=%s pages=%d collectionRV=%s pods=%d phaseKinds=%v", namespace, current+1, revision, len(seen), phases)
			break
		}
		request.Cursor = page.NextCursor
	}
}
