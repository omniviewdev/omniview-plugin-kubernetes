package resource

import (
	"context"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	discoveryv1 "k8s.io/api/discovery/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The read of the Overview of a Service that is about OTHER objects and that no edge of the graph can state: what its EndpointSlices say of each endpoint, ready, not ready or terminating, which is a condition inside a slice and no resource of its own.
// The Pods a Service selects are the page's own `neighbourhood` binding over `selects` (ui/src/network/useSelectedPods.ts), and so are the Pods a NetworkPolicy selects: neither is a read of the plugin's backend.
//
//   - `kubernetes.service-endpoints.v1`, on a Service: the endpoints its EndpointSlices hold, by what their conditions say.
//
// It reads the cluster each time it is asked (a point read of the Service and a list of the slices that name it, in its own namespace), keeps nothing and takes nothing from the caller but the object's identity. A part the credential may not list is said as
// such (`forbidden`) and never as a count of none. The page asks again when the object, or the history of the connection, says that something changed (the plugin has no subscribable action: backend catalog UB1-8).
const (
	serviceEndpointsAction = "kubernetes.service-endpoints.v1"

	// networkSlices bounds the EndpointSlices of one Service.
	networkSlices  = 500
	networkTimeout = 15 * time.Second
)

func serviceEndpointsDescriptors(token string, namespaced bool) []sdkaction.Descriptor {
	if !namespaced || token != "k8s:/services" {
		return nil
	}
	return []sdkaction.Descriptor{{
		ID: serviceEndpointsAction, Label: "Service endpoints", Description: "Reads what the EndpointSlices of this Service say of each endpoint: ready, not ready or terminating.", Icon: "network", Hidden: true,
		Group: "inspection", Order: 30, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
	}}
}

// serviceEndpoints runs after `editorAction` has admitted the call: the action is declared for this type, the client exists and the target is one object of one namespace.
func serviceEndpoints(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	if client.KubeClient == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes typed client is unavailable")
	}
	name := request.Reference.Address.ID
	if name == "" || request.Reference.Incarnation == nil || *request.Reference.Incarnation == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "This read needs the name and the incarnation of the object the person was shown")
	}
	if empty := request.Input.Kind == "" || request.Input.Kind == "null" || (request.Input.Kind == "map" && len(request.Input.Map) == 0); !empty {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "This read takes no input")
	}
	ctx, cancel := context.WithTimeout(ctx, networkTimeout)
	defer cancel()
	service, err := client.KubeClient.CoreV1().Services(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, networkRefusal(err)
	}
	if string(service.UID) != *request.Reference.Incarnation {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Service changed")
	}
	part, err := serviceEndpointCounts(ctx, client, namespace, name)
	if err != nil {
		return resourcev2.Value{}, err
	}
	return resourcev2.ValueFromNative(map[string]any{"endpoints": part})
}

// networkRefusal is what a refused read of the object itself comes to: a login the cluster does not accept is UNAUTHORIZED (the host reads it as a connection to sign in again), and every other error says only its class.
func networkRefusal(err error) error {
	if apierrors.IsUnauthorized(err) {
		return resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
	}
	return err
}

// listState is how one list of a part came out. A part that could not be listed is `forbidden` or `failed` and has no count: the page says so in words and never draws a zero.
func listState(ctx context.Context, err error) (string, error) {
	switch {
	case err == nil:
		return "ok", nil
	case ctx.Err() != nil:
		return "", ctx.Err()
	case apierrors.IsUnauthorized(err):
		return "", resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
	case apierrors.IsForbidden(err):
		return "forbidden", nil
	default:
		return "failed", nil
	}
}

// addressRank prefers the address family a Service is mostly reached by: a dual-stack Service has a set of slices for each family, and counting both would count each endpoint twice.
func addressRank(kind discoveryv1.AddressType) int {
	switch kind {
	case discoveryv1.AddressTypeIPv4:
		return 0
	case discoveryv1.AddressTypeIPv6:
		return 1
	default:
		return 2
	}
}

// endpointState says what an endpoint's conditions come to. The API says an unset ready means ready, and a terminating endpoint is never ready.
func endpointState(conditions discoveryv1.EndpointConditions) string {
	switch {
	case conditions.Terminating != nil && *conditions.Terminating:
		return "terminating"
	case conditions.Ready == nil || *conditions.Ready:
		return "ready"
	default:
		return "notReady"
	}
}

// serviceEndpointCounts reads the EndpointSlices the endpoint controller keeps for a Service (the label `kubernetes.io/service-name`) and counts the endpoints of the first address family they have, by what their conditions say.
func serviceEndpointCounts(ctx context.Context, client *clients.ClientSet, namespace, service string) (map[string]any, error) {
	list, err := client.KubeClient.DiscoveryV1().EndpointSlices(namespace).List(ctx, metav1.ListOptions{LabelSelector: discoveryv1.LabelServiceName + "=" + service, Limit: networkSlices})
	if err != nil {
		state, failure := listState(ctx, err)
		if failure != nil {
			return nil, failure
		}
		return map[string]any{"state": state}, nil
	}
	family := discoveryv1.AddressType("")
	for i := range list.Items {
		if kind := list.Items[i].AddressType; family == "" || addressRank(kind) < addressRank(family) {
			family = kind
		}
	}
	counts := map[string]int64{}
	total, slicesCount := int64(0), 0
	for i := range list.Items {
		slice := &list.Items[i]
		if slice.AddressType != family {
			continue
		}
		slicesCount++
		for _, endpoint := range slice.Endpoints {
			counts[endpointState(endpoint.Conditions)]++
			total++
		}
	}
	return map[string]any{
		"state": "ok", "total": total, "ready": counts["ready"], "notReady": counts["notReady"], "terminating": counts["terminating"],
		"slices": int64(slicesCount), "truncated": list.Continue != "",
	}, nil
}
