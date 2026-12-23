package signals

import (
	"context"
	"errors"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
)

const (
	listPage = 500
	// maxListed is the most objects of a namespace that are looked through for a workload's pods.
	maxListed = 10_000
)

var errTooMany = errors.New("the namespace holds more objects than are looked through")

// resolve says for every subject what is read of it: itself for a Pod or a Node, and its pods for a workload, which
// are listed once for each namespace.
func (p *provider) resolve(ctx context.Context, request sdk.QueryRequest) ([]wanted, []target) {
	wants := make([]wanted, len(request.Subjects))
	var targets []target
	seen := make(map[podKey]bool)
	add := func(key podKey, ref resourcev2.ResourceReference, route resourcev2.AccessRoute) {
		if !seen[key] {
			seen[key] = true
			targets = append(targets, target{key: key, native: sdkmetric.ResourceMetricTarget{Reference: ref, Route: route}})
		}
	}
	var workloads []int
	for i, subject := range request.Subjects {
		ref := subject.Subject.Reference
		if ref == nil || subject.Subject.Part != nil || subject.PluginID != pluginID {
			wants[i].status = sdk.StatusUnsupported
			continue
		}
		resource := ref.Address.Type
		switch resource {
		case resourcePods, resourceNodes, resourceDeployments, resourceStatefulSets, resourceDaemonSets, resourceReplicaSets, resourceJobs:
		default:
			wants[i].status = sdk.StatusUnsupported
			continue
		}
		namespace, name, ok := identity(request.Connection, subject, resource)
		if !ok {
			wants[i].status = sdk.StatusInvalidContext
			continue
		}
		if resource != resourcePods && resource != resourceNodes {
			workloads = append(workloads, i)
			continue
		}
		key := podKey{resource, namespace, name, incarnation(ref)}
		wants[i].keys = []podKey{key}
		add(key, *ref, subject.Subject.Route)
	}
	if len(workloads) == 0 {
		return wants, targets
	}
	err := p.cluster(ctx, request.Subjects[0].Subject.Route, func(ctx context.Context, client kubernetes.Interface) error {
		listed := lists{client: client, pods: map[string]listing[corev1.Pod]{}, replicaSets: map[string]listing[appsv1.ReplicaSet]{}}
		for _, i := range workloads {
			subject := request.Subjects[i]
			ref := subject.Subject.Reference
			namespace, name, _ := identity(request.Connection, subject, ref.Address.Type)
			pods, err := listed.of(ctx, ref, namespace, name)
			if err != nil {
				wants[i].status = statusOf(err)
				continue
			}
			wants[i].total = true
			for _, pod := range pods {
				key := podKey{resourcePods, namespace, pod.Name, string(pod.UID)}
				wants[i].keys = append(wants[i].keys, key)
				uid := string(pod.UID)
				add(key, resourcev2.ResourceReference{
					Address: resourcev2.ResourceAddress{
						Provider: resourceProvider, Authority: ref.Address.Authority, Type: resourcePods,
						Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}, ID: pod.Name,
					},
					Incarnation: &uid,
				}, subject.Subject.Route)
			}
		}
		return nil
	})
	if err != nil {
		for _, i := range workloads {
			if !wants[i].total && wants[i].status == "" {
				wants[i].status = sdk.StatusFailed
			}
		}
	}
	return wants, targets
}

func incarnation(ref *resourcev2.ResourceReference) string {
	if ref.Incarnation == nil {
		return ""
	}
	return *ref.Incarnation
}

// statusOf says why a workload's pods are not known.
func statusOf(err error) sdk.Status {
	switch {
	case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err):
		return sdk.StatusDenied
	case apierrors.IsNotFound(err):
		return sdk.StatusMissing
	}
	return sdk.StatusFailed
}

type listing[T any] struct {
	items []T
	err   error
}

// lists holds what was listed of each namespace for one query.
type lists struct {
	client      kubernetes.Interface
	pods        map[string]listing[corev1.Pod]
	replicaSets map[string]listing[appsv1.ReplicaSet]
}

// of returns the pods of the workload that still run, by the rule that its logs are read by. A pod that has
// succeeded or failed uses nothing, and is not part of what the workload uses now.
func (l *lists) of(ctx context.Context, ref *resourcev2.ResourceReference, namespace, name string) ([]*corev1.Pod, error) {
	uid := types.UID(incarnation(ref))
	if uid == "" {
		var err error
		if uid, err = l.uid(ctx, ref.Address.Type, namespace, name); err != nil {
			return nil, err
		}
	}
	workload := pluginlogs.Workload{Resource: ref.Address.Type, Name: name, UID: uid}
	if workload.Resource == resourceDeployments {
		sets := l.listReplicaSets(ctx, namespace)
		switch {
		case apierrors.IsForbidden(sets.err):
			workload.ByName = true
		case sets.err != nil:
			return nil, sets.err
		}
		workload.ReplicaSets = map[types.UID]bool{}
		for i := range sets.items {
			if owner := metav1.GetControllerOf(&sets.items[i]); owner != nil && owner.UID == uid {
				workload.ReplicaSets[sets.items[i].UID] = true
			}
		}
	}
	pods := l.listPods(ctx, namespace)
	if pods.err != nil {
		return nil, pods.err
	}
	var out []*corev1.Pod
	for i := range pods.items {
		pod := &pods.items[i]
		if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
			continue
		}
		var controller types.UID
		var replicaSet string
		if owner := metav1.GetControllerOf(pod); owner != nil {
			controller = owner.UID
			if owner.Kind == "ReplicaSet" {
				replicaSet = owner.Name
			}
		}
		if workload.Owns(controller, replicaSet, pod.Labels["pod-template-hash"]) {
			out = append(out, pod)
		}
	}
	return out, nil
}

func (l *lists) uid(ctx context.Context, resource, namespace, name string) (types.UID, error) {
	var object metav1.Object
	var err error
	apps := l.client.AppsV1()
	switch resource {
	case resourceDeployments:
		object, err = apps.Deployments(namespace).Get(ctx, name, metav1.GetOptions{})
	case resourceStatefulSets:
		object, err = apps.StatefulSets(namespace).Get(ctx, name, metav1.GetOptions{})
	case resourceDaemonSets:
		object, err = apps.DaemonSets(namespace).Get(ctx, name, metav1.GetOptions{})
	case resourceReplicaSets:
		object, err = apps.ReplicaSets(namespace).Get(ctx, name, metav1.GetOptions{})
	default:
		object, err = l.client.BatchV1().Jobs(namespace).Get(ctx, name, metav1.GetOptions{})
	}
	if err != nil {
		return "", err
	}
	return object.GetUID(), nil
}

func (l *lists) listPods(ctx context.Context, namespace string) listing[corev1.Pod] {
	held, ok := l.pods[namespace]
	if ok {
		return held
	}
	options := metav1.ListOptions{Limit: listPage}
	for {
		page, err := l.client.CoreV1().Pods(namespace).List(ctx, options)
		if err != nil {
			held = listing[corev1.Pod]{err: err}
			break
		}
		held.items = append(held.items, page.Items...)
		if page.Continue == "" {
			break
		}
		if len(held.items) >= maxListed {
			held = listing[corev1.Pod]{err: errTooMany}
			break
		}
		options.Continue = page.Continue
	}
	l.pods[namespace] = held
	return held
}

func (l *lists) listReplicaSets(ctx context.Context, namespace string) listing[appsv1.ReplicaSet] {
	held, ok := l.replicaSets[namespace]
	if ok {
		return held
	}
	options := metav1.ListOptions{Limit: listPage}
	for {
		page, err := l.client.AppsV1().ReplicaSets(namespace).List(ctx, options)
		if err != nil {
			held = listing[appsv1.ReplicaSet]{err: err}
			break
		}
		held.items = append(held.items, page.Items...)
		if page.Continue == "" {
			break
		}
		if len(held.items) >= maxListed {
			held = listing[appsv1.ReplicaSet]{err: errTooMany}
			break
		}
		options.Continue = page.Continue
	}
	l.replicaSets[namespace] = held
	return held
}
