package resourcers

import (
	"fmt"
	"strconv"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	appsv1 "k8s.io/api/apps/v1"
)

func rolloutRestartConfirmation() *sdkaction.Confirmation {
	// One line under the title: a person sees it in the small dialog, and an agent's question says the same.
	return &sdkaction.Confirmation{Title: "Restart {name}?", Message: "Replaces its Pods.", Label: "Restart"}
}

// rolloutActivity keeps notification presentation separate from action business data.
func rolloutActivity(kind, name string, updated, ready, current, desired, readyPods int32, unit string, complete bool) *resource.ActivityPresentation {
	old := current - updated
	if old < 0 {
		old = 0
	}
	count := func(value int32) string { return strconv.FormatInt(int64(value), 10) }
	message := ""
	progress := &resource.ActivityProgress{Kind: "indeterminate"}
	// Only pods from this restart count; old Ready pods cannot advance progress.
	if desired > 0 {
		if readyPods > desired {
			readyPods = desired
		}
		progress = &resource.ActivityProgress{Kind: "units", Current: count(readyPods), Total: count(desired), Unit: "pods"}
	}
	if complete {
		message = fmt.Sprintf("%s %s successfully restarted", kind, name)
	}
	return &resource.ActivityPresentation{
		Title:    fmt.Sprintf("Restart %s %s", kind, name),
		Message:  message,
		Progress: progress,
		Metrics: []resource.ActivityMetric{
			{ID: "updated", Label: "Updated", Value: count(updated), Unit: unit},
			{ID: "ready", Label: "Total ready", Value: count(ready), Unit: unit},
			{ID: "old", Label: "Old", Value: count(old), Unit: unit},
		},
	}
}

const (
	// reasonStalled is the word for work that is held up and that nobody holds: a host tells of it.
	reasonStalled = "Stalled"
	// waitsForDeletes is said of a restart whose controller replaces a Pod only once somebody deleted it.
	waitsForDeletes = "Waits for you to delete the Pods"
	// progressDeadlineExceeded is the reason that Kubernetes gives a rollout which made no progress in time.
	progressDeadlineExceeded = "ProgressDeadlineExceeded"
)

// deploymentStands is how a rollout that is not complete stands, and why. One past its progress deadline did not fail: Kubernetes
// goes on trying. It does not while the Deployment is paused, which leaves the condition as it was.
func deploymentStands(dep *appsv1.Deployment) (state resource.ActivityState, reason, message string) {
	if dep.Spec.Paused {
		return resource.ActivityWaiting, "Paused", ""
	}
	for _, condition := range dep.Status.Conditions {
		if condition.Type == appsv1.DeploymentProgressing && condition.Reason == progressDeadlineExceeded {
			return resource.ActivityBlocked, reasonStalled, condition.Reason
		}
	}
	return resource.ActivityRunning, "", ""
}

// deploymentActivity is rolloutActivity with the run that says how the Deployment stands.
func deploymentActivity(at resource.ResourceReference, dep *appsv1.Deployment, desired, readyPods int32, state resource.ActivityState, reason, message string) *resource.ActivityPresentation {
	status := dep.Status
	out := rolloutActivity("Deployment", at.Address.ID, status.UpdatedReplicas, status.ReadyReplicas, status.Replicas, desired, readyPods, "replicas", state == resource.ActivityDone)
	count := func(value int32) uint32 { return uint32(max(value, 0)) } //nolint:gosec // It is not negative here.
	out.Run = &resource.ActivityRun{Groups: []resource.ActivityGroup{{
		ID: "rollout", Title: at.Address.ID, Kind: "Deployment", State: state, Reason: reason, Message: message,
		Done: count(min(readyPods, desired)), Total: count(desired), Old: count(status.Replicas - status.UpdatedReplicas), Resource: &at,
	}}}
	return out
}
