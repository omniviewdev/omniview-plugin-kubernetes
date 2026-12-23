package signals

import (
	"context"
	"errors"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/metadata"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
)

const (
	listPage = 500
	// maxListed is the most objects of a namespace that are looked through for a workload's pods.
	maxListed = 10_000
	// listsInFlight is the most namespaces that are listed at a time.
	listsInFlight = 4
)

// running selects the pods that use anything: a pod that no node has, and one that has succeeded or failed, use
// nothing and are no part of what a workload uses now.
const running = "spec.nodeName!=,status.phase!=Succeeded,status.phase!=Failed"

var (
	errTooMany  = errors.New("the namespace holds more objects than are looked through")
	errReplaced = errors.New("the workload is another one by now")
)

var (
	podsResource        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	replicaSetsResource = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}
	workloadResources   = map[string]schema.GroupVersionResource{
		resourceDeployments:  {Group: "apps", Version: "v1", Resource: "deployments"},
		resourceStatefulSets: {Group: "apps", Version: "v1", Resource: "statefulsets"},
		resourceDaemonSets:   {Group: "apps", Version: "v1", Resource: "daemonsets"},
		resourceReplicaSets:  replicaSetsResource,
		resourceJobs:         {Group: "batch", Version: "v1", Resource: "jobs"},
	}
)

// workload is a subject that is the sum of its pods.
type workload struct {
	subject                     int
	resource, name, incarnation string
	authority                   string
}

// statusOf says why a workload's pods are not known.
func statusOf(err error) sdk.Status {
	switch {
	case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err):
		return sdk.StatusDenied
	case apierrors.IsNotFound(err), errors.Is(err, errReplaced):
		return sdk.StatusMissing
	}
	return sdk.StatusFailed
}

type listing struct {
	items []metav1.PartialObjectMetadata
	err   error
}

// lists holds what was listed of one namespace at one time.
type lists struct {
	client    metadata.Interface
	namespace string
	held      map[schema.GroupVersionResource]listing
}

func newLists(client metadata.Interface, namespace string) *lists {
	return &lists{client: client, namespace: namespace, held: map[schema.GroupVersionResource]listing{}}
}

// owner is the rule that tells the pods of the workload, the one that its logs are read by.
func (l *lists) owner(ctx context.Context, w workload) (pluginlogs.Workload, error) {
	var none pluginlogs.Workload
	uid := types.UID(w.incarnation)
	var err error
	if uid == "" {
		if uid, err = l.uid(ctx, w); err != nil {
			return none, err
		}
	}
	owner := pluginlogs.Workload{Resource: w.resource, Name: w.name, UID: uid}
	if w.resource == resourceDeployments {
		sets, err := l.list(ctx, replicaSetsResource, "")
		switch {
		case apierrors.IsForbidden(err):
			// A pod is then told by a name, which says nothing of which Deployment of that name is asked about.
			current, err := l.uid(ctx, w)
			if err != nil {
				return none, err
			}
			if current != uid {
				return none, errReplaced
			}
			owner.ByName = true
		case err != nil:
			return none, err
		}
		owner.ReplicaSets = map[types.UID]bool{}
		for i := range sets {
			if by := metav1.GetControllerOf(&sets[i]); by != nil && by.UID == uid {
				owner.ReplicaSets[sets[i].UID] = true
			}
		}
	}
	return owner, nil
}

// members returns the pods that run and are the owner's, in the order of their names.
func (l *lists) members(ctx context.Context, owner pluginlogs.Workload) ([]podKey, error) {
	pods, err := l.list(ctx, podsResource, running)
	if err != nil {
		return nil, err
	}
	var out []podKey
	for i := range pods {
		pod := &pods[i]
		var controller types.UID
		var replicaSet string
		if by := metav1.GetControllerOf(pod); by != nil {
			controller = by.UID
			if by.Kind == "ReplicaSet" {
				replicaSet = by.Name
			}
		}
		if owner.Owns(controller, replicaSet, pod.Labels["pod-template-hash"]) {
			out = append(out, podKey{resourcePods, l.namespace, pod.Name, string(pod.UID)})
		}
	}
	slices.SortFunc(out, func(a, b podKey) int { return strings.Compare(a.name, b.name) })
	return out, nil
}

func (l *lists) uid(ctx context.Context, w workload) (types.UID, error) {
	object, err := l.client.Resource(workloadResources[w.resource]).Namespace(l.namespace).Get(ctx, w.name, metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	return object.UID, nil
}

// list lists the metadata of one resource of the namespace, once.
func (l *lists) list(ctx context.Context, resource schema.GroupVersionResource, selector string) ([]metav1.PartialObjectMetadata, error) {
	held, ok := l.held[resource]
	if ok {
		return held.items, held.err
	}
	options := metav1.ListOptions{Limit: listPage, FieldSelector: selector}
	for {
		page, err := l.client.Resource(resource).Namespace(l.namespace).List(ctx, options)
		if err != nil {
			held = listing{err: err}
			break
		}
		held.items = append(held.items, page.Items...)
		if len(held.items) > maxListed || len(held.items) == maxListed && page.Continue != "" {
			held = listing{err: errTooMany}
			break
		}
		if page.Continue == "" {
			break
		}
		options.Continue = page.Continue
	}
	l.held[resource] = held
	return held.items, held.err
}
