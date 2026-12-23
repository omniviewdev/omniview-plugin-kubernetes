package resource

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/fake"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"
)

func TestNativeCatalogIndependentOperations(t *testing.T) {
	client := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch", "create", "update", "delete"}},
			{Name: "pods/log", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
			{Name: "componentstatuses", Kind: "ComponentStatus", Verbs: metav1.Verbs{"get"}},
		}},
		{GroupVersion: "authentication.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "tokenreviews", Kind: "TokenReview", Verbs: metav1.Verbs{"create"}},
		}},
		{GroupVersion: "example.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "reports", Kind: "Report", Verbs: metav1.Verbs{"list"}},
		}},
	}}}
	bindings, unavailable, err := discoverNativeTypes(context.Background(), client)
	require.NoError(t, err)
	require.Empty(t, unavailable)
	require.Len(t, bindings, 4)

	// The name is a query dimension of every kind, beside the namespace of a namespaced one: a page can narrow a read to one object. Identity stays what it was.
	inNamespace := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeAny}, {Dimension: "name", Match: resourcev2.ScopeAny}}
	inCluster := resourcev2.QueryScope{{Dimension: "name", Match: resourcev2.ScopeAny}}
	pod := bindings["k8s:/pods"]
	require.Equal(t, []resourcev2.Dimension{{Name: "namespace", AllowEmpty: false}}, pod.Descriptor.IdentityDimensions)
	require.Equal(t, []resourcev2.Dimension{{Name: "namespace", AllowEmpty: false}, {Name: "name", AllowEmpty: false, SelectsID: true}}, pod.Descriptor.QueryDimensions)
	require.Equal(t, []resourcev2.Capability{
		{Operation: resourcev2.OperationGet, Scope: inNamespace},
		{Operation: resourcev2.OperationEnumerate, Scope: inNamespace},
		{Operation: resourcev2.OperationNativeQuery, Scope: inNamespace},
		{Operation: resourcev2.OperationCreate, Scope: inNamespace},
		{Operation: resourcev2.OperationMutationUpdate, Scope: inNamespace},
		{Operation: resourcev2.OperationDelete, Scope: inNamespace},
	}, pod.Descriptor.Capabilities)

	review := bindings["k8s:authentication.k8s.io/tokenreviews"]
	require.Empty(t, review.Descriptor.IdentityDimensions)
	require.Equal(t, []resourcev2.Dimension{{Name: "name", AllowEmpty: false}}, review.Descriptor.QueryDimensions)
	require.Equal(t, []resourcev2.Capability{{Operation: resourcev2.OperationCreate, Scope: inCluster}}, review.Descriptor.Capabilities)
	component := bindings["k8s:/componentstatuses"]
	require.Equal(t, []resourcev2.Dimension{{Name: "name", AllowEmpty: false, SelectsID: true}}, component.Descriptor.QueryDimensions, "a kind read by name alone is read by point")
	require.Equal(t, []resourcev2.Capability{{Operation: resourcev2.OperationGet, Scope: inCluster}}, component.Descriptor.Capabilities)
	report, ok := bindings["k8s:example.k8s.io/reports"]
	require.True(t, ok, "custom groups must not be collapsed to a guessed short group")
	require.Equal(t, "example.k8s.io", report.GVR.Group)
	require.Equal(t, []resourcev2.Capability{
		{Operation: resourcev2.OperationEnumerate, Scope: inCluster},
		{Operation: resourcev2.OperationNativeQuery, Scope: inCluster},
	}, report.Descriptor.Capabilities)
}

func TestNativeCatalogSourceContinuityAndAcquisition(t *testing.T) {
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"list", "watch"}},
			{Name: "events", Kind: "Event", Namespaced: true, Verbs: metav1.Verbs{"list", "watch"}},
			{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: metav1.Verbs{"list"}},
		}},
		{GroupVersion: "events.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "events", Kind: "Event", Namespaced: true, Verbs: metav1.Verbs{"list", "watch"}},
		}},
	}}}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	p := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	scope := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeAny}}
	snapshot, err := p.assembleNativeCatalog(context.Background(), "route", bindings, nil, scope)
	require.NoError(t, err)
	for _, tc := range []struct {
		token   string
		source  bool
		acquire bool
	}{
		{"k8s:/pods", true, false},
		{"k8s:/events", true, false},
		{"k8s:events.k8s.io/events", true, false},
		{"k8s:/configmaps", false, false},
	} {
		t.Run(tc.token, func(t *testing.T) {
			descriptor := snapshot.bindings[tc.token].Descriptor
			require.Equal(t, tc.acquire, descriptor.AcquireOnConnect)
			var found bool
			for _, capability := range descriptor.Capabilities {
				if capability.Operation == resourcev2.OperationSourceUpdates {
					found = true
					require.Equal(t, resourcev2.ContinuityBestEffort, capability.Guarantee)
					require.Equal(t, resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeAny}, {Dimension: "name", Match: resourcev2.ScopeAny}}, capability.Scope, "the source follows the connection's namespaces and any name")
				}
			}
			require.Equal(t, tc.source, found)
		})
	}
}

// What the facts of a connection's Secrets remembered of their data goes with the connection: stopping it drops it, and another connection's is not touched.
func TestStoppingAConnectionDropsWhatTheFactsOfItsSecretsRemembered(t *testing.T) {
	secret := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "web-tls", "namespace": "shop"},
		"data": map[string]any{"tls.crt": base64.StdEncoding.EncodeToString(certFixture(t, "leaf-ec.pem"))},
	}}
	provider := &kubernetesProvider{catalogs: make(map[string]*nativeCatalogSnapshot)}
	clientsOf, secrets := map[string]*clients.ClientSet{"a": {}, "b": {}}, map[string]*facts.Native{}
	for id, client := range clientsOf {
		native := facts.NewNative("", "secrets", "Secret", facts.NewKinds(1))
		secrets[id] = native
		provider.catalogs[id] = &nativeCatalogSnapshot{generation: &nativeCatalogGeneration{client: client}, bindings: map[string]nativeType{"k8s:/secrets": {Facts: native}}}
		resourcev2.Derive[*unstructured.Unstructured](native.For("kubernetes", id), secret)
		require.Equal(t, 1, native.Remembered(), "connection %s read its Secret", id)
	}

	require.True(t, provider.retireNativeCatalog("a", clientsOf["a"]))
	require.Zero(t, secrets["a"].Remembered(), "the connection that stopped keeps nothing of what its Secrets held")
	require.Equal(t, 1, secrets["b"].Remembered(), "another connection keeps its own")
	require.True(t, provider.retireNativeCatalog("b", clientsOf["b"]))
	require.Zero(t, secrets["b"].Remembered())
}

func TestNativeCatalogCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	client := &fake.FakeDiscovery{Fake: &clienttesting.Fake{}}
	_, _, err := discoverNativeTypes(ctx, client)
	require.ErrorIs(t, err, context.Canceled)
	require.Empty(t, client.Actions())
}

func TestNativeClusterIdentityUsesObservedUID(t *testing.T) {
	client := k8sfake.NewClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system", UID: types.UID("native-cluster-uid")}})
	identity, err := nativeClusterIdentity(context.Background(), client)
	require.NoError(t, err)
	require.NotNil(t, identity)
	require.Equal(t, "native-cluster-uid", *identity)
}

func TestNativeClusterIdentityUnknownWithoutAccess(t *testing.T) {
	client := k8sfake.NewClientset()
	client.PrependReactor("get", "namespaces", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, k8serrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "kube-system", nil)
	})
	identity, err := nativeClusterIdentity(context.Background(), client)
	require.NoError(t, err)
	require.Nil(t, identity)
}

type catalogRESTDiscovery struct {
	catalogDiscovery
	client rest.Interface
}

func (d catalogRESTDiscovery) RESTClient() rest.Interface { return d.client }

func TestNativeCatalogAuthorityHintIsObservedAndConnectionLocal(t *testing.T) {
	for _, observed := range []bool{false, true} {
		t.Run(map[bool]string{false: "forbidden", true: "observed"}[observed], func(t *testing.T) {
			server := httptest.NewServer(http.NotFoundHandler())
			defer server.Close()
			discoveryClient, err := discovery.NewDiscoveryClientForConfig(&rest.Config{Host: server.URL})
			require.NoError(t, err)
			d := catalogRESTDiscovery{
				catalogDiscovery: discoveryFixture(&metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{
					{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
				}}),
				client: discoveryClient.RESTClient(),
			}
			kube := k8sfake.NewClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system", UID: types.UID("observed-uid")}})
			if !observed {
				kube.PrependReactor("get", "namespaces", func(clienttesting.Action) (bool, runtime.Object, error) {
					return true, nil, k8serrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "kube-system", nil)
				})
			}
			provider := &kubernetesProvider{
				catalogs: map[string]*nativeCatalogSnapshot{}, logger: zap.NewNop().Sugar(),
				connections: &kubeConnectionProvider{}, helmTypes: helm.HelmResourceTypes(),
			}
			provider.helmAncillary = helm.NewHelmAncillary(provider.logger, provider.nativeKinds)
			connection := sdktypes.Connection{ID: "route"}
			ctx := resourcev2.WithSession(context.Background(), resourcev2.Session{Connection: &connection})
			err = provider.startNativeConnection(ctx, connection, &clients.ClientSet{
				DiscoveryClient: d, KubeClient: kube,
			})
			require.NoError(t, err)
			descriptors := map[string]resourcev2.ResourceType{}
			for _, descriptor := range provider.catalogs["route"].catalog.Types {
				descriptors[descriptor.Type] = descriptor
			}
			require.Contains(t, descriptors, "k8s:/pods")
			require.Contains(t, descriptors, "helm:releases")
			require.Contains(t, descriptors, "helm:repositories")
			require.Contains(t, descriptors, "helm:charts")
			require.Nil(t, descriptors["helm:repositories"].NativeAuthorityHint)
			require.Nil(t, descriptors["helm:charts"].NativeAuthorityHint)
			hint := descriptors["k8s:/pods"].NativeAuthorityHint
			if observed {
				require.NotNil(t, hint)
				require.Equal(t, "observed-uid", hint.ID)
				require.Equal(t, "kubernetes.namespace-uid.v1", hint.Scheme)
				require.Equal(t, resourcev2.ContinuityConnectionLocal, hint.Continuity)
				require.Equal(t, hint, descriptors["helm:releases"].NativeAuthorityHint)
			} else {
				require.Nil(t, hint, "forbidden UID access must not invent an endpoint-derived identity")
				require.Nil(t, descriptors["helm:releases"].NativeAuthorityHint)
			}
		})
	}
}
