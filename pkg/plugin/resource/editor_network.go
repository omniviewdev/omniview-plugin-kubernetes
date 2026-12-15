package resource

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
)

// The two reads of the Overviews of a Service and of a NetworkPolicy that are about OTHER objects and that no edge of the history can state: a selector is not a reference, and the history records references only (a field that names its targets).
//
//   - `kubernetes.service-network.v1`, on a Service: the Pods its selector finds, and what its EndpointSlices say of each endpoint: ready, not ready or terminating.
//   - `kubernetes.network-policy-pods.v1`, on a NetworkPolicy: the Pods its pod selector finds in its namespace.
//
// Both read the cluster each time they are asked (a point read of the object and a list with the object's own selector, in its own namespace), keep nothing and take nothing from the caller but the object's identity: the selector is the one the cluster holds, never
// one the caller sends. A part the credential may not list is said as such (`forbidden`) and never as a count of none. The page asks again when the object, or the history of the connection, says that something changed (the plugin has no subscribable action:
// backend catalog UB1-8).
const (
	serviceNetworkAction    = "kubernetes.service-network.v1"
	networkPolicyPodsAction = "kubernetes.network-policy-pods.v1"

	// networkItems is how many Pods an answer lists: the counts are of all of them (up to the page bound below), the rows of the first of them in name order.
	networkItems = 50
	// networkPage and networkPages bound a list of Pods: at most this many Pods are read, and a part that had more says `truncated` and counts what it read.
	networkPage  = 250
	networkPages = 4
	// networkSlices bounds the EndpointSlices of one Service.
	networkSlices  = 500
	networkTimeout = 15 * time.Second
)

func networkDescriptors(token string, namespaced bool) []sdkaction.Descriptor {
	if !namespaced {
		return nil
	}
	var id, label, description string
	switch token {
	case "k8s:/services":
		id, label, description = serviceNetworkAction, "Service endpoints and Pods", "Reads the Pods this Service's selector finds and what its EndpointSlices say of each endpoint."
	case "k8s:networking.k8s.io/networkpolicies":
		id, label, description = networkPolicyPodsAction, "Pods a policy selects", "Reads the Pods this NetworkPolicy's pod selector finds in its namespace."
	default:
		return nil
	}
	return []sdkaction.Descriptor{{
		ID: id, Label: label, Description: description, Icon: "network", Hidden: true,
		Group: "inspection", Order: 30, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
	}}
}

// networkAction runs after `editorAction` has admitted the call: the action is declared for this type, the client exists and the target is one object of one namespace.
func networkAction(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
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
	switch request.Action {
	case serviceNetworkAction:
		return serviceNetwork(ctx, client, namespace, name, *request.Reference.Incarnation)
	default:
		return networkPolicyPods(ctx, client, namespace, name, *request.Reference.Incarnation)
	}
}

func serviceNetwork(ctx context.Context, client *clients.ClientSet, namespace, name, incarnation string) (resourcev2.Value, error) {
	service, err := client.KubeClient.CoreV1().Services(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, networkRefusal(err)
	}
	if string(service.UID) != incarnation {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Service changed")
	}
	answer := map[string]any{}
	if len(service.Spec.Selector) != 0 {
		part, err := selectedPods(ctx, client, namespace, labels.SelectorFromSet(service.Spec.Selector))
		if err != nil {
			return resourcev2.Value{}, err
		}
		answer["pods"] = part
	}
	part, err := serviceEndpoints(ctx, client, namespace, name)
	if err != nil {
		return resourcev2.Value{}, err
	}
	answer["endpoints"] = part
	return resourcev2.ValueFromNative(answer)
}

func networkPolicyPods(ctx context.Context, client *clients.ClientSet, namespace, name, incarnation string) (resourcev2.Value, error) {
	policy, err := client.KubeClient.NetworkingV1().NetworkPolicies(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, networkRefusal(err)
	}
	if string(policy.UID) != incarnation {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "NetworkPolicy changed")
	}
	// An empty pod selector selects every Pod of the namespace, which is what `LabelSelectorAsSelector` makes of it.
	selector, err := metav1.LabelSelectorAsSelector(&policy.Spec.PodSelector)
	if err != nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The policy's pod selector is not valid")
	}
	part, err := selectedPods(ctx, client, namespace, selector)
	if err != nil {
		return resourcev2.Value{}, err
	}
	return resourcev2.ValueFromNative(map[string]any{"pods": part})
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

type podRow struct {
	name, phase, containers string
	ready                   bool
}

// podPhase is the word the Pods table shows: Terminating once the Pod is being deleted, else its phase.
func podPhase(pod *corev1.Pod) string {
	if pod.DeletionTimestamp != nil {
		return "Terminating"
	}
	return string(pod.Status.Phase)
}

func podReady(pod *corev1.Pod) bool {
	for _, condition := range pod.Status.Conditions {
		if condition.Type == corev1.PodReady {
			return condition.Status == corev1.ConditionTrue
		}
	}
	return false
}

// selectedPods lists the Pods of one namespace that a selector finds, a page at a time up to a bound, and answers the counts and the first rows in name order.
func selectedPods(ctx context.Context, client *clients.ClientSet, namespace string, selector labels.Selector) (map[string]any, error) {
	var rows []podRow
	truncated := false
	options := metav1.ListOptions{LabelSelector: selector.String(), Limit: networkPage}
	for page := 0; ; page++ {
		list, err := client.KubeClient.CoreV1().Pods(namespace).List(ctx, options)
		if err != nil {
			state, failure := listState(ctx, err)
			if failure != nil {
				return nil, failure
			}
			return map[string]any{"state": state}, nil
		}
		for i := range list.Items {
			pod := &list.Items[i]
			ready := 0
			for _, status := range pod.Status.ContainerStatuses {
				if status.Ready {
					ready++
				}
			}
			rows = append(rows, podRow{name: pod.Name, phase: podPhase(pod), ready: podReady(pod), containers: containersText(ready, len(pod.Spec.Containers))})
		}
		if list.Continue == "" {
			break
		}
		if page+1 == networkPages {
			truncated = true
			break
		}
		options.Continue = list.Continue
	}
	slices.SortFunc(rows, func(a, b podRow) int { return cmp.Compare(a.name, b.name) })
	ready := 0
	for _, row := range rows {
		if row.ready {
			ready++
		}
	}
	items := make([]any, 0, min(len(rows), networkItems))
	for _, row := range rows[:min(len(rows), networkItems)] {
		items = append(items, map[string]any{"name": row.name, "phase": row.phase, "ready": row.ready, "containers": row.containers})
	}
	return map[string]any{"state": "ok", "total": int64(len(rows)), "ready": int64(ready), "truncated": truncated, "items": items}, nil
}

func containersText(ready, total int) string {
	return strconv.Itoa(ready) + "/" + strconv.Itoa(total)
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

// serviceEndpoints reads the EndpointSlices the endpoint controller keeps for a Service (the label `kubernetes.io/service-name`) and counts the endpoints of the first address family they have, by what their conditions say.
func serviceEndpoints(ctx context.Context, client *clients.ClientSet, namespace, service string) (map[string]any, error) {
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
