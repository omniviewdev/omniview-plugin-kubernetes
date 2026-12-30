package resourcers

import (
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

// DeploymentResourcer wraps KubernetesResourcerBase for CRUD and adds
// deployment-specific actions: restart, scale, pause, resume.
type DeploymentResourcer struct {
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewDeploymentResourcer creates a DeploymentResourcer for apps::v1::Deployment.
func NewDeploymentResourcer(logger *zap.SugaredLogger, opts ...Option) *DeploymentResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		appsv1.SchemeGroupVersion.WithResource("deployments"),
		opts...,
	)
	return &DeploymentResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("DeploymentResourcer"),
	}
}

// ====================== ACTION INTERFACE ====================== //

func (d *DeploymentResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "restart",
			Keywords:     []string{"restart", "redeploy"},
			Label:        "Rollout Restart",
			Description:  "Restart all pods in this deployment via a rolling update",
			Icon:         "refresh",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "rollout",
			Order:        10,
			Bulk:         true,
			Keybinding:   "Mod+Alt+R",
			Presentation: &sdkaction.Presentation{Primary: true, Palette: new(true), Agent: nil},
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
		{
			ID:           "pause",
			Label:        "Pause Rollout",
			Description:  "Pause the current rollout",
			Icon:         "pause",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			ReversedBy:   "resume",
			Group:        "rollout",
			Order:        30,
			Availability: specFlagAvailability("kubernetes.object.v1/apps/v1", "paused", sdkaction.ConditionNotEquals, "The rollout is already paused."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		{
			ID:           "resume",
			Label:        "Resume Rollout",
			Description:  "Resume a paused rollout. Every change that waits is rolled out.",
			Icon:         "play",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Bulk:         true,
			Group:        "rollout",
			Order:        40,
			Availability: specFlagAvailability("kubernetes.object.v1/apps/v1", "paused", sdkaction.ConditionEquals, "The rollout is not paused."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		scaleStateDescriptor(),
	}, nil
}

func (d *DeploymentResourcer) ExecuteAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	switch input.Action {
	case "rollout-restart":
		return d.executeRestart(ctx, client, input)
	case "scale":
		return d.executeScale(ctx, client, input)
	case scaleStateAction:
		return scaleState(ctx, client, input, "Deployment")
	case "pause":
		return d.executePauseResume(ctx, client, input, true)
	case "resume":
		return d.executePauseResume(ctx, client, input, false)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// PreviewAction answers a dry run of the actions that are one patch of the Deployment:
// the patch the write sends, sent with a server-side dry run. It is served for exactly
// the actions whose descriptor declares a preview, and never calls ExecuteAction.
func (d *DeploymentResourcer) PreviewAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (preview sdkaction.Preview, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "deployment", input.Action, true, input)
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
	case "pause":
		patch = pausePatch(input, true)
	case "resume":
		patch = pausePatch(input, false)
	default:
		return sdkaction.Preview{}, resource.NewError("UNSUPPORTED", "This action does not answer a dry run")
	}
	diagnostic.stage, diagnostic.operation = "execution", "dry_run"
	return previewPatch(ctx, client.KubeClient.AppsV1().Deployments(namespace), d.GroupVersionResource(),
		input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch, func(before *appsv1.Deployment) []string {
			if input.Action == "scale" {
				return scaleWarnings(ctx, client.KubeClient, namespace, "Deployment", input.Reference.Address.ID, replicas)
			}
			return rolloutWarnings(ctx, client.KubeClient, input.Action, before)
		})
}

func (d *DeploymentResourcer) StreamAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) error {
	switch input.Action {
	case "restart":
		return d.streamRestart(ctx, client, input, stream)
	default:
		return &resource.ResourceOperationError{Code: "UNSUPPORTED", Title: "Unsupported operation", Message: "This action does not support streaming."}
	}
}

// ====================== ACTION IMPLEMENTATIONS ====================== //

// executeRestart patches the pod template annotation to trigger a rolling restart.
func (d *DeploymentResourcer) executeRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "deployment", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	if _, err := patchRolloutRestart(ctx, apps.Deployments(namespace), rolloutRESTClient(apps), input); err != nil {
		return resource.Value{}, fmt.Errorf("failed to restart deployment %s: %w", input.Reference.Address.ID, err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Rollout restart initiated for deployment %s", input.Reference.Address.ID),
	})
}

// streamRestart patches the annotation then watches for rollout completion.
func (d *DeploymentResourcer) streamRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) (resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "deployment", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	workloads := apps.Deployments(namespace)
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
	type progressed struct {
		counts          [6]int32
		state           resource.ActivityState
		reason, message string
	}
	var lastProgress progressed
	progressEmitted := false
	for {
		select {
		case <-ctx.Done():
			return diagnostic.observationLost(ctx, stream, ctx.Err())

		case observation, ok := <-observations:
			dep, err, lost := observedRolloutWorkload(observation, ok, patched)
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
			if dep.Generation < patched.Generation || dep.Status.ObservedGeneration < patched.Generation || dep.Status.ObservedGeneration < dep.Generation {
				progressEmitted = progressEmitted && !diagnostic.heard()
				continue
			}

			desired := int32(1)
			if dep.Spec.Replicas != nil {
				desired = *dep.Spec.Replicas
			}
			complete := dep.Status.UpdatedReplicas == desired &&
				dep.Status.AvailableReplicas == desired &&
				dep.Status.Replicas == desired
			if diagnostic.unchanged(dep, complete) {
				continue
			}
			diagnostic.operation = "list_ready_pods"
			readyPods, err := rolloutReadyPods(ctx, client.KubeClient, "Deployment", patched, patched.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
			if err != nil {
				if diagnostic.goesOn(ctx, stream, err) {
					continue
				}
				return diagnostic.observationLost(ctx, stream, err)
			}
			diagnostic.operation = "observe"
			progressEmitted = progressEmitted && !diagnostic.heard()
			diagnostic.read = dep.ResourceVersion

			state, reason, message := deploymentStands(dep)
			snapshot := progressed{[6]int32{desired, readyPods, dep.Status.UpdatedReplicas, dep.Status.ReadyReplicas, dep.Status.Replicas, dep.Status.AvailableReplicas}, state, reason, message}
			if !progressEmitted || snapshot != lastProgress {
				diagnostic.operation = "emit_progress"
				progress, err := nativeActionEventValue(map[string]interface{}{
					"ready":   dep.Status.AvailableReplicas,
					"desired": desired,
					"updated": dep.Status.UpdatedReplicas,
					"message": fmt.Sprintf("%d/%d replicas ready", dep.Status.AvailableReplicas, desired),
				})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				told := deploymentActivity(input.Reference, dep, desired, readyPods, state, reason, message)
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventProgress, Data: progress, Activity: told}:
					diagnostic.told = told
					lastProgress, progressEmitted = snapshot, true
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
			}
			diagnostic.operation = "observe"

			if complete && readyPods == desired {
				diagnostic.operation = "emit_complete"
				result, err := nativeActionEventValue(map[string]interface{}{
					"message": fmt.Sprintf("Deployment %s successfully restarted", input.Reference.Address.ID),
				})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventComplete, Data: result, Activity: deploymentActivity(input.Reference, dep, desired, readyPods, resource.ActivityDone, "", "")}:
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
				return nil
			}
		}
	}
}

// executeScale patches spec.replicas on the deployment.
func (d *DeploymentResourcer) executeScale(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "deployment", "scale", false, input)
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
	_, err := client.KubeClient.AppsV1().Deployments(namespace).Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch.write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to scale deployment %s: %w", input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Deployment %s scaled to %d replicas", input.Reference.Address.ID, replicaCount),
	})
}

// executePauseResume patches spec.paused on the deployment.
func (d *DeploymentResourcer) executePauseResume(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	paused bool,
) (result resource.Value, resultErr error) {
	action := "pause"
	if !paused {
		action = "resume"
	}
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "deployment", action, false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.AppsV1().RESTClient())
	_, err := client.KubeClient.AppsV1().Deployments(namespace).Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType,
		pausePatch(input, paused).write(), metav1.PatchOptions{},
	)
	if err != nil {
		verb := "pause"
		if !paused {
			verb = "resume"
		}
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to %s deployment %s: %w", verb, input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	verb := "paused"
	if !paused {
		verb = "resumed"
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Deployment %s rollout %s", input.Reference.Address.ID, verb),
	})
}
