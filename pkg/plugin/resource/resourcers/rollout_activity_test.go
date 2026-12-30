package resourcers

import (
	"context"
	"fmt"
	"io"
	"net"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func requireRestartActionContract(t *testing.T, actions []sdkaction.Descriptor) {
	t.Helper()
	require.NoError(t, sdkaction.ValidateCatalog(actions))
	for _, a := range actions {
		if a.ID != "restart" && a.ID != "rollout-restart" {
			continue
		}
		require.Equal(t, sdkaction.EffectWrite, a.Effect, a.ID)
		require.Equal(t, "rollout", a.Group, a.ID)
		require.NotNil(t, a.Confirmation, a.ID)
		require.NotEmpty(t, a.Confirmation.Message, a.ID)
		require.NotNil(t, a.Presentation, a.ID)
		if a.ID == "restart" {
			require.Equal(t, int32(10), a.Order)
			require.True(t, a.Bulk, a.ID)
			require.True(t, a.Streaming, a.ID)
			require.True(t, a.Presentation.Primary, a.ID)
		} else {
			require.Equal(t, int32(20), a.Order)
			require.False(t, a.Bulk, a.ID)
			require.False(t, a.Streaming, a.ID)
			require.False(t, a.Presentation.Primary, a.ID)
			require.NotNil(t, a.Presentation.Palette, a.ID)
			require.False(t, *a.Presentation.Palette, a.ID)
			require.True(t, a.AgentEligible(), a.ID)
		}
		require.NoError(t, resource.ValidateActionInput(a, resource.Value{Kind: "map"}), a.ID)
		extra := resource.Value{Kind: "map", Map: map[string]resource.Value{"unexpected": {Kind: "bool", Bool: true}}}
		require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(resource.ValidateActionInput(a, extra)), a.ID)
	}
	for _, action := range actions {
		want := sdkaction.Cancellation("")
		if action.ID == "restart" {
			want = sdkaction.CancellationDetach
		}
		require.Equal(t, want, action.Cancellation, "%s: a stop ends only the watching of a rollout, and an action that watches nothing has none", action.ID)
	}
}

func TestRolloutWaitsForPatchedGeneration(t *testing.T) {
	type streamFunc func(context.Context, *clients.ClientSet, resource.ActionRequest, chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]) error
	replicas := int32(3)
	for _, tc := range []struct {
		name   string
		object runtime.Object
		run    streamFunc
	}{
		{"deployment", &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "work", Namespace: "default", Generation: 2, ResourceVersion: "42"}, Spec: appsv1.DeploymentSpec{Replicas: &replicas}, Status: appsv1.DeploymentStatus{ObservedGeneration: 1, UpdatedReplicas: 3, AvailableReplicas: 3, Replicas: 3}}, newTestDeploymentResourcer().streamRestart},
		{"statefulset", &appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "work", Namespace: "default", Generation: 2, ResourceVersion: "42"}, Spec: appsv1.StatefulSetSpec{Replicas: &replicas}, Status: appsv1.StatefulSetStatus{ObservedGeneration: 1, UpdatedReplicas: 3, ReadyReplicas: 3, Replicas: 3, CurrentRevision: "old", UpdateRevision: "old"}}, NewStatefulSetResourcer(zap.NewNop().Sugar()).streamRestart},
		{"daemonset", &appsv1.DaemonSet{ObjectMeta: metav1.ObjectMeta{Name: "work", Namespace: "default", Generation: 2, ResourceVersion: "42"}, Status: appsv1.DaemonSetStatus{ObservedGeneration: 1, DesiredNumberScheduled: 3, UpdatedNumberScheduled: 3, CurrentNumberScheduled: 3, NumberReady: 3, NumberAvailable: 3}}, NewDaemonSetResourcer(zap.NewNop().Sugar()).streamRestart},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workload := tc.object.(metav1.Object)
			workload.SetUID("workload")
			template := corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Annotations: map[string]string{"kubectl.kubernetes.io/restartedAt": "requested"}}}
			kind := ""
			switch object := tc.object.(type) {
			case *appsv1.Deployment:
				object.Spec.Template = template
				kind = "Deployment"
			case *appsv1.StatefulSet:
				object.Spec.Template = template
				kind = "StatefulSet"
			case *appsv1.DaemonSet:
				object.Spec.Template = template
				kind = "DaemonSet"
			}
			client := fake.NewSimpleClientset(rolloutPodFixtures(kind)...)
			client.PrependReactor("patch", "*", func(ktesting.Action) (bool, runtime.Object, error) { return true, tc.object.DeepCopyObject(), nil })
			watcher := watch.NewRaceFreeFake()
			client.PrependWatchReactor("*", func(action ktesting.Action) (bool, watch.Interface, error) {
				require.Equal(t, "42", action.(ktesting.WatchAction).GetWatchRestrictions().ResourceVersion)
				return true, watcher, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			events := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 10)
			done := make(chan error, 1)
			go func() {
				done <- tc.run(ctx, &clients.ClientSet{KubeClient: client}, workloadActionRequest("restart", "work", "default", nil), events)
			}()
			select {
			case event := <-events:
				require.Equal(t, sdkaction.EventReady, event.Type)
			case <-ctx.Done():
				t.Fatal("restart never became ready")
			}
			// Old status looks fully ready, but has not observed the patched generation.
			watcher.Modify(tc.object.DeepCopyObject())
			current := tc.object.DeepCopyObject()
			switch object := current.(type) {
			case *appsv1.Deployment:
				object.Status.ObservedGeneration = 2
			case *appsv1.StatefulSet:
				object.Status.ObservedGeneration = 2
				object.Status.CurrentRevision = "new"
				object.Status.UpdateRevision = "new"
			case *appsv1.DaemonSet:
				object.Status.ObservedGeneration = 2
			}
			watcher.Modify(current)
			require.NoError(t, <-done)
			require.Len(t, events, 2, "stale status must not produce progress or success")
			progress := <-events
			require.Equal(t, sdkaction.EventProgress, progress.Type)
			require.NotNil(t, progress.Activity)
			require.Equal(t, "units", progress.Activity.Progress.Kind)
			require.Equal(t, "3", progress.Activity.Progress.Current)
			require.Equal(t, "3", progress.Activity.Progress.Total)
			complete := <-events
			require.Equal(t, sdkaction.EventComplete, complete.Type)
			require.NotNil(t, complete.Activity)
		})
	}
}

func TestRolloutPresentationZeroAndSurge(t *testing.T) {
	zero := rolloutActivity("Deployment", "work", 0, 0, 0, 0, 0, "replicas", true)
	require.NoError(t, resource.ValidateActivityPresentation(*zero))
	require.Equal(t, "indeterminate", zero.Progress.Kind)
	require.Empty(t, zero.Progress.Total)
	surge := rolloutActivity("Deployment", "work", 2, 3, 5, 3, 0, "replicas", false)
	require.Equal(t, "0", surge.Progress.Current, "old ready pods cannot advance progress")
	require.NoError(t, resource.ValidateActivityPresentation(*surge))
	require.Equal(t, "3", surge.Progress.Total)
	require.Equal(t, "3", surge.Metrics[2].Value)
	require.Equal(t, "pods", surge.Progress.Unit)
}

// A refusal ends the following at once. The workload that is not there was deleted.
func TestRolloutEndsWhenItMayNotBeRead(t *testing.T) {
	apps := schema.GroupResource{Group: "apps"}
	for _, tc := range restartStreamCases() {
		for _, failure := range []string{"pods refused", "refresh refused", "refresh not found"} {
			runRestartCase(t, tc.name+"/"+failure, func(t *testing.T) {
				client, _ := tc.cluster()
				verb, kind, err := "get", tc.name, error(apierrors.NewForbidden(apps, "work", nil))
				switch failure {
				case "pods refused":
					verb, kind = "list", "pods"
				case "refresh not found":
					err = apierrors.NewNotFound(apps, "work")
				}
				client.PrependReactor(verb, kind, func(ktesting.Action) (bool, runtime.Object, error) { return true, nil, err })
				_, events, done := tc.startRestart(t, t.Context(), client)
				if failure == "refresh not found" {
					require.Equal(t, "NOT_FOUND", resource.ErrorCode(<-done))
				} else {
					require.NoError(t, <-done)
					expectEvent(t, events, sdkaction.EventUnknown)
				}
				require.Empty(t, events)
				requireSingleRestartPatch(t, client, tc.name)
			})
		}
	}
}

// Whatever cuts the contact for some minutes, the rollout is followed on. The second failed read is told, once.
func TestRolloutIsFollowedThroughALossOfContact(t *testing.T) {
	for _, tc := range restartStreamCases() {
		for _, failure := range []string{"watch", "pods", "workload", "expired login"} {
			for _, regained := range []bool{true, false} {
				runRestartCase(t, fmt.Sprintf("%s/%s/regained %t", tc.name, failure, regained), func(t *testing.T) {
					client, _ := tc.cluster()
					began := time.Now()
					var cut atomic.Bool
					fails := func(err error) ktesting.ReactionFunc {
						return func(ktesting.Action) (bool, runtime.Object, error) { return cut.Load(), nil, err }
					}
					switch failure {
					case "pods":
						client.PrependReactor("list", "pods", fails(io.ErrUnexpectedEOF))
					case "expired login":
						client.PrependReactor("get", tc.name, fails(apierrors.NewUnauthorized("expired")))
					default:
						client.PrependReactor("get", tc.name, fails(&net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}))
					}
					watcher, events, done := tc.startRestart(t, t.Context(), client)
					watcher.Modify(tc.object.DeepCopyObject())
					expectEvent(t, events, sdkaction.EventProgress)
					cut.Store(true)
					if failure == "pods" { // They are read after a change.
						watcher.Modify(tc.changed())
					}
					if failure == "watch" {
						watcher.Error(&metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonInternalError})
					}
					if !regained {
						var unknown interface{ ActionOutcomeUnknown() bool }
						if err := <-done; err != nil { // Of a kind that is followed no longer than that.
							require.ErrorAs(t, err, &unknown)
						}
						require.GreaterOrEqual(t, time.Since(began), 4*time.Minute)
						return
					}
					time.Sleep(3 * time.Minute)
					synctest.Wait()
					require.Len(t, events, 1)
					require.Equal(t, "No contact", (<-events).Activity.Message)
					cut.Store(false)
					require.Empty(t, (<-events).Activity.Message)
					require.NoError(t, client.Tracker().Update(schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: tc.name}, tc.complete(), "default"))
					watcher.Modify(tc.complete())
					require.NoError(t, <-done)
					expectEvent(t, events, sdkaction.EventProgress)
					expectEvent(t, events, sdkaction.EventComplete)
				})
			}
		}
	}
}

func rolloutPodFixtures(kind string) []runtime.Object {
	controller := true
	ownerKind, ownerUID := kind, types.UID("workload")
	var objects []runtime.Object
	if kind == "Deployment" {
		objects = append(objects, &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Name: "new", Namespace: "default", UID: "replicaset",
			OwnerReferences: []metav1.OwnerReference{{Kind: kind, UID: ownerUID, Controller: &controller}},
		}})
		ownerKind, ownerUID = "ReplicaSet", "replicaset"
	}
	for i := range 3 {
		objects = append(objects, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: fmt.Sprintf("new-%d", i), Namespace: "default",
				Annotations:     map[string]string{"kubectl.kubernetes.io/restartedAt": "requested"},
				OwnerReferences: []metav1.OwnerReference{{Kind: ownerKind, UID: ownerUID, Controller: &controller}},
			},
			Status: corev1.PodStatus{Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}},
		})
	}
	return objects
}

func TestRolloutReadyPodsCountsOnlyRequestedReadyPods(t *testing.T) {
	for _, kind := range []string{"Deployment", "StatefulSet", "DaemonSet"} {
		t.Run(kind, func(t *testing.T) {
			objects := rolloutPodFixtures(kind)
			base := objects[len(objects)-1].(*corev1.Pod)
			for i, change := range []func(*corev1.Pod){
				func(pod *corev1.Pod) { pod.Annotations["kubectl.kubernetes.io/restartedAt"] = "old" },
				func(pod *corev1.Pod) { pod.Status.Conditions[0].Status = corev1.ConditionFalse },
				func(pod *corev1.Pod) { now := metav1.Now(); pod.DeletionTimestamp = &now },
				func(pod *corev1.Pod) { pod.OwnerReferences[0].UID = "unrelated" },
				func(pod *corev1.Pod) { pod.OwnerReferences[0].Controller = nil },
			} {
				pod := base.DeepCopy()
				pod.Name = fmt.Sprintf("excluded-%d", i)
				change(pod)
				objects = append(objects, pod)
			}
			client := fake.NewSimpleClientset(objects...)
			workload := &metav1.ObjectMeta{UID: "workload", Namespace: "default"}
			ready, err := rolloutReadyPods(context.Background(), client, kind, workload, "requested")
			require.NoError(t, err)
			require.EqualValues(t, 3, ready)
			ready, err = rolloutReadyPods(context.Background(), client, kind, workload, "another-restart")
			require.NoError(t, err)
			require.Zero(t, ready)
			workload.UID = "replacement"
			ready, err = rolloutReadyPods(context.Background(), client, kind, workload, "requested")
			require.NoError(t, err)
			require.Zero(t, ready)
		})
	}
}

func TestRolloutSaysWhatBecameOfItsTarget(t *testing.T) {
	for _, tc := range restartStreamCases() {
		for _, change := range []string{"newer rollout", "another object", "scaled"} {
			runRestartCase(t, tc.name+"/"+change, func(t *testing.T) {
				client, _ := tc.cluster()
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				watcher, events, done := tc.startRestart(t, ctx, client)

				changed := tc.object.DeepCopyObject()
				meta := changed.(rolloutWorkload)
				switch change {
				case "another object":
					meta.SetUID("replacement")
				case "newer rollout":
					rolloutTemplate(meta).Annotations["kubectl.kubernetes.io/restartedAt"] = "later"
					fallthrough
				default:
					meta.SetGeneration(meta.GetGeneration() + 1)
				}
				watcher.Modify(changed)
				switch change {
				case "another object":
					require.Equal(t, "NOT_FOUND", resource.ErrorCode(<-done))
				case "newer rollout":
					require.NoError(t, <-done)
					event := <-events
					require.Equal(t, sdkaction.EventCancelled, event.Type)
					require.Equal(t, "Restart "+tc.kind+" work", event.Activity.Title)
					require.Equal(t, "Replaced by a newer rollout.", event.Activity.Message)
					require.NoError(t, resource.ValidateActivityPresentation(*event.Activity))
				default:
					time.Sleep(time.Minute)
					synctest.Wait()
					select {
					case err := <-done:
						t.Fatalf("it ended: %v", err)
					default:
					}
				}
				requireSingleRestartPatch(t, client, tc.name)
			})
		}
	}
}

// requestsOfRollouts is what n rollouts in which nothing changes ask of the API server in the time between two moments.
func requestsOfRollouts(t *testing.T, n int, between ...time.Duration) map[string]int {
	t.Helper()
	tc := restartStreamCases()[0]
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	streams := make([]*fake.Clientset, n)
	for i := range streams {
		streams[i], _ = tc.cluster()
		tc.startRestart(t, ctx, streams[i])
	}
	time.Sleep(between[0])
	synctest.Wait()
	for _, client := range streams {
		client.ClearActions()
	}
	time.Sleep(between[1] - between[0])
	synctest.Wait()
	asked := make(map[string]int)
	for _, client := range streams {
		for _, action := range client.Actions() {
			asked[action.GetVerb()+" "+action.GetResource().Resource]++
		}
	}
	return asked
}

// While the watch lives and nothing changes, the workload is read once a minute, and nothing else.
func TestRolloutIsHardlyReadWhileNothingChanges(t *testing.T) {
	for _, n := range []int{1, 100} {
		runRestartCase(t, fmt.Sprint(n), func(t *testing.T) {
			asked := requestsOfRollouts(t, n, 10*time.Minute, 70*time.Minute)
			t.Logf("%d followed: %v in an hour", n, asked)
			require.Equal(t, map[string]int{"get deployments": 60 * n}, asked)
		})
	}
}

// The server ends each watch after a while. It is opened again from what was read, and tells the next change at once.
func TestRolloutIsWatchedAgainWhenTheWatchEnds(t *testing.T) {
	for _, tc := range restartStreamCases() {
		runRestartCase(t, tc.name, func(t *testing.T) {
			client, _ := tc.cluster()
			first, events, done := tc.startRestart(t, t.Context(), client)
			second := watch.NewRaceFreeFake()
			var from []string
			client.PrependWatchReactor("*", func(action ktesting.Action) (bool, watch.Interface, error) {
				from = append(from, action.(ktesting.WatchAction).GetWatchRestrictions().ResourceVersion)
				return true, second, nil
			})
			time.Sleep(2 * time.Minute)
			first.Stop()
			time.Sleep(2 * time.Second)
			synctest.Wait()
			require.Equal(t, []string{"42"}, from)
			expectEvent(t, events, sdkaction.EventProgress)
			began := time.Now()
			second.Modify(tc.complete())
			require.NoError(t, <-done)
			require.Zero(t, time.Since(began))
		})
	}
}

// One that is ended at once each time is not asked in a loop.
func TestRolloutAsksForAWatchThatNeverLastsWithPauses(t *testing.T) {
	tc := restartStreamCases()[0]
	runRestartCase(t, tc.name, func(t *testing.T) {
		client, _ := tc.cluster()
		watcher, _, _ := tc.startRestart(t, t.Context(), client)
		client.ClearActions()
		watcher.Stop() // Also what each later watch answers.
		time.Sleep(10 * time.Minute)
		synctest.Wait()
		watches := 0
		for _, action := range client.Actions() {
			if action.GetVerb() == "watch" {
				watches++
			}
		}
		require.InDelta(t, 60, watches, 5)
	})
}

// A Pod that is not ready for a moment changes nothing of its workload, so no watch event says that it is ready again.
func TestRolloutEndsWhenTheLastPodIsReadyThoughItsWorkloadSaysNothing(t *testing.T) {
	for _, tc := range restartStreamCases() {
		runRestartCase(t, tc.name, func(t *testing.T) {
			client, _ := tc.cluster()
			pods, err := client.CoreV1().Pods("default").List(t.Context(), metav1.ListOptions{})
			require.NoError(t, err)
			pod := pods.Items[0].DeepCopy()
			pod.Status.Conditions[0].Status = corev1.ConditionFalse
			_, err = client.CoreV1().Pods("default").UpdateStatus(t.Context(), pod, metav1.UpdateOptions{})
			require.NoError(t, err)
			require.NoError(t, client.Tracker().Update(schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: tc.name}, tc.complete(), "default"))
			watcher, events, done := tc.startRestart(t, t.Context(), client)
			watcher.Modify(tc.complete())
			require.Equal(t, "2", (<-events).Activity.Progress.Current)
			pod.Status.Conditions[0].Status = corev1.ConditionTrue
			_, err = client.CoreV1().Pods("default").UpdateStatus(t.Context(), pod, metav1.UpdateOptions{})
			require.NoError(t, err)
			require.NoError(t, <-done)
			expectEvent(t, events, sdkaction.EventProgress)
			expectEvent(t, events, sdkaction.EventComplete)
		})
	}
}

func TestRolloutSuppressesUnchangedProgressButStillCompletes(t *testing.T) {
	workload := &appsv1.DaemonSet{
		ObjectMeta: metav1.ObjectMeta{Name: "work", Namespace: "default", UID: "workload", Generation: 2},
		Spec: appsv1.DaemonSetSpec{Template: corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{
			Annotations: map[string]string{"kubectl.kubernetes.io/restartedAt": "requested"},
		}}},
		Status: appsv1.DaemonSetStatus{
			ObservedGeneration: 2, DesiredNumberScheduled: 3, UpdatedNumberScheduled: 3,
			CurrentNumberScheduled: 3, NumberReady: 3, NumberAvailable: 2,
		},
	}
	client := fake.NewSimpleClientset(append(rolloutPodFixtures("DaemonSet"), workload)...)
	client.PrependReactor("patch", "*", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, workload.DeepCopy(), nil
	})
	watcher := watch.NewRaceFreeFake()
	client.PrependWatchReactor("*", func(ktesting.Action) (bool, watch.Interface, error) {
		return true, watcher, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	events := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 10)
	done := make(chan error, 1)
	go func() {
		done <- NewDaemonSetResourcer(zap.NewNop().Sugar()).streamRestart(ctx, &clients.ClientSet{KubeClient: client}, workloadActionRequest("restart", "work", "default", nil), events)
	}()
	select {
	case event := <-events:
		require.Equal(t, sdkaction.EventReady, event.Type)
	case <-ctx.Done():
		t.Fatal("restart never became ready")
	}
	watcher.Modify(workload.DeepCopy())
	select {
	case event := <-events:
		require.Equal(t, sdkaction.EventProgress, event.Type)
	case <-ctx.Done():
		t.Fatal("restart never emitted progress")
	}
	watcher.Modify(workload.DeepCopy())
	complete := workload.DeepCopy()
	complete.Status.NumberAvailable = 3
	watcher.Modify(complete)
	require.NoError(t, <-done)
	require.Len(t, events, 1, "unchanged counters must not emit duplicate progress")
	require.Equal(t, sdkaction.EventComplete, (<-events).Type, "completion must run even with unchanged progress counters")
}

// With this strategy the controller replaces no Pod until somebody deletes it: the restart did all that it does.
func TestARestartOnDeleteSaysWhatItWaitsFor(t *testing.T) {
	at := metav1.ObjectMeta{Name: "work", Namespace: "default", UID: "workload", Generation: 2, ResourceVersion: "42"}
	template := corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Annotations: map[string]string{"kubectl.kubernetes.io/restartedAt": "requested"}}}
	set := func(strategy appsv1.StatefulSetUpdateStrategyType) runtime.Object {
		return &appsv1.StatefulSet{ObjectMeta: at, Spec: appsv1.StatefulSetSpec{Template: template, UpdateStrategy: appsv1.StatefulSetUpdateStrategy{Type: strategy}},
			Status: appsv1.StatefulSetStatus{ObservedGeneration: 2, ReadyReplicas: 1, Replicas: 1}}
	}
	daemon := func(strategy appsv1.DaemonSetUpdateStrategyType) runtime.Object {
		return &appsv1.DaemonSet{ObjectMeta: at, Spec: appsv1.DaemonSetSpec{Template: template, UpdateStrategy: appsv1.DaemonSetUpdateStrategy{Type: strategy}},
			Status: appsv1.DaemonSetStatus{ObservedGeneration: 2, DesiredNumberScheduled: 1, CurrentNumberScheduled: 1, NumberReady: 1}}
	}
	sets, daemons := NewStatefulSetResourcer(zap.NewNop().Sugar()).streamRestart, NewDaemonSetResourcer(zap.NewNop().Sugar()).streamRestart
	const waits = "Waits for you to delete the Pods"
	for name, tc := range map[string]struct {
		object runtime.Object
		run    func(context.Context, *clients.ClientSet, resource.ActionRequest, chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]) error
		says   string
	}{
		"StatefulSet, OnDelete":      {set(appsv1.OnDeleteStatefulSetStrategyType), sets, waits},
		"StatefulSet, RollingUpdate": {set(appsv1.RollingUpdateStatefulSetStrategyType), sets, ""},
		"DaemonSet, OnDelete":        {daemon(appsv1.OnDeleteDaemonSetStrategyType), daemons, waits},
		"DaemonSet, RollingUpdate":   {daemon(appsv1.RollingUpdateDaemonSetStrategyType), daemons, ""},
	} {
		runRestartCase(t, name, func(t *testing.T) {
			client := fake.NewSimpleClientset(tc.object.DeepCopyObject())
			client.PrependReactor("patch", "*", func(ktesting.Action) (bool, runtime.Object, error) { return true, tc.object.DeepCopyObject(), nil })
			watcher := watch.NewRaceFreeFake()
			client.PrependWatchReactor("*", func(ktesting.Action) (bool, watch.Interface, error) { return true, watcher, nil })
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			events := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 10)
			done := make(chan error, 1)
			go func() {
				done <- tc.run(ctx, &clients.ClientSet{KubeClient: client}, workloadActionRequest("restart", "work", "default", nil), events)
			}()
			watcher.Modify(tc.object.DeepCopyObject())
			for event := range events {
				if event.Type == sdkaction.EventProgress {
					require.Equal(t, tc.says, event.Activity.Message)
					break
				}
				require.Equal(t, sdkaction.EventReady, event.Type)
			}
			if tc.says == "" {
				time.Sleep(time.Hour)
				synctest.Wait()
				require.Empty(t, done, "it goes on")
				cancel()
				require.Error(t, <-done, "its watching was ended")
				return
			}
			require.NoError(t, <-done, "nothing is left to follow")
			end := <-events
			require.Equal(t, sdkaction.EventComplete, end.Type)
			require.Equal(t, tc.says, end.Activity.Message)
			require.Empty(t, end.Activity.Progress.Total, "it replaces none by itself")
			require.Equal(t, tc.says, end.Data.Map["message"].String)
			require.NoError(t, resource.ValidateActivityPresentation(*end.Activity))
		})
	}
}
