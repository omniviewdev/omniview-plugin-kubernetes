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

// ResolveRelationships resolves runtime relationship instances for a DaemonSet.
func (d *DaemonSetResourcer) ResolveRelationships(
	ctx context.Context,
	client *clients.ClientSet,
	request resource.RelationshipResolutionRequest,
) ([]resource.ResolvedRelationship, error) {
	source := request.Source
	id := source.Reference.Address.ID
	namespace, err := nativeRequestNamespace(source.Reference.Address.Scope)
	if err != nil {
		return nil, err
	}
	ds, err := client.KubeClient.AppsV1().DaemonSets(namespace).Get(ctx, id, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("failed to get daemonset %s: %w", id, err)
	}

	var rels []resource.ResolvedRelationship
	byTarget := descriptorByTarget(d.DeclareRelationships())

	// Pod relationships via ownerRef.
	pods, err := listPodsByOwner(ctx, client, namespace, "DaemonSet", id, string(ds.UID))
	if err != nil {
		return nil, err
	}
	if len(pods) > 0 {
		targets := make([]resource.RelationshipTarget, 0, len(pods))
		for _, pod := range pods {
			target, err := makeRef(request, "k8s:/pods", pod.Name, namespace, string(pod.UID))
			if err != nil {
				return nil, err
			}
			targets = append(targets, target)
		}
		rels = append(rels, resource.ResolvedRelationship{
			Descriptor: byTarget["k8s:/pods"],
			Targets:    targets,
		})
	}

	// ConfigMap relationships from volumes.
	if cms := extractVolumeConfigMaps(ds.Spec.Template.Spec); len(cms) > 0 {
		targets := make([]resource.RelationshipTarget, 0, len(cms))
		for _, name := range cms {
			target, err := makeRef(request, "k8s:/configmaps", name, namespace)
			if err != nil {
				return nil, err
			}
			targets = append(targets, target)
		}
		rels = append(rels, resource.ResolvedRelationship{
			Descriptor: byTarget["k8s:/configmaps"],
			Targets:    targets,
		})
	}

	// Secret relationships from volumes.
	if secrets := extractVolumeSecrets(ds.Spec.Template.Spec); len(secrets) > 0 {
		targets := make([]resource.RelationshipTarget, 0, len(secrets))
		for _, name := range secrets {
			target, err := makeRef(request, "k8s:/secrets", name, namespace)
			if err != nil {
				return nil, err
			}
			targets = append(targets, target)
		}
		rels = append(rels, resource.ResolvedRelationship{
			Descriptor: byTarget["k8s:/secrets"],
			Targets:    targets,
		})
	}

	return rels, nil
}

// ====================== ACTION INTERFACE ====================== //

func (d *DaemonSetResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "restart",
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
			Confirmation: rolloutRestartConfirmation("DaemonSet"),
		},
		{
			ID:           "rollout-restart",
			Label:        "Restart without waiting",
			Description:  "Restart all pods via a rolling update and return immediately; read the object to follow the rollout.",
			Icon:         "refresh",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "rollout",
			Order:        20,
			Presentation: &sdkaction.Presentation{Primary: false, Palette: new(false), Agent: nil},
			Confirmation: rolloutRestartConfirmation("DaemonSet"),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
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
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "daemonset", "restart", input)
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
	ctx, diagnostic := startRolloutDiagnostic(ctx, d.log, "daemonset", "restart", input)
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
	observations, stopObserving := rolloutObservations(ctx, watcher, time.Second, func(ctx context.Context) (*appsv1.DaemonSet, error) {
		return workloads.Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	})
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
				if lost {
					return diagnostic.observationLost(ctx, stream, err)
				}
				return err
			}
			if observation.event.Type != watch.Modified {
				continue
			}
			if ds.Generation < patched.Generation || ds.Status.ObservedGeneration < patched.Generation || ds.Status.ObservedGeneration < ds.Generation {
				continue
			}

			desired := ds.Status.DesiredNumberScheduled
			diagnostic.operation = "list_ready_pods"
			readyPods, err := rolloutReadyPods(ctx, client.KubeClient, "DaemonSet", patched, patched.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
			if err != nil {
				return diagnostic.observationLost(ctx, stream, err)
			}
			diagnostic.operation = "observe"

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
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventProgress, Data: progress, Activity: rolloutActivity("DaemonSet", input.Reference.Address.ID, ds.Status.UpdatedNumberScheduled, ds.Status.NumberReady, ds.Status.CurrentNumberScheduled, desired, readyPods, "nodes", false)}:
					lastProgress, progressEmitted = snapshot, true
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
			}
			diagnostic.operation = "observe"

			if ds.Generation >= patched.Generation && ds.Status.ObservedGeneration >= patched.Generation &&
				ds.Status.ObservedGeneration >= ds.Generation && ds.Status.UpdatedNumberScheduled == desired &&
				ds.Status.CurrentNumberScheduled == desired &&
				ds.Status.NumberReady == desired &&
				ds.Status.NumberAvailable == desired && readyPods == desired {
				diagnostic.operation = "emit_complete"
				complete, err := nativeActionEventValue(map[string]interface{}{
					"message": fmt.Sprintf("DaemonSet %s successfully restarted", input.Reference.Address.ID),
				})
				if err != nil {
					return diagnostic.observationLost(ctx, stream, err)
				}
				select {
				case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventComplete, Data: complete, Activity: rolloutActivity("DaemonSet", input.Reference.Address.ID, ds.Status.UpdatedNumberScheduled, ds.Status.NumberReady, ds.Status.CurrentNumberScheduled, desired, readyPods, "nodes", true)}:
				case <-ctx.Done():
					return diagnostic.observationLost(ctx, stream, ctx.Err())
				}
				return nil
			}
		}
	}
}
