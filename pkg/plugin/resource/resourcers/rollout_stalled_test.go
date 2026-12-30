package resourcers

import (
	"cmp"
	"context"
	"strconv"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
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
	for kind, resourcer := range map[string]interface {
		GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
	}{"Deployment": newTestDeploymentResourcer(), "StatefulSet": newTestStatefulSetResourcer(), "DaemonSet": newTestDaemonSetResourcer()} {
		actions, err := resourcer.GetActions(t.Context(), nil)
		require.NoError(t, err)
		require.Equal(t, "restart", actions[0].ID, kind)
		require.Greater(t, time.Duration(actions[0].DeadlineSeconds)*time.Second, rolloutObservationWindow, "%s: it says itself that it can follow no longer", kind)
		require.Equal(t, sdkaction.CancellationDetach, actions[0].Cancellation, "%s: the rollout goes on", kind)
	}
}

// A rollout of many Pods, one after the other, takes hours and is healthy.
func TestASlowRolloutIsFollowedToItsEnd(t *testing.T) {
	for _, tc := range restartStreamCases() {
		runRestartCase(t, tc.name, func(t *testing.T) {
			client, _ := tc.cluster()
			watcher, events, done := tc.startRestart(t, t.Context(), client)
			watcher.Modify(tc.object.DeepCopyObject())
			expectEvent(t, events, sdkaction.EventProgress)
			time.Sleep(5 * time.Hour)
			require.NoError(t, client.Tracker().Update(appsv1.SchemeGroupVersion.WithResource(tc.name), tc.complete(), "default"))
			watcher.Modify(tc.complete())
			require.NoError(t, <-done)
			expectEvent(t, events, sdkaction.EventProgress)
			expectEvent(t, events, sdkaction.EventComplete)
			require.Empty(t, events)
		})
	}
}

// Once the held replica is ready again, the restart is through.
func TestARestartEndsWhenTheHeldReplicaIsReady(t *testing.T) {
	tc := restartStreamCases()[1]
	runRestartCase(t, tc.name, func(t *testing.T) {
		set := tc.object.DeepCopyObject().(*appsv1.StatefulSet)
		set.Spec.UpdateStrategy = appsv1.StatefulSetUpdateStrategy{Type: appsv1.RollingUpdateStatefulSetStrategyType, RollingUpdate: &appsv1.RollingUpdateStatefulSetStrategy{Partition: new(int32(1))}}
		set.Status.UpdatedReplicas, set.Status.ReadyReplicas = 2, 2
		tc.object = set
		client, _ := tc.cluster()
		watcher, events, done := tc.startRestart(t, t.Context(), client)
		watcher.Modify(set.DeepCopy())
		require.Equal(t, "2 of 3 updated, held by partition 1. A held replica is not ready.", (<-events).Activity.Message)
		ready := set.DeepCopy()
		ready.ResourceVersion, ready.Status.ReadyReplicas = "43", 3
		watcher.Modify(ready)
		require.NoError(t, <-done)
		require.Empty(t, (<-events).Activity.Message)
		require.Equal(t, "2 of 3 updated, held by partition 1", (<-events).Activity.Message)
	})
}

// A partition that was moved is no reason any more, also before the controller has seen that it was.
func TestAPartitionThatWasMovedIsNotTheReasonAtTheLimit(t *testing.T) {
	tc := restartStreamCases()[1]
	runRestartCase(t, tc.name, func(t *testing.T) {
		set := tc.object.DeepCopyObject().(*appsv1.StatefulSet)
		set.Spec.UpdateStrategy = appsv1.StatefulSetUpdateStrategy{Type: appsv1.RollingUpdateStatefulSetStrategyType, RollingUpdate: &appsv1.RollingUpdateStatefulSetStrategy{Partition: new(int32(1))}}
		set.Status.UpdatedReplicas, set.Status.ReadyReplicas = 2, 2
		tc.object = set
		client, _ := tc.cluster()
		watcher, events, done := tc.startRestart(t, t.Context(), client)
		watcher.Modify(set.DeepCopy())
		require.Equal(t, "2 of 3 updated, held by partition 1. A held replica is not ready.", (<-events).Activity.Message)
		moved := set.DeepCopy()
		moved.ResourceVersion, moved.Generation = "43", 3
		moved.Spec.UpdateStrategy.RollingUpdate.Partition = new(int32(0))
		require.NoError(t, client.Tracker().Update(appsv1.SchemeGroupVersion.WithResource(tc.name), moved.DeepCopy(), "default"))
		watcher.Modify(moved)
		var last *resource.ResourceOperationError
		require.ErrorAs(t, <-done, &last)
		require.Equal(t, "The restart was requested, but its outcome could not be observed.", last.Message)
	})
}

// What a partition holds is held until a person moves it: the restart is through when all the others are.
func TestARestartEndsAtThePartition(t *testing.T) {
	tc := restartStreamCases()[1]
	for name, at := range map[string]struct {
		partition      int32
		updated, ready int32
		unready        int // Pods of this restart that are not ready.
		ends           bool
		says, total    string
		waits          string // Said while it runs, and when it is followed no longer.
	}{
		"none held, under way":           {partition: 0, updated: 2, ready: 3, total: "3"},
		"none held, through":             {partition: 0, updated: 3, ready: 3, ends: true, says: "StatefulSet work successfully restarted", total: "3"},
		"middle, under way":              {partition: 1, updated: 1, ready: 3, total: "2"},
		"middle, one replica is missing": {partition: 1, updated: 2, ready: 2, total: "2", waits: "2 of 3 updated, held by partition 1. A held replica is not ready."},
		"middle, a new Pod is not ready": {partition: 1, updated: 2, ready: 3, unready: 2, total: "2"},
		"middle, through":                {partition: 1, updated: 2, ready: 3, ends: true, says: "2 of 3 updated, held by partition 1", total: "2"},
		"as many as replicas":            {partition: 3, updated: 0, ready: 3, ends: true, says: "0 of 3 updated, held by partition 3"},
		"above replicas":                 {partition: 7, updated: 0, ready: 3, ends: true, says: "0 of 3 updated, held by partition 7"},
		"above replicas, one is not ready": {
			partition: 7, updated: 0, ready: 2, ends: true, says: "0 of 3 updated, held by partition 7. A held replica is not ready.", waits: "0 of 3 updated, held by partition 7. A held replica is not ready.",
		},
	} {
		runRestartCase(t, name, func(t *testing.T) {
			set := tc.object.DeepCopyObject().(*appsv1.StatefulSet)
			set.Spec.UpdateStrategy = appsv1.StatefulSetUpdateStrategy{Type: appsv1.RollingUpdateStatefulSetStrategyType, RollingUpdate: &appsv1.RollingUpdateStatefulSetStrategy{Partition: &at.partition}}
			set.Status.UpdatedReplicas, set.Status.ReadyReplicas = at.updated, at.ready
			if at.partition == 0 && at.updated == 3 {
				set.Status.CurrentRevision = set.Status.UpdateRevision // The controller does so once none is of the old one.
			}
			held := tc
			held.object = set
			client, _ := held.cluster()
			pods, err := client.CoreV1().Pods("default").List(t.Context(), metav1.ListOptions{})
			require.NoError(t, err)
			for i := range at.unready {
				pod := pods.Items[i].DeepCopy()
				pod.Status.Conditions[0].Status = corev1.ConditionFalse
				_, err = client.CoreV1().Pods("default").UpdateStatus(t.Context(), pod, metav1.UpdateOptions{})
				require.NoError(t, err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			watcher, events, done := held.startRestart(t, ctx, client)
			watcher.Modify(set.DeepCopy())
			progress := <-events
			require.Equal(t, sdkaction.EventProgress, progress.Type)
			require.Equal(t, at.total, progress.Activity.Progress.Total)
			require.Equal(t, at.waits, progress.Activity.Message)
			if !at.ends {
				time.Sleep(time.Hour)
				synctest.Wait()
				require.Empty(t, events)
				require.Empty(t, done, "it goes on")
				var last *resource.ResourceOperationError
				require.ErrorAs(t, <-done, &last)
				require.Equal(t, cmp.Or(at.waits, "The restart was requested, but its outcome could not be observed."), last.Message)
				return
			}
			require.NoError(t, <-done)
			end := <-events
			require.Equal(t, sdkaction.EventComplete, end.Type)
			require.Equal(t, at.says, end.Activity.Message)
			require.Equal(t, at.says, end.Data.Map["message"].String)
			require.NoError(t, resource.ValidateActivityPresentation(*end.Activity))
		})
	}
}
