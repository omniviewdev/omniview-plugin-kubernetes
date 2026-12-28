package resourcers

import (
	"context"
	"errors"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	appsv1client "k8s.io/client-go/kubernetes/typed/apps/v1"
	"k8s.io/client-go/rest"
)

const rolloutObservationLostMessage = "The restart was requested, but its outcome could not be observed."

const (
	rolloutReplacedMessage  = "Replaced by a newer rollout."
	rolloutNoContactMessage = "No contact"
)

var errRolloutTargetChanged = errors.New("requested rollout was replaced or superseded")

type rolloutWorkload interface {
	metav1.Object
	runtime.Object
}

type rolloutRestartClient[T rolloutWorkload] interface {
	Patch(context.Context, string, types.PatchType, []byte, metav1.PatchOptions, ...string) (T, error)
	Get(context.Context, string, metav1.GetOptions) (T, error)
	Watch(context.Context, metav1.ListOptions) (watch.Interface, error)
}

func rolloutRESTClient(apps appsv1client.AppsV1Interface) rest.Interface {
	if generated, ok := apps.(*appsv1client.AppsV1Client); ok {
		return generated.RESTClient()
	}
	return nil
}

func patchRolloutRestart[T rolloutWorkload](ctx context.Context, workloads rolloutRestartClient[T], restClient rest.Interface, input resource.ActionRequest) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	// The finite Kubernetes transport prevents replay of write requests. Use
	// the typed path so fake clients and native patch options remain intact.
	writeCtx, attempt := trackKubeWrite(ctx, restClient)
	patched, err := workloads.Patch(writeCtx, input.Reference.Address.ID, types.StrategicMergePatchType, rolloutRestartPatch(input, time.Now().Format(time.RFC3339Nano)).write(), metav1.PatchOptions{})
	if err != nil {
		return zero, pinnedWriteError(input, attempt, err, "The cluster may have accepted the restart, but did not confirm it.")
	}
	if err := nativeActionObjectMatches(input, patched); err != nil {
		return zero, unknownNativeWriteOutcome(err, rolloutObservationLostMessage)
	}
	return patched, nil
}

func checkRolloutTarget(patched, current metav1.Object) error {
	if current.GetUID() != patched.GetUID() {
		return errRolloutTargetChanged
	}
	if current.GetGeneration() <= patched.GetGeneration() {
		return nil
	}
	// One that was paused, resumed or scaled still rolls out the same Pods.
	if equality.Semantic.DeepEqual(rolloutTemplate(patched), rolloutTemplate(current)) {
		return nil
	}
	return errRolloutTargetChanged
}

func rolloutTemplate(workload metav1.Object) *corev1.PodTemplateSpec {
	switch object := workload.(type) {
	case *appsv1.Deployment:
		return &object.Spec.Template
	case *appsv1.StatefulSet:
		return &object.Spec.Template
	case *appsv1.DaemonSet:
		return &object.Spec.Template
	}
	return nil
}

func openRolloutWatch[T rolloutWorkload](
	ctx context.Context,
	workloads rolloutRestartClient[T],
	input resource.ActionRequest,
	patched T,
	diagnostic *rolloutDiagnostic,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) (watch.Interface, error) {
	diagnostic.stage, diagnostic.operation = "observation", "watch"
	name := input.Reference.Address.ID
	watcher, err := workloads.Watch(ctx, metav1.ListOptions{
		FieldSelector:   "metadata.name=" + name,
		ResourceVersion: patched.GetResourceVersion(),
	})
	if err != nil {
		return nil, unknownNativeWriteOutcome(err, rolloutObservationLostMessage)
	}
	if input.Reference.Incarnation != nil {
		diagnostic.operation = "get"
		current, err := workloads.Get(ctx, name, metav1.GetOptions{})
		if err == nil {
			err = checkRolloutTarget(patched, current)
		}
		if err != nil {
			watcher.Stop()
			return nil, unknownNativeWriteOutcome(err, rolloutObservationLostMessage)
		}
	}
	diagnostic.operation = "emit_ready"
	select {
	case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventReady}:
		return watcher, nil
	case <-ctx.Done():
		watcher.Stop()
		return nil, unknownNativeWriteOutcome(ctx.Err(), rolloutObservationLostMessage)
	}
}
