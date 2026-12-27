package resourcers

import (
	"context"
	"errors"
	"fmt"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"
)

// rolloutReadyPods counts the intersection of this restart's pods and Ready pods.
// Workload status counters cannot distinguish old ready pods from updated ready pods.
func rolloutReadyPods(ctx context.Context, client kubernetes.Interface, kind string, workload metav1.Object, restartedAt string) (int32, error) {
	if workload.GetUID() == "" || restartedAt == "" {
		return 0, nil
	}
	options := metav1.ListOptions{}
	var selector *metav1.LabelSelector
	switch object := workload.(type) {
	case *appsv1.Deployment:
		selector = object.Spec.Selector
	case *appsv1.StatefulSet:
		selector = object.Spec.Selector
	case *appsv1.DaemonSet:
		selector = object.Spec.Selector
	}
	if selector != nil {
		labels, err := metav1.LabelSelectorAsSelector(selector)
		if err != nil {
			return 0, err
		}
		options.LabelSelector = labels.String()
	}
	owners := map[types.UID]bool{workload.GetUID(): true}
	if kind == "Deployment" {
		owners = make(map[types.UID]bool)
		replicas, err := client.AppsV1().ReplicaSets(workload.GetNamespace()).List(ctx, options)
		if err != nil {
			return 0, err
		}
		for i := range replicas.Items {
			replica := &replicas.Items[i]
			owner := metav1.GetControllerOf(replica)
			if owner != nil && owner.UID == workload.GetUID() && owner.Kind == "Deployment" {
				owners[replica.UID] = true
			}
		}
	}
	pods, err := client.CoreV1().Pods(workload.GetNamespace()).List(ctx, options)
	if err != nil {
		return 0, err
	}
	var ready int32
	for i := range pods.Items {
		pod := &pods.Items[i]
		owner := metav1.GetControllerOf(pod)
		ownerKind := kind
		if kind == "Deployment" {
			ownerKind = "ReplicaSet"
		}
		if owner == nil || owner.Kind != ownerKind || !owners[owner.UID] || pod.DeletionTimestamp != nil || pod.Annotations["kubectl.kubernetes.io/restartedAt"] != restartedAt {
			continue
		}
		for _, condition := range pod.Status.Conditions {
			if condition.Type == corev1.PodReady && condition.Status == corev1.ConditionTrue {
				ready++
				break
			}
		}
	}
	return ready, nil
}

type rolloutObservation struct {
	event watch.Event
	err   error
}

var (
	errRolloutUnexpected          = errors.New("unexpected rollout watch event")
	errRolloutWatchClosed         = errors.New("rollout watch closed")
	errRolloutObservationDeadline = errors.New("rollout observation deadline exceeded")
)

const (
	rolloutObservationWindow = 5 * time.Minute
	// rolloutContactWindow is how long a rollout is followed while no read of it succeeds.
	rolloutContactWindow = 5 * time.Minute
	// rolloutSlowCheck is the pause between two reads of a rollout while its watch lives, for what a watch can miss.
	rolloutSlowCheck = time.Minute
	// rolloutSlowest is how many times longer than at first the pause between two tries gets while there is no contact.
	rolloutSlowest = 10
)

// deploymentObservationWindow lets a Deployment pass its progress deadline and still finish. It ends before the action does.
const deploymentObservationWindow = sdkaction.MaxDeadlineSeconds*time.Second - time.Minute

var errRolloutTargetDeleted = resource.NewError("NOT_FOUND", "The workload was deleted during the rollout.")

// observedRolloutWorkload separates a confirmed deletion of the patched workload
// from observations that cannot tell us what happened to that rollout.
func observedRolloutWorkload[T rolloutWorkload](o rolloutObservation, open bool, patched T) (workload T, err error, lost bool) {
	switch {
	case !open:
		return workload, errRolloutWatchClosed, true
	case apierrors.IsNotFound(o.err):
		return workload, errRolloutTargetDeleted, false
	case o.err != nil:
		return workload, o.err, true
	case o.event.Type == watch.Error:
		return workload, apierrors.FromObject(o.event.Object), true
	case o.event.Type == watch.Bookmark:
		return workload, nil, false
	case o.event.Type != watch.Added && o.event.Type != watch.Modified && o.event.Type != watch.Deleted:
		return workload, fmt.Errorf("%w: %q", errRolloutUnexpected, o.event.Type), true
	}

	workload, ok := o.event.Object.(T)
	if !ok {
		return workload, fmt.Errorf("%w: %T", errRolloutUnexpected, o.event.Object), true
	}
	if o.event.Type == watch.Deleted || workload.GetUID() != patched.GetUID() {
		return workload, errRolloutTargetDeleted, false
	}
	if err := checkRolloutTarget(patched, workload); err != nil {
		return workload, err, true
	}
	return workload, nil, false
}

// rolloutObservations tells each change of the workload, from its watch. The watch is opened again when the server ends
// it, after a read that says what was missed. A workload that is watched is read only each rolloutSlowCheck, and after
// each pause that comes through again: whoever receives a failure decides whether and when to try again.
func rolloutObservations[T rolloutWorkload](ctx context.Context, workloads rolloutRestartClient[T], name string, watcher watch.Interface, interval time.Duration, again <-chan time.Duration) (<-chan rolloutObservation, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	observations := make(chan rolloutObservation)
	go func() {
		defer close(observations)
		defer func() { watcher.Stop() }()
		timer := time.NewTimer(interval)
		defer timer.Stop()
		changes, opened, reopen := watcher.ResultChan(), time.Now(), interval
		for {
			var observation rolloutObservation
			select {
			case <-ctx.Done():
				return
			case pause := <-again:
				timer.Reset(pause)
				continue
			case event, ok := <-changes:
				if !ok || event.Type == watch.Error {
					changes = nil
					watcher.Stop()
					// A server that ends each watch at once is not asked in a loop.
					if reopen = min(2*reopen, rolloutSlowest*interval); time.Since(opened) >= rolloutSlowCheck {
						reopen = interval
					}
					timer.Reset(reopen)
					if !ok {
						continue
					}
				}
				observation.event = event
			case <-timer.C:
				object, err := workloads.Get(ctx, name, metav1.GetOptions{})
				observation = rolloutObservation{event: watch.Event{Type: watch.Modified, Object: object}, err: err}
				if err == nil && changes == nil {
					next, watchErr := workloads.Watch(ctx, metav1.ListOptions{FieldSelector: "metadata.name=" + name, ResourceVersion: object.GetResourceVersion()})
					if watchErr == nil {
						watcher, changes, opened = next, next.ResultChan(), time.Now()
					}
				}
				if changes == nil {
					timer.Reset(rolloutSlowest * interval)
				} else {
					timer.Reset(rolloutSlowCheck)
				}
			}
			select {
			case observations <- observation:
			case <-ctx.Done():
				return
			}
		}
	}()
	return observations, cancel
}
