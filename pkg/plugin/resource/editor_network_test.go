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
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	discoveryfake "k8s.io/client-go/discovery/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

// The reads of a Service's Overview (`kubernetes.service-network.v1`) and of a NetworkPolicy's (`kubernetes.network-policy-pods.v1`): about OTHER objects, which the history cannot state because a selector is not a reference. They are held to what the page
// draws them as: counts that are of the cluster's objects and no more, a part the credential may not list said as such and never as none, and an object that is another incarnation refused.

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

func pod(name, phase string, ready bool, labels map[string]string) *corev1.Pod {
	status := corev1.ConditionFalse
	if ready {
		status = corev1.ConditionTrue
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: networkNS, Labels: labels},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "a"}, {Name: "b"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodPhase(phase),
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: status}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "a", Ready: ready}, {Name: "b", Ready: true}},
		},
	}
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

func TestAServiceSaysWhichPodsItSelectsAndWhichEndpointsAreReady(t *testing.T) {
	yes, no := ptr.To(true), ptr.To(false)
	answer, err := askNetwork(t, []runtime.Object{
		service(map[string]string{"app": "web"}),
		pod("web-b", "Running", false, map[string]string{"app": "web"}),
		pod("web-a", "Running", true, map[string]string{"app": "web"}),
		pod("other", "Running", true, map[string]string{"app": "other"}),
		// A Service that is dual-stack has a set of slices for each address family: the endpoints are counted once.
		slice("web-v4", discoveryv1.AddressTypeIPv4, endpoint("10.0.0.1", "web-a", nil, nil), endpoint("10.0.0.2", "web-b", no, nil), endpoint("10.0.0.3", "web-c", no, yes)),
		slice("web-v6", discoveryv1.AddressTypeIPv6, endpoint("fd00::1", "web-a", yes, nil)),
	}, "k8s:/services", serviceNetworkAction, networkService, networkUID)
	require.NoError(t, err)

	require.Equal(t, map[string]any{
		"state": "ok", "total": int64(2), "ready": int64(1), "truncated": false,
		"items": []any{
			map[string]any{"name": "web-a", "phase": "Running", "ready": true, "containers": "2/2"},
			map[string]any{"name": "web-b", "phase": "Running", "ready": false, "containers": "1/2"},
		},
	}, answer["pods"], "the Pods of the selector, in name order, and none of another label")
	require.Equal(t, map[string]any{
		"state": "ok", "total": int64(3), "ready": int64(1), "notReady": int64(1), "terminating": int64(1), "slices": int64(1), "truncated": false,
	}, answer["endpoints"], "an unset ready is ready, a terminating endpoint is never ready, and a dual-stack Service's endpoints are counted once")
}

func TestAServiceWithNoSelectorSelectsNoPodsAndStillSaysItsEndpoints(t *testing.T) {
	answer, err := askNetwork(t, []runtime.Object{
		service(nil),
		pod("web-a", "Running", true, map[string]string{"app": "web"}),
		slice("web-1", discoveryv1.AddressTypeIPv4, endpoint("10.0.0.9", "web-a", nil, nil)),
	}, "k8s:/services", serviceNetworkAction, networkService, networkUID)
	require.NoError(t, err)
	require.NotContains(t, answer, "pods", "a Service with no selector selects nothing: never every Pod")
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
	objects := []runtime.Object{service(map[string]string{"app": "web"}), pod("web-a", "Running", true, map[string]string{"app": "web"})}
	answer, err := askNetwork(t, objects, "k8s:/services", serviceNetworkAction, networkService, networkUID, forbid("pods"))
	require.NoError(t, err)
	require.Equal(t, map[string]any{"state": "forbidden"}, answer["pods"])
	require.Equal(t, "ok", answer["endpoints"].(map[string]any)["state"], "what could be listed is still said")

	answer, err = askNetwork(t, objects, "k8s:/services", serviceNetworkAction, networkService, networkUID, forbid("endpointslices"))
	require.NoError(t, err)
	require.Equal(t, map[string]any{"state": "forbidden"}, answer["endpoints"])
	require.EqualValues(t, 1, answer["pods"].(map[string]any)["total"])
}

func TestAnObjectThatIsAnotherIncarnationIsRefused(t *testing.T) {
	_, err := askNetwork(t, []runtime.Object{service(map[string]string{"app": "web"})}, "k8s:/services", serviceNetworkAction, networkService, "uid-of-the-one-before")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	_, err = askNetwork(t, nil, "k8s:/services", serviceNetworkAction, networkService, networkUID)
	require.Error(t, err, "a Service that is gone is an error and not an empty answer")
}

func TestATerminatingPodIsSaidTerminating(t *testing.T) {
	going := pod("web-a", "Running", true, map[string]string{"app": "web"})
	going.DeletionTimestamp = &metav1.Time{}
	answer, err := askNetwork(t, []runtime.Object{service(map[string]string{"app": "web"}), going}, "k8s:/services", serviceNetworkAction, networkService, networkUID)
	require.NoError(t, err)
	require.Equal(t, "Terminating", answer["pods"].(map[string]any)["items"].([]any)[0].(map[string]any)["phase"])
}

func policy(selector metav1.LabelSelector) *networkingv1.NetworkPolicy {
	return &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: "allow", Namespace: networkNS, UID: "uid-policy"}, Spec: networkingv1.NetworkPolicySpec{PodSelector: selector}}
}

func TestAPolicySelectsPodsByItsOwnSelectorAndAnEmptyOneSelectsTheNamespace(t *testing.T) {
	objects := func(selector metav1.LabelSelector) []runtime.Object {
		return []runtime.Object{
			policy(selector),
			pod("a", "Running", true, map[string]string{"app": "web", "tier": "front"}),
			pod("b", "Running", true, map[string]string{"app": "web", "tier": "back"}),
			pod("c", "Pending", false, nil),
		}
	}
	names := func(answer map[string]any) []string {
		var found []string
		for _, item := range answer["pods"].(map[string]any)["items"].([]any) {
			found = append(found, item.(map[string]any)["name"].(string))
		}
		return found
	}

	answer, err := askNetwork(t, objects(metav1.LabelSelector{}), "k8s:networking.k8s.io/networkpolicies", networkPolicyPodsAction, "allow", "uid-policy")
	require.NoError(t, err)
	require.Equal(t, []string{"a", "b", "c"}, names(answer))

	answer, err = askNetwork(t, objects(metav1.LabelSelector{
		MatchLabels:      map[string]string{"app": "web"},
		MatchExpressions: []metav1.LabelSelectorRequirement{{Key: "tier", Operator: metav1.LabelSelectorOpIn, Values: []string{"front", "edge"}}},
	}), "k8s:networking.k8s.io/networkpolicies", networkPolicyPodsAction, "allow", "uid-policy")
	require.NoError(t, err)
	require.Equal(t, []string{"a"}, names(answer))
	require.EqualValues(t, 1, answer["pods"].(map[string]any)["total"])

	_, err = askNetwork(t, objects(metav1.LabelSelector{}), "k8s:networking.k8s.io/networkpolicies", networkPolicyPodsAction, "allow", "uid-of-the-one-before")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))

	_, err = askNetwork(t, objects(metav1.LabelSelector{MatchExpressions: []metav1.LabelSelectorRequirement{{Key: "tier", Operator: "Nonsense"}}}), "k8s:networking.k8s.io/networkpolicies", networkPolicyPodsAction, "allow", "uid-policy")
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
}

func TestTheNetworkReadsTakeNoInputAndAreDeclaredOnlyForTheirKinds(t *testing.T) {
	registration := networkRegistrations(t)["k8s:/services"]
	request := networkRequest(t, "k8s:/services", serviceNetworkAction, networkService, networkUID)
	request.Input = editorTestValue(t, map[string]any{"selector": "app=other"})
	_, err := registration.Action(context.Background(), &clients.ClientSet{KubeClient: fake.NewClientset(service(map[string]string{"app": "web"}))}, request)
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "the selector is the one the cluster holds, never one the caller sends")

	require.Len(t, networkDescriptors("k8s:/services", true), 1)
	require.Len(t, networkDescriptors("k8s:networking.k8s.io/networkpolicies", true), 1)
	require.Empty(t, networkDescriptors("k8s:/pods", true))
	require.Empty(t, networkDescriptors("k8s:/services", false))
}
