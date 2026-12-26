package resourcers

import (
	"context"
	"strconv"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
)

func progressing(status corev1.ConditionStatus, reason string) []appsv1.DeploymentCondition {
	return []appsv1.DeploymentCondition{{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue}, {Type: appsv1.DeploymentProgressing, Status: status, Reason: reason}}
}

// stalledRestart is a restart that passed its progress deadline, as its activity says once. It goes on.
type stalledRestart struct {
	t      *testing.T
	dep    *appsv1.Deployment
	says   func(change func(*appsv1.Deployment))
	events <-chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]
	done   <-chan error
}

func (r *stalledRestart) group() resource.ActivityGroup {
	r.t.Helper()
	select {
	case event := <-r.events:
		require.Contains(r.t, []sdkaction.EventType{sdkaction.EventProgress, sdkaction.EventComplete}, event.Type)
		require.NoError(r.t, resource.ValidateActivityPresentation(*event.Activity))
		require.Len(r.t, event.Activity.Run.Groups, 1)
		return event.Activity.Run.Groups[0]
	case <-time.After(5 * time.Second):
		r.t.Fatal("nothing was told")
		return resource.ActivityGroup{}
	}
}

func (r *stalledRestart) stands(state resource.ActivityState, reason string) {
	r.t.Helper()
	group := r.group()
	require.Equal(r.t, []any{state, reason}, []any{group.State, group.Reason})
}

func whenStalled(t *testing.T, name string, test func(*stalledRestart)) {
	tc := restartStreamCases()[0]
	runRestartCase(t, name, func(t *testing.T) {
		client, _ := tc.cluster()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		watcher, events, done := tc.startRestart(t, ctx, client)
		r := &stalledRestart{t: t, dep: tc.object.DeepCopyObject().(*appsv1.Deployment), events: events, done: done}
		r.says = func(change func(*appsv1.Deployment)) {
			change(r.dep)
			version, err := strconv.Atoi(r.dep.ResourceVersion)
			require.NoError(t, err)
			r.dep.ResourceVersion = strconv.Itoa(version + 1)
			require.NoError(t, client.Tracker().Update(appsv1.SchemeGroupVersion.WithResource("deployments"), r.dep.DeepCopy(), "default"))
			watcher.Modify(r.dep.DeepCopy())
		}
		r.says(func(dep *appsv1.Deployment) {
			dep.Status.Conditions = progressing(corev1.ConditionTrue, "ReplicaSetUpdated")
		})
		r.stands(resource.ActivityRunning, "")
		time.Sleep(15 * time.Minute)
		r.says(func(dep *appsv1.Deployment) {
			dep.Status.Conditions = progressing(corev1.ConditionFalse, "ProgressDeadlineExceeded")
		})
		r.stands(resource.ActivityBlocked, "Stalled")
		time.Sleep(time.Hour)
		require.Empty(t, events, "it stands as it did")
		test(r)
	})
}

func TestARolloutPastItsDeadlineIsStalledAndGoesOn(t *testing.T) {
	whenStalled(t, "recovers", func(r *stalledRestart) {
		r.says(func(dep *appsv1.Deployment) {
			dep.Status.Conditions = progressing(corev1.ConditionTrue, "ReplicaSetUpdated")
		})
		r.stands(resource.ActivityRunning, "")
		r.says(func(dep *appsv1.Deployment) {
			dep.Status.Conditions = progressing(corev1.ConditionTrue, "NewReplicaSetAvailable")
			dep.Status.UpdatedReplicas, dep.Status.AvailableReplicas = 3, 3
		})
		r.stands(resource.ActivityRunning, "")
		r.stands(resource.ActivityDone, "")
		require.NoError(r.t, <-r.done)
	})
	whenStalled(t, "replaced by a newer rollout", func(r *stalledRestart) {
		r.says(func(dep *appsv1.Deployment) {
			dep.Generation++
			dep.Spec.Template.Spec.Containers = []corev1.Container{{Name: "work", Image: "later"}}
		})
		require.NoError(r.t, <-r.done)
		require.Equal(r.t, sdkaction.EventCancelled, (<-r.events).Type)
	})
	whenStalled(t, "paused and resumed", func(r *stalledRestart) {
		r.says(func(dep *appsv1.Deployment) {
			dep.Generation++
			dep.Status.ObservedGeneration++
			dep.Spec.Paused = true // Kubernetes leaves the condition.
		})
		r.stands(resource.ActivityWaiting, "Paused")
		r.says(func(dep *appsv1.Deployment) {
			dep.Generation++
			dep.Status.ObservedGeneration++
			dep.Spec.Paused = false
		})
		r.stands(resource.ActivityBlocked, "Stalled")
	})
}

func TestARestartIsFollowedPastTheProgressDeadline(t *testing.T) {
	actions, err := newTestDeploymentResourcer().GetActions(t.Context(), nil)
	require.NoError(t, err)
	for _, action := range actions {
		if action.ID == "restart" {
			require.Greater(t, time.Duration(action.DeadlineSeconds)*time.Second, deploymentObservationWindow, "it says itself that it can follow no longer")
			require.Equal(t, sdkaction.CancellationDetach, action.Cancellation, "the rollout goes on")
			return
		}
	}
	t.Fatal("no restart")
}
