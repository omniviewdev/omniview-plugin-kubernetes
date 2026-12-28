package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	discoveryfake "k8s.io/client-go/discovery/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

// The read of a Service's Overview (`kubernetes.service-endpoints.v1`): about OTHER objects, which no edge of the graph can state because the conditions of an endpoint are inside a slice. It is held to what the page draws it as: counts that are of the
// cluster's objects and no more, a part the credential may not list said as such and never as none, and an object that is another incarnation refused.

const (
	networkNS      = "shop"
	networkService = "web"
	networkUID     = "uid-web"
)

func networkRegistrations(t *testing.T) map[string]resourcev2.Registration[clients.ClientSet] {
	t.Helper()
	verbs := metav1.Verbs{"create", "delete", "get", "list", "update", "watch"}
	discovery := &discoveryfake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "services", Kind: "Service", Namespaced: true, Verbs: verbs}, {Name: "pods", Kind: "Pod", Namespaced: true, Verbs: verbs}}},
		{GroupVersion: "networking.k8s.io/v1", APIResources: []metav1.APIResource{{Name: "networkpolicies", Kind: "NetworkPolicy", Namespaced: true, Verbs: verbs}}},
	}}}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	return snapshot.registrations
}

func networkRequest(t *testing.T, token, action, name, uid string) resourcev2.ActionRequest {
	t.Helper()
	return resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{
			Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: token, ID: name, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: networkNS}}},
			Incarnation: &uid,
		},
		Action: action,
		Input:  editorTestValue(t, map[string]any{}),
	}
}

func askNetwork(t *testing.T, objects []runtime.Object, token, action, name, uid string, reactors ...func(*fake.Clientset)) (map[string]any, error) {
	t.Helper()
	kube := fake.NewClientset(objects...)
	for _, react := range reactors {
		react(kube)
	}
	registration, ok := networkRegistrations(t)[token]
	require.True(t, ok)
	value, err := registration.Action(context.Background(), &clients.ClientSet{KubeClient: kube}, networkRequest(t, token, action, name, uid))
	if err != nil {
		return nil, err
	}
	var native any
	native, err = resourcev2.NativeFromValue(value)
	require.NoError(t, err)
	answer, ok := native.(map[string]any)
	require.True(t, ok)
	return answer, nil
}

func slice(name string, family discoveryv1.AddressType, endpoints ...discoveryv1.Endpoint) *discoveryv1.EndpointSlice {
	return &discoveryv1.EndpointSlice{
		ObjectMeta:  metav1.ObjectMeta{Name: name, Namespace: networkNS, Labels: map[string]string{discoveryv1.LabelServiceName: networkService}},
		AddressType: family,
		Endpoints:   endpoints,
	}
}

func endpoint(address, pod string, ready, terminating *bool) discoveryv1.Endpoint {
	return discoveryv1.Endpoint{
		Addresses:  []string{address},
		Conditions: discoveryv1.EndpointConditions{Ready: ready, Terminating: terminating},
		TargetRef:  &corev1.ObjectReference{Kind: "Pod", Name: pod, Namespace: networkNS},
	}
}

func service(selector map[string]string) *corev1.Service {
	return &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: networkService, Namespace: networkNS, UID: networkUID}, Spec: corev1.ServiceSpec{Selector: selector}}
}

func TestAServiceSaysWhichEndpointsAreReady(t *testing.T) {
	yes, no := ptr.To(true), ptr.To(false)
	answer, err := askNetwork(t, []runtime.Object{
		service(map[string]string{"app": "web"}),
		// A Service that is dual-stack has a set of slices for each address family: the endpoints are counted once.
		slice("web-v4", discoveryv1.AddressTypeIPv4, endpoint("10.0.0.1", "web-a", nil, nil), endpoint("10.0.0.2", "web-b", no, nil), endpoint("10.0.0.3", "web-c", no, yes)),
		slice("web-v6", discoveryv1.AddressTypeIPv6, endpoint("fd00::1", "web-a", yes, nil)),
	}, "k8s:/services", serviceEndpointsAction, networkService, networkUID)
	require.NoError(t, err)

	require.NotContains(t, answer, "pods", "the Pods a Service selects are the graph's to say, and this read does not")
	require.Equal(t, map[string]any{
		"state": "ok", "total": int64(3), "ready": int64(1), "notReady": int64(1), "terminating": int64(1), "slices": int64(1), "truncated": false,
	}, answer["endpoints"], "an unset ready is ready, a terminating endpoint is never ready, and a dual-stack Service's endpoints are counted once")
}

func TestAServiceWithNoSelectorStillSaysItsEndpoints(t *testing.T) {
	answer, err := askNetwork(t, []runtime.Object{
		service(nil),
		slice("web-1", discoveryv1.AddressTypeIPv4, endpoint("10.0.0.9", "web-a", nil, nil)),
	}, "k8s:/services", serviceEndpointsAction, networkService, networkUID)
	require.NoError(t, err)
	require.EqualValues(t, 1, answer["endpoints"].(map[string]any)["total"])
}

func TestAPartTheCredentialMayNotListIsSaidAsSuchAndNeverAsNone(t *testing.T) {
	forbid := func(resource string) func(*fake.Clientset) {
		return func(kube *fake.Clientset) {
			kube.PrependReactor("list", resource, func(clienttesting.Action) (bool, runtime.Object, error) {
				return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", nil)
			})
		}
	}
	answer, err := askNetwork(t, []runtime.Object{service(map[string]string{"app": "web"})}, "k8s:/services", serviceEndpointsAction, networkService, networkUID, forbid("endpointslices"))
	require.NoError(t, err)
	require.Equal(t, map[string]any{"state": "forbidden"}, answer["endpoints"])
}

func TestAnObjectThatIsAnotherIncarnationIsRefused(t *testing.T) {
	_, err := askNetwork(t, []runtime.Object{service(map[string]string{"app": "web"})}, "k8s:/services", serviceEndpointsAction, networkService, "uid-of-the-one-before")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	_, err = askNetwork(t, nil, "k8s:/services", serviceEndpointsAction, networkService, networkUID)
	require.Error(t, err, "a Service that is gone is an error and not an empty answer")
}

func TestTheEndpointsReadTakesNoInputAndIsDeclaredOnlyForServices(t *testing.T) {
	registration := networkRegistrations(t)["k8s:/services"]
	request := networkRequest(t, "k8s:/services", serviceEndpointsAction, networkService, networkUID)
	request.Input = editorTestValue(t, map[string]any{"selector": "app=other"})
	_, err := registration.Action(context.Background(), &clients.ClientSet{KubeClient: fake.NewClientset(service(map[string]string{"app": "web"}))}, request)
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "the selector is the one the cluster holds, never one the caller sends")

	require.Len(t, serviceEndpointsDescriptors("k8s:/services", true), 1)
	require.Empty(t, serviceEndpointsDescriptors("k8s:networking.k8s.io/networkpolicies", true), "the Pods a policy selects are the graph's to say")
	require.Empty(t, serviceEndpointsDescriptors("k8s:/pods", true))
	require.Empty(t, serviceEndpointsDescriptors("k8s:/services", false))
}
