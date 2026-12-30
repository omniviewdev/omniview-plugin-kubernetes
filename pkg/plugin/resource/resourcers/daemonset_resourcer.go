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
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
)

// DaemonSetResourcer wraps KubernetesResourcerBase for CRUD and adds
// daemonset-specific actions: restart.
type DaemonSetResourcer struct {
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewDaemonSetResourcer creates a DaemonSetResourcer for apps::v1::DaemonSet.
func NewDaemonSetResourcer(logger *zap.SugaredLogger, opts ...Option) *DaemonSetResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		appsv1.SchemeGroupVersion.WithResource("daemonsets"),
		opts...,
	)
	return &DaemonSetResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("DaemonSetResourcer"),
	}
}

// ====================== ACTION INTERFACE ====================== //

func (d *DaemonSetResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "restart",
			Keywords:     []string{"restart", "redeploy"},
			Label:        "Rollout Restart",
			Description:  "Restart all pods in this daemonset via a rolling update",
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
	}, nil
}

func (d *DaemonSetResourcer) ExecuteAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	switch input.Action {
	case "rollout-restart":
		return d.executeRestart(ctx, client, input)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// PreviewAction answers a dry run of the rollout restart: the patch the write sends,
// sent with a server-side dry run. It is served for exactly the actions whose
// descriptor declares a preview, and never calls ExecuteAction.
func (d *DaemonSetResourcer) PreviewAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (preview sdkaction.Preview, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "daemonset", input.Action, true, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return sdkaction.Preview{}, scopeErr
	}
	if input.Action != "rollout-restart" {
		return sdkaction.Preview{}, resource.NewError("UNSUPPORTED", "This action does not answer a dry run")
	}
	diagnostic.stage, diagnostic.operation = "execution", "dry_run"
	return previewPatch(ctx, client.KubeClient.AppsV1().DaemonSets(namespace), d.GroupVersionResource(),
		input.Reference.Address.ID, k8stypes.StrategicMergePatchType, rolloutRestartPatch(input, restartedAtMarker))
}

func (d *DaemonSetResourcer) StreamAction(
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

func (d *DaemonSetResourcer) executeRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "daemonset", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	if _, err := patchRolloutRestart(ctx, apps.DaemonSets(namespace), rolloutRESTClient(apps), input); err != nil {
		return resource.Value{}, fmt.Errorf("failed to restart daemonset %s: %w", input.Reference.Address.ID, err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Rollout restart initiated for daemonset %s", input.Reference.Address.ID),
	})
}

func (d *DaemonSetResourcer) streamRestart(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) (resultErr error) {
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "daemonset", "restart", false, input)
	defer func() { diagnostic.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return scopeErr
	}
	diagnostic.stage, diagnostic.operation = "execution", "patch"
	apps := client.KubeClient.AppsV1()
	workloads := apps.DaemonSets(namespace)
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
	var lastProgress [5]int32
	progressEmitted := false
	for {
		select {
		case <-ctx.Done():
			return diagnostic.observationLost(ctx, stream, ctx.Err())

		case observation, ok := <-observations:
			ds, err, lost := observedRolloutWorkload(observation, ok, patched)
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
			if ds.Generation < patched.Generation || ds.Status.ObservedGeneration < patched.Generation || ds.Status.ObservedGeneration < ds.Generation {
				progressEmitted = progressEmitted && !diagnostic.heard()
				continue
			}

			desired := ds.Status.DesiredNumberScheduled
			// With OnDelete the restart replaces no Pod by itself, so nothing is left to follow.
			due, onDelete := desired, desired > 0 && ds.Spec.UpdateStrategy.Type == appsv1.OnDeleteDaemonSetStrategyType
			if onDelete {
				due = 0
			}
			complete := onDelete ||
				(ds.Status.UpdatedNumberScheduled == desired &&
					ds.Status.CurrentNumberScheduled == desired &&
					ds.Status.NumberReady == desired &&
					ds.Status.NumberAvailable == desired)
			if diagnostic.unchanged(ds, complete) {
				continue
			}
			diagnostic.operation = "list_ready_pods"
			readyPods, err := rolloutReadyPods(ctx, client.KubeClient, "DaemonSet", patched, patched.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
			if err != nil {
				if diagnostic.goesOn(ctx, stream, err) {
					continue
				}
				return diagnostic.observationLost(ctx, stream, err)
			}
			diagnostic.operation = "observe"
			progressEmitted = progressEmitted && !diagnostic.heard()
			diagnostic.read = ds.ResourceVersion

			snapshot := [5]int32{desired, readyPods, ds.Status.UpdatedNumberScheduled, ds.Status.NumberReady, ds.Status.CurrentNumberScheduled}
			if !progressEmitted || snapshot != lastProgress {
				diagnostic.operation = "emit_progress"
				progress, err := nativeActionEventValue(map[string]interface{}{
					"ready":   ds.Status.NumberReady,
					"desired": desired,
					"updated": ds.Status.UpdatedNumberScheduled,
					"message": fmt.Sprintf("%d/%d nodes ready", ds.Status.NumberReady, desired),
				})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				told := rolloutActivity("DaemonSet", input.Reference.Address.ID, ds.Status.UpdatedNumberScheduled, ds.Status.NumberReady, ds.Status.CurrentNumberScheduled, due, readyPods, "nodes", false)
				if onDelete {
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
				told := rolloutActivity("DaemonSet", input.Reference.Address.ID, ds.Status.UpdatedNumberScheduled, ds.Status.NumberReady, ds.Status.CurrentNumberScheduled, due, readyPods, "nodes", true)
				if onDelete {
					told.Message = waitsForDeletes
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
