package resourcers

import (
	"cmp"
	"context"
	"fmt"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
)

// StatefulSetResourcer wraps KubernetesResourcerBase for CRUD and adds
// statefulset-specific actions: restart, scale.
type StatefulSetResourcer struct {
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewStatefulSetResourcer creates a StatefulSetResourcer for apps::v1::StatefulSet.
func NewStatefulSetResourcer(logger *zap.SugaredLogger, opts ...Option) *StatefulSetResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		appsv1.SchemeGroupVersion.WithResource("statefulsets"),
		opts...,
	)
	return &StatefulSetResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("StatefulSetResourcer"),
	}
}

// ====================== ACTION INTERFACE ====================== //

func (s *StatefulSetResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "restart",
			Keywords:     []string{"restart", "redeploy"},
			Label:        "Rollout Restart",
			Description:  "Restart all pods in this statefulset via a rolling update",
			Icon:         "refresh",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "rollout",
			Order:        10,
			Bulk:         true,
			Presentation: &sdkaction.Presentation{Primary: true},
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Streaming:    true,
			// It says itself when it can follow no longer.
			DeadlineSeconds: sdkaction.MaxDeadlineSeconds,
			Cancellation:    sdkaction.CancellationDetach,
			Confirmation:    rolloutRestartConfirmation(),
		},
		{
			ID:           "rollout-restart",
			Keywords:     []string{"restart", "redeploy"},
			Label:        "Restart",
			Description:  "Restart all pods via a rolling update and return immediately; read the object to follow the rollout.",
			Icon:         "refresh",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "rollout",
			Order:        20,
			Presentation: &sdkaction.Presentation{Palette: new(false), AgentOnly: true},
			Confirmation: rolloutRestartConfirmation(),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		{
			ID:          "scale",
			Keywords:    []string{"replicas", "resize"},
			Label:       "Scale",
			Description: "Change the number of replicas",
			Icon:        "scaling",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectWrite,
			Group:       "scheduling",
			Order:       10,
			Preview:     sdkaction.PreviewDryRun,
			FormState:   scaleStateAction,
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"replicas": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("0"), Maximum: sdkaction.Number("2147483647")},
				},
				Required:             []string{"replicas"},
				AdditionalProperties: new(false),
			},
		},
		scaleStateDescriptor(),
	}, nil
}

func (s *StatefulSetResourcer) ExecuteAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	switch input.Action {
	case "rollout-restart":
		return s.executeRestart(ctx, client, input)
	case "scale":
		return s.executeScale(ctx, client, input)
	case scaleStateAction:
		return scaleState(ctx, client, input, "StatefulSet")
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// PreviewAction answers a dry run of the actions that are one patch of the StatefulSet:
// the patch the write sends, sent with a server-side dry run. It is served for exactly
// the actions whose descriptor declares a preview, and never calls ExecuteAction.
func (s *StatefulSetResourcer) PreviewAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (preview sdkaction.Preview, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, s.log, "statefulset", input.Action, true, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return sdkaction.Preview{}, scopeErr
	}
	var patch nativePatch
	var replicas int32
	switch input.Action {
	case "rollout-restart":
		patch = rolloutRestartPatch(input, restartedAtMarker)
	case "scale":
		var patchErr error
		if patch, replicas, patchErr = scalePatch(input); patchErr != nil {
			return sdkaction.Preview{}, patchErr
		}
	default:
		return sdkaction.Preview{}, resource.NewError("UNSUPPORTED", "This action does not answer a dry run")
	}
	diagnostic.stage, diagnostic.operation = "execution", "dry_run"
	return previewPatch(ctx, client.KubeClient.AppsV1().StatefulSets(namespace), s.GroupVersionResource(),
		input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch, func(*appsv1.StatefulSet) []string {
			if input.Action != "scale" {
				return nil
			}
			return scaleWarnings(ctx, client.KubeClient, namespace, "StatefulSet", input.Reference.Address.ID, replicas)
		})
}

func (s *StatefulSetResourcer) StreamAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) error {
	switch input.Action {
	case "restart":
		return s.streamRestart(ctx, client, input, stream)
	default:
		return &resource.ResourceOperationError{Code: "UNSUPPORTED", Title: "Unsupported operation", Message: "This action does not support streaming."}
	}
}

// ====================== ACTION IMPLEMENTATIONS ====================== //

func (s *StatefulSetResourcer) executeRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, s.log, "statefulset", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	if _, err := patchRolloutRestart(ctx, apps.StatefulSets(namespace), rolloutRESTClient(apps), input); err != nil {
		return resource.Value{}, fmt.Errorf("failed to restart statefulset %s: %w", input.Reference.Address.ID, err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Rollout restart initiated for statefulset %s", input.Reference.Address.ID),
	})
}

func (s *StatefulSetResourcer) streamRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) (resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, s.log, "statefulset", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	workloads := apps.StatefulSets(namespace)
	patched, err := patchRolloutRestart(ctx, workloads, rolloutRESTClient(apps), input)
	if err != nil {
		return err
	}

	watcher, err := openRolloutWatch(ctx, workloads, input, patched, diagnostic, stream)
	if err != nil {
		return err
	}
	defer watcher.Stop()

	ctx, cancel := context.WithTimeoutCause(ctx, rolloutObservationWindow, errRolloutObservationDeadline)
	defer cancel()
	diagnostic.operation = "observe"
	observations, stopObserving := rolloutObservations(ctx, workloads, input.Reference.Address.ID, watcher, time.Second, diagnostic.again)
	defer stopObserving()
	var lastProgress [6]int32
	progressEmitted := false
	for {
		select {
		case <-ctx.Done():
			return diagnostic.observationLost(ctx, stream, ctx.Err())

		case observation, ok := <-observations:
			sts, err, lost := observedRolloutWorkload(observation, ok, patched)
			if err != nil {
				if lost && diagnostic.goesOn(ctx, stream, err) {
					continue
				}
				if lost {
					return diagnostic.observationLost(ctx, stream, err)
				}
				return err
			}
			if observation.event.Type != watch.Modified {
				continue
			}
			if sts.Generation < patched.Generation || sts.Status.ObservedGeneration < patched.Generation || sts.Status.ObservedGeneration < sts.Generation {
				diagnostic.waits = "" // It was of the generation before.
				progressEmitted = progressEmitted && !diagnostic.heard()
				continue
			}

			desired := int32(1)
			if sts.Spec.Replicas != nil {
				desired = *sts.Spec.Replicas
			}
			// due are the replicas that the restart replaces by itself, and held says why the others stay as they are.
			due, held := statefulSetDue(sts, desired)
			revised := desired == 0 || held != "" || (sts.Status.UpdateRevision != "" && sts.Status.CurrentRevision == sts.Status.UpdateRevision)
			complete := (held != "" && due == 0) ||
				(revised &&
					sts.Status.UpdatedReplicas >= due &&
					sts.Status.ReadyReplicas == desired &&
					sts.Status.Replicas == desired)
			if diagnostic.unchanged(sts, complete) {
				continue
			}
			diagnostic.operation = "list_ready_pods"
			readyPods, err := rolloutReadyPods(ctx, client.KubeClient, "StatefulSet", patched, patched.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
			if err != nil {
				if diagnostic.goesOn(ctx, stream, err) {
					continue
				}
				return diagnostic.observationLost(ctx, stream, err)
			}
			diagnostic.operation = "observe"
			progressEmitted = progressEmitted && !diagnostic.heard()
			diagnostic.read = sts.ResourceVersion

			diagnostic.waits = ""
			if held != "" && held != waitsForDeletes && sts.Status.UpdatedReplicas >= due && readyPods >= due && sts.Status.ReadyReplicas < desired {
				diagnostic.waits = held + ". A held replica is not ready."
			}

			snapshot := [6]int32{desired, due, readyPods, sts.Status.UpdatedReplicas, sts.Status.ReadyReplicas, sts.Status.Replicas}
			if !progressEmitted || snapshot != lastProgress {
				diagnostic.operation = "emit_progress"
				progress, err := nativeActionEventValue(map[string]interface{}{
					"ready":   sts.Status.ReadyReplicas,
					"desired": desired,
					"updated": sts.Status.UpdatedReplicas,
					"message": fmt.Sprintf("%d/%d replicas ready", sts.Status.ReadyReplicas, desired),
				})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				told := rolloutActivity("StatefulSet", input.Reference.Address.ID, sts.Status.UpdatedReplicas, sts.Status.ReadyReplicas, sts.Status.Replicas, due, readyPods, "replicas", false)
				told.Message = diagnostic.waits
				if sts.Spec.UpdateStrategy.Type == appsv1.OnDeleteStatefulSetStrategyType {
					told.Message = waitsForDeletes
				}
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventProgress, Data: progress, Activity: told}:
					diagnostic.told = told
					lastProgress, progressEmitted = snapshot, true
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
			}
			diagnostic.operation = "observe"

			if complete && readyPods >= due {
				diagnostic.operation = "emit_complete"
				told := rolloutActivity("StatefulSet", input.Reference.Address.ID, sts.Status.UpdatedReplicas, sts.Status.ReadyReplicas, sts.Status.Replicas, due, readyPods, "replicas", true)
				if held != "" {
					told.Message = cmp.Or(diagnostic.waits, held)
				}
				result, err := nativeActionEventValue(map[string]interface{}{"message": told.Message})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventComplete, Data: result, Activity: told}:
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
				return nil
			}
		}
	}
}

// statefulSetDue is how many of the desired replicas a rollout replaces by itself, and what is said of the others: a partition holds the
// replicas below it, and OnDelete all of them, until a person moves it (as replicaHealth has it).
func statefulSetDue(sts *appsv1.StatefulSet, desired int32) (due int32, held string) {
	strategy := sts.Spec.UpdateStrategy
	switch {
	case desired == 0:
	case strategy.Type == appsv1.OnDeleteStatefulSetStrategyType:
		return 0, waitsForDeletes
	case strategy.RollingUpdate != nil && strategy.RollingUpdate.Partition != nil && *strategy.RollingUpdate.Partition > 0:
		partition := *strategy.RollingUpdate.Partition
		return max(0, desired-partition), fmt.Sprintf("%d of %d updated, held by partition %d", sts.Status.UpdatedReplicas, desired, partition)
	}
	return desired, ""
}

func (s *StatefulSetResourcer) executeScale(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, s.log, "statefulset", "scale", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	patch, replicaCount, patchErr := scalePatch(input)
	if patchErr != nil {
		return resource.Value{}, patchErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.AppsV1().RESTClient())
	_, err := client.KubeClient.AppsV1().StatefulSets(namespace).Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch.write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to scale statefulset %s: %w", input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("StatefulSet %s scaled to %d replicas", input.Reference.Address.ID, replicaCount),
	})
}
