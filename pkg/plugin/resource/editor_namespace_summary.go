package resource

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/utils/ptr"
)

// namespaceSummaryAction is the read that says what a Namespace holds: how many objects of each kind. What needs attention in it is the checks' to say (the page reads their findings). It answers for ONE Namespace, from the API server as of now, and
// nothing it answers is derived anywhere else: the page of a Namespace draws it as it is. It follows the kinds it counts (followNamespaceSummary), so a host runs it again when one of them changes in the Namespace. What a Namespace's
// ResourceQuotas and LimitRanges say is another read (namespaceLimitsAction), which nothing follows, so that a change in the Namespace does not read them again.
//
// What it holds to:
//   - Counts read no object body. A kind is counted from the metadata of its objects (never a Secret's data, never a Pod's spec), by the pages that follow each other until the server says there is no other, at most namespaceCountPages pages of
//     namespaceListLimit. A count is whole only when the pages ended: the server's estimate of what remains (`RemainingItemCount`) is an estimate and is never added, so a kind with more says it is `atLeast` what was read.
//   - Each part is read on its own, as the person asking: a kind that the user may not list is `forbidden`, one the cluster does not serve is left out, and one that could not be read is `unavailable`. One refused part loses no other, and none is ever drawn as a zero.
//   - Only for the Namespace the person was shown: a request that names an incarnation is refused for another one.
//   - Errors that say nothing the cluster said (`editorSafeError`).
const namespaceSummaryAction = "kubernetes.namespace-summary.v1"

// namespaceLimitsAction is the read that says what a Namespace's ResourceQuotas and LimitRanges hold: what is used of each quota and what each range bounds. It declares nothing to follow: a host reads it when a page opens it and when a person
// asks again, and a change of the objects the summary follows does not read it again. It holds to what the summary holds to: one Namespace, the one the person was shown, each part read on its own, and no error that says what the cluster said.
const namespaceLimitsAction = "kubernetes.namespace-limits.v1"

const (
	namespaceType = "k8s:/namespaces"
	// namespaceDimension is the dimension of a namespaced kind's scope that the name of a Namespace is the value of.
	namespaceDimension = "namespace"
	// namespaceListLimit is how many objects one read of a kind takes: the page of a count, a quota or a limit range.
	namespaceListLimit = 500
	// namespaceCountPages is how many pages a count follows when the server does not say how many remain.
	namespaceCountPages = 10
	// namespaceReads is how many reads of the API server are made at once.
	namespaceReads = 4
)

// namespaceCounted are the kinds a Namespace is counted by, in the order the page says them.
var namespaceCounted = []struct {
	Type, Kind string
	Resource   schema.GroupVersionResource
}{
	{"k8s:/pods", "Pod", corev1.SchemeGroupVersion.WithResource("pods")},
	{"k8s:apps/deployments", "Deployment", appsv1.SchemeGroupVersion.WithResource("deployments")},
	{"k8s:apps/statefulsets", "StatefulSet", appsv1.SchemeGroupVersion.WithResource("statefulsets")},
	{"k8s:apps/daemonsets", "DaemonSet", appsv1.SchemeGroupVersion.WithResource("daemonsets")},
	{"k8s:batch/jobs", "Job", batchv1.SchemeGroupVersion.WithResource("jobs")},
	{"k8s:batch/cronjobs", "CronJob", batchv1.SchemeGroupVersion.WithResource("cronjobs")},
	{"k8s:/services", "Service", corev1.SchemeGroupVersion.WithResource("services")},
	{"k8s:networking.k8s.io/ingresses", "Ingress", schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}},
	{"k8s:/configmaps", "ConfigMap", corev1.SchemeGroupVersion.WithResource("configmaps")},
	{"k8s:/secrets", "Secret", corev1.SchemeGroupVersion.WithResource("secrets")},
	{"k8s:/persistentvolumeclaims", "PersistentVolumeClaim", corev1.SchemeGroupVersion.WithResource("persistentvolumeclaims")},
	{"k8s:/serviceaccounts", "ServiceAccount", corev1.SchemeGroupVersion.WithResource("serviceaccounts")},
	{"k8s:rbac.authorization.k8s.io/roles", "Role", schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}},
	{"k8s:rbac.authorization.k8s.io/rolebindings", "RoleBinding", schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}},
	{"k8s:networking.k8s.io/networkpolicies", "NetworkPolicy", schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}},
	{"k8s:autoscaling/horizontalpodautoscalers", "HorizontalPodAutoscaler", schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}},
}

// namespaceSummaryIntervalMs is the least time between two runs of the summary that a change causes (`Descriptor.MinIntervalMs`): the summary is several reads of the API server, and a busy
// cluster changes many times a second.
const namespaceSummaryIntervalMs = 2000

// followNamespaceSummary declares what the summary of a Namespace follows, for the connection whose types are served: the kinds it counts that the connection has, in the Namespace the
// summary is for (`FollowNamed` by the dimension `namespace`), so that a host runs it again when an object of one of them is added, changed or removed there, and never on a timer. The
// declaration is the connection's because a type that the connection does not serve is refused by the host, and the summary leaves such a kind out. A Namespace is not followed itself: the
// answer does not say what its record says. The quotas and the limit ranges are not part of this read (namespaceLimitsAction), so that a change in the Namespace does not read them again.
func followNamespaceSummary(descriptors []sdkaction.Descriptor, served map[string]nativeType) {
	types := make([]string, 0, len(namespaceCounted))
	for _, counted := range namespaceCounted {
		if binding, ok := served[counted.Type]; ok && slices.ContainsFunc(binding.Descriptor.QueryDimensions, func(dimension resourcev2.Dimension) bool { return dimension.Name == namespaceDimension }) {
			types = append(types, counted.Type)
		}
	}
	if len(types) == 0 {
		return
	}
	for i := range descriptors {
		if descriptors[i].ID == namespaceSummaryAction {
			descriptors[i].Follows = &sdkaction.Follows{Types: types, Where: sdkaction.FollowNamed, Dimension: namespaceDimension}
			descriptors[i].MinIntervalMs = namespaceSummaryIntervalMs
		}
	}
}

func namespaceLimitsDescriptor() sdkaction.Descriptor {
	state := sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Enum: []string{"ok", "forbidden", "unavailable"}, Description: "Whether the part was read: `forbidden` when the user may not read it, `unavailable` when the read failed."}
	return sdkaction.Descriptor{
		ID:          namespaceLimitsAction,
		Label:       "Namespace quotas and limit ranges",
		Description: "Reads what this Namespace's ResourceQuotas and LimitRanges hold: what is used of each quota and what each range bounds.",
		Icon:        "layout-dashboard",
		Group:       "inspection",
		Order:       31,
		Hidden:      true,
		Scope:       sdkaction.ScopeInstance,
		Effect:      sdkaction.EffectRead,
		ParamsSchema: &sdkaction.Schema{
			AdditionalProperties: ptr.To(false),
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"namespace":   {Type: sdkaction.SchemaString},
				"quotas":      {Type: sdkaction.SchemaObject, Description: "ResourceQuotas: `{ state, items: [{ name, scopes, resources: [{ name, hard, used, ratio }] }] }`."},
				"limitRanges": {Type: sdkaction.SchemaObject, Description: "LimitRanges: `{ state, items: [{ name, limits: [{ type, min, max, default, defaultRequest, maxLimitRequestRatio }] }] }`."},
				"state":       state,
			},
			Required:             []string{"namespace", "quotas", "limitRanges"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

func namespaceSummaryDescriptor() sdkaction.Descriptor {
	state := sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Enum: []string{"ok", "forbidden", "unavailable"}, Description: "Whether the part was read: `forbidden` when the user may not read it, `unavailable` when the read failed."}
	return sdkaction.Descriptor{
		ID:          namespaceSummaryAction,
		Label:       "Namespace summary",
		Description: "Reads what this Namespace holds: counts by kind.",
		Icon:        "layout-dashboard",
		Group:       "inspection",
		Order:       30,
		Hidden:      true,
		Scope:       sdkaction.ScopeInstance,
		Effect:      sdkaction.EffectRead,
		ParamsSchema: &sdkaction.Schema{
			AdditionalProperties: ptr.To(false),
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"namespace": {Type: sdkaction.SchemaString},
				"counts":    {Type: sdkaction.SchemaArray, Description: "Objects by kind: `{ type, kind, state, count, atLeast }`. A kind that is not read has no `count`; a count is whole only when `atLeast` is false."},
				"state":     state,
			},
			Required:             []string{"namespace", "counts"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

// namespaceTarget checks a read of one Namespace and says which: an exact object target of the Namespace type, named by its name, with no input.
func namespaceTarget(ctx context.Context, binding nativeType, request resourcev2.ActionRequest) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if binding.Descriptor.Type != namespaceType {
		return "", resourcev2.NewError("UNSUPPORTED", "A summary is read for a Namespace")
	}
	if request.TypeTarget != nil {
		return "", resourcev2.NewError("INVALID_REQUEST", "Action requires an exact object target")
	}
	if request.Input.Kind != "" && request.Input.Kind != "null" && (request.Input.Kind != "map" || len(request.Input.Map) != 0) {
		return "", resourcev2.NewError("INVALID_REQUEST", "A Namespace summary takes no input")
	}
	name := request.Reference.Address.ID
	if len(request.Reference.Address.Scope) != 0 || name == "" || len(validation.IsDNS1123Label(name)) != 0 {
		return "", resourcev2.NewError("INVALID_REQUEST", "A summary is read for one Namespace, named by its name")
	}
	return name, nil
}

func (p *kubernetesProvider) namespaceSummaryAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	name, err := namespaceTarget(ctx, binding, request)
	if err != nil {
		return result, err
	}
	if client == nil || client.KubeClient == nil || client.MetadataClient == nil {
		return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes clients are unavailable")
	}
	summary, err := namespaceSummary(ctx, client.KubeClient, client.MetadataClient, name, request.Reference.Incarnation)
	if err != nil {
		return result, err
	}
	return resourcev2.ValueFromNative(summary)
}

func (p *kubernetesProvider) namespaceLimitsAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	name, err := namespaceTarget(ctx, binding, request)
	if err != nil {
		return result, err
	}
	if client == nil || client.KubeClient == nil {
		return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes clients are unavailable")
	}
	limits, err := namespaceLimits(ctx, client.KubeClient, name, request.Reference.Incarnation)
	if err != nil {
		return result, err
	}
	return resourcev2.ValueFromNative(limits)
}

// namespaceReadState says how a read of one part ended: nothing the user may not read and nothing the cluster does not serve is an error of the whole answer. An error of the call itself is returned as it is.
func namespaceReadState(ctx context.Context, err error) (state string, fatal error) {
	switch {
	case err == nil:
		return "ok", nil
	case ctx.Err() != nil:
		return "", ctx.Err()
	case apierrors.IsForbidden(err):
		return "forbidden", nil
	case apierrors.IsUnauthorized(err):
		return "", resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return "", err
	default:
		return "unavailable", nil
	}
}

// readNamespace reads the Namespace a page was shown, and refuses another. `incarnation`, when given, is the UID of the Namespace the person was shown.
func readNamespace(ctx context.Context, kube kubernetes.Interface, name string, incarnation *string) error {
	namespace, err := kube.CoreV1().Namespaces().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return err
	}
	if incarnation != nil && *incarnation != "" && string(namespace.UID) != *incarnation {
		return resourcev2.NewError("CONFLICT", "Namespace changed")
	}
	return nil
}

// namespaceLimits reads what a Namespace's ResourceQuotas and LimitRanges say. Each is read on its own: one that the user may not list says so and loses no other.
func namespaceLimits(ctx context.Context, kube kubernetes.Interface, name string, incarnation *string) (map[string]any, error) {
	if err := readNamespace(ctx, kube, name, incarnation); err != nil {
		return nil, err
	}
	quotas, err := namespaceQuotas(ctx, kube, name)
	if err != nil {
		return nil, err
	}
	limitRanges, err := namespaceLimitRanges(ctx, kube, name)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"namespace": name, "quotas": quotas, "limitRanges": limitRanges}, nil
}

// namespaceSummary reads the Namespace and what the page says of what it holds: the objects by kind and the workloads. `incarnation`, when given, is the UID of the Namespace the person was shown.
func namespaceSummary(ctx context.Context, kube kubernetes.Interface, meta metadata.Interface, name string, incarnation *string) (map[string]any, error) {
	if err := readNamespace(ctx, kube, name, incarnation); err != nil {
		return nil, err
	}

	var (
		wait    sync.WaitGroup
		turns   = make(chan struct{}, namespaceReads)
		mu      sync.Mutex
		fatal   error
		counts  = make([]map[string]any, len(namespaceCounted))
		present = make([]bool, len(namespaceCounted))
	)
	run := func(read func() error) {
		wait.Add(1)
		go func() {
			defer wait.Done()
			select {
			case turns <- struct{}{}:
			case <-ctx.Done():
				mu.Lock()
				fatal = errors.Join(fatal, ctx.Err())
				mu.Unlock()
				return
			}
			defer func() { <-turns }()
			if err := read(); err != nil {
				mu.Lock()
				fatal = errors.Join(fatal, err)
				mu.Unlock()
			}
		}()
	}

	for index, kind := range namespaceCounted {
		run(func() error {
			count, atLeast, err := namespaceCount(ctx, meta, kind.Resource, name)
			if apierrors.IsNotFound(err) {
				return nil // The cluster does not serve the kind: it is not one of its kinds, and is left out.
			}
			state, err := namespaceReadState(ctx, err)
			if err != nil {
				return err
			}
			entry := map[string]any{"type": kind.Type, "kind": kind.Kind, "state": state}
			if state == "ok" {
				entry["count"] = count
				entry["atLeast"] = atLeast
			}
			mu.Lock()
			counts[index], present[index] = entry, true
			mu.Unlock()
			return nil
		})
	}

	wait.Wait()
	if fatal != nil {
		return nil, fatal
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	listed := make([]any, 0, len(counts))
	for index, entry := range counts {
		if present[index] {
			listed = append(listed, entry)
		}
	}
	return map[string]any{"namespace": name, "counts": listed}, nil
}

// namespaceCount counts the objects of a resource in a Namespace from their metadata, by the pages that follow each other until the server says there is no other. The count is whole only then. The server's own estimate of what remains
// after a page (`RemainingItemCount`) is an estimate, as the API says, and is not added: a count that the pages did not reach the end of is `atLeast` what they held, and may be the count of none (a page can hold no object and still have a
// continuation), which the page says as a floor and not as a zero.
func namespaceCount(ctx context.Context, meta metadata.Interface, resource schema.GroupVersionResource, namespace string) (count int64, atLeast bool, err error) {
	options := metav1.ListOptions{Limit: namespaceListLimit}
	for range namespaceCountPages {
		list, err := meta.Resource(resource).Namespace(namespace).List(ctx, options)
		if err != nil {
			return 0, false, err
		}
		count += int64(len(list.Items))
		if list.Continue == "" {
			return count, false, nil
		}
		options.Continue = list.Continue
	}
	return count, true, nil
}

// namespaceQuotas reads the ResourceQuotas of a Namespace: for each resource it limits, what the quota allows and what is used, as the API's own quantities, and the ratio of the two where the quota allows any.
func namespaceQuotas(ctx context.Context, kube kubernetes.Interface, namespace string) (map[string]any, error) {
	list, err := kube.CoreV1().ResourceQuotas(namespace).List(ctx, metav1.ListOptions{Limit: namespaceListLimit})
	state, fatal := namespaceReadState(ctx, err)
	if fatal != nil {
		return nil, fatal
	}
	items := make([]any, 0)
	if state == "ok" {
		sort.Slice(list.Items, func(a, b int) bool { return list.Items[a].Name < list.Items[b].Name })
		for index := range list.Items {
			quota := &list.Items[index]
			names := make([]string, 0, len(quota.Status.Hard))
			for name := range quota.Status.Hard {
				names = append(names, string(name))
			}
			sort.Strings(names)
			resources := make([]any, 0, len(names))
			for _, name := range names {
				hard := quota.Status.Hard[corev1.ResourceName(name)]
				used := quota.Status.Used[corev1.ResourceName(name)]
				entry := map[string]any{"name": name, "hard": hard.String(), "used": used.String()}
				if hard.Sign() > 0 {
					entry["ratio"] = used.AsApproximateFloat64() / hard.AsApproximateFloat64()
				}
				resources = append(resources, entry)
			}
			scopes := make([]any, 0, len(quota.Spec.Scopes))
			for _, scope := range quota.Spec.Scopes {
				scopes = append(scopes, string(scope))
			}
			if selector := quota.Spec.ScopeSelector; selector != nil {
				for _, expression := range selector.MatchExpressions {
					words := string(expression.ScopeName) + " " + string(expression.Operator)
					if len(expression.Values) != 0 {
						words += " " + strings.Join(expression.Values, ", ")
					}
					scopes = append(scopes, words)
				}
			}
			items = append(items, map[string]any{"name": quota.Name, "scopes": scopes, "resources": resources})
		}
	}
	return map[string]any{"state": state, "items": items}, nil
}

// namespaceLimitRanges reads the LimitRanges of a Namespace: each limit's type and, for each resource it bounds, the quantities as the API states them.
func namespaceLimitRanges(ctx context.Context, kube kubernetes.Interface, namespace string) (map[string]any, error) {
	list, err := kube.CoreV1().LimitRanges(namespace).List(ctx, metav1.ListOptions{Limit: namespaceListLimit})
	state, fatal := namespaceReadState(ctx, err)
	if fatal != nil {
		return nil, fatal
	}
	items := make([]any, 0)
	if state == "ok" {
		sort.Slice(list.Items, func(a, b int) bool { return list.Items[a].Name < list.Items[b].Name })
		for index := range list.Items {
			limits := make([]any, 0, len(list.Items[index].Spec.Limits))
			for _, limit := range list.Items[index].Spec.Limits {
				entry := map[string]any{"type": string(limit.Type)}
				for key, quantities := range map[string]corev1.ResourceList{"min": limit.Min, "max": limit.Max, "default": limit.Default, "defaultRequest": limit.DefaultRequest, "maxLimitRequestRatio": limit.MaxLimitRequestRatio} {
					if len(quantities) == 0 {
						continue
					}
					entry[key] = resourceListNative(quantities)
				}
				limits = append(limits, entry)
			}
			items = append(items, map[string]any{"name": list.Items[index].Name, "limits": limits})
		}
	}
	return map[string]any{"state": state, "items": items}, nil
}

func resourceListNative(quantities corev1.ResourceList) map[string]any {
	native := make(map[string]any, len(quantities))
	for name, quantity := range quantities {
		native[string(name)] = quantity.String()
	}
	return native
}
