package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var podsResource = corev1.SchemeGroupVersion.WithResource("pods")

// try is one eviction that the API server was asked for.
type try struct {
	pod string
	at  time.Duration
}

// siege is a drain whose evictions a test answers. The clock is that of a bubble.
type siege struct {
	*testing.T
	set     *clients.ClientSet
	client  *fake.Clientset
	params  map[string]any
	evict   func(name string, n int) error
	start   time.Time
	tries   []try
	deletes []string
	ctx     context.Context
	reads   func(nodeDrainEvent) // is called before the next event is taken
	drained
}

func newSiege(t *testing.T, params map[string]any, pods ...*corev1.Pod) *siege {
	objects := []runtime.Object{testNode("worker")}
	for _, pod := range pods {
		objects = append(objects, pod)
	}
	cs := newNodeClientSet(objects...)
	s := &siege{T: t, set: cs, client: cs.KubeClient.(*fake.Clientset), params: params, start: time.Now(), ctx: t.Context()}
	seen := make(map[string]int)
	s.client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
		s.tries = append(s.tries, try{eviction.Name, time.Since(s.start)})
		seen[eviction.Name]++
		if err := s.evict(eviction.Name, seen[eviction.Name]); err != nil {
			return true, nil, err
		}
		s.gone(eviction.Namespace, eviction.Name)
		return true, nil, nil
	})
	s.client.PrependReactor("delete", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		s.deletes = append(s.deletes, action.(k8stesting.DeleteAction).GetName())
		return false, nil, nil
	})
	return s
}

func (s *siege) gone(namespace, name string) {
	require.NoError(s, s.client.Tracker().Delete(podsResource, namespace, name))
}

func (s *siege) after(d time.Duration, f func()) { time.AfterFunc(d, f) }

func (s *siege) run() {
	s.Helper()
	stream, done := make(chan nodeDrainEvent), make(chan error, 1)
	go func() {
		request := workloadActionRequest("drain", "worker", "", s.params)
		request.Reference.Address.Provider, request.Reference.Address.Authority = "kubernetes", "cluster"
		done <- newTestNodeResourcer().StreamAction(s.ctx, s.set, request, stream)
		close(stream)
	}()
	for event := range stream {
		s.events = append(s.events, event)
		if s.reads != nil {
			s.reads(event)
		}
		if event.Activity == nil {
			continue
		}
		require.NoError(s, resource.ValidateActivityPresentation(event.Activity.WithBoundedRun()))
		require.NotContains(s, textOfEvent(event), "canary")
		if event.Activity.Run != nil {
			s.runs, s.at = append(s.runs, event.Activity.Run), append(s.at, time.Now())
		}
	}
	s.err = <-done
	if end := s.last(); end.Type == sdkaction.EventError {
		// The wire takes no other shape.
		require.Nil(s, end.Data)
		require.NotNil(s, end.Error)
	}
}

func (s *siege) last() nodeDrainEvent { return s.events[len(s.events)-1] }

func (s *siege) triesOf(name string) (out []time.Duration) {
	for _, t := range s.tries {
		if t.pod == name {
			out = append(out, t.at)
		}
	}
	return out
}

const dbNeeds = "The disruption budget db needs 1 healthy pods and has 1 currently"

func stateOf(run *resource.ActivityRun) resource.ActivityState {
	if len(run.Items) == 0 {
		return ""
	}
	return run.Items[0].State
}

func siegeOf(t *testing.T, f func(t *testing.T)) { t.Helper(); synctest.Test(t, f) }

// Every five seconds, as kubectl does it, and the other Pods do not wait for that.
func TestDrainAsksABudgetAgainAndGoesOnWithTheOthers(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("db-0", "shop", "worker", ownedBy("StatefulSet", "db")), testPodOnNode("web-1", "shop", "worker", ownedBy("ReplicaSet", "web")))
		s.evict = func(name string, n int) error {
			if name == "db-0" && n < 4 {
				return refusedByBudget(dbNeeds)
			}
			return nil
		}
		s.run()
		require.NoError(t, s.err)
		require.Equal(t, sdkaction.EventComplete, s.last().Type)
		require.Equal(t, []time.Duration{0, 5 * time.Second, 10 * time.Second, 15 * time.Second}, s.triesOf("db-0"))
		require.Equal(t, []time.Duration{0}, s.triesOf("web-1"))
		require.Equal(t, "2", s.last().Data.Map["drained"].Int)

		held := slices.IndexFunc(s.runs, func(run *resource.ActivityRun) bool {
			return slices.ContainsFunc(run.Items, func(it resource.ActivityItem) bool { return it.State == resource.ActivityBlocked })
		})
		require.GreaterOrEqual(t, held, 0)
		held = slices.IndexFunc(s.runs, func(run *resource.ActivityRun) bool { return run.Phases[1].State == resource.ActivityBlocked })
		require.GreaterOrEqual(t, held, 0, "nothing else goes on")
		run := s.runs[held]
		require.Equal(t, s.start.Add(10*time.Minute).UTC().Format(time.RFC3339), run.Phases[1].Until)
		require.Equal(t, []any{"db", "The disruption budget db needs 1 healthy pod and has 1 currently."}, []any{run.Items[0].Reason, run.Items[0].Message})
		at := slices.IndexFunc(run.Groups, func(g resource.ActivityGroup) bool { return g.Kind == "PodDisruptionBudget" })
		require.GreaterOrEqual(t, at, 0)
		budget := run.Groups[at]
		require.Equal(t, []any{"db", resource.ActivityBlocked, "k8s:policy/poddisruptionbudgets", "db", "shop"},
			[]any{budget.Title, budget.State, budget.Resource.Address.Type, budget.Resource.Address.ID, budget.Resource.Address.Scope[0].Value})
		end := s.last().Activity.Run
		require.False(t, slices.ContainsFunc(end.Groups, func(g resource.ActivityGroup) bool { return g.Kind == "PodDisruptionBudget" }), "nothing is held any more")
		require.Equal(t, []string{"phase cordon done ", "phase evict done ", "phase wait done "}, standsOf(end)[:3])
	})
}

func TestDrainGivesUpAtItsTimeout(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(12)}, testPodOnNode("db-0", "shop", "worker", ownedBy("StatefulSet", "db")), testPodOnNode("web-1", "shop", "worker"))
		s.evict = func(name string, _ int) error {
			if name == "db-0" {
				return refusedByBudget(dbNeeds)
			}
			return nil
		}
		s.run()
		require.ErrorIs(t, s.err, context.DeadlineExceeded)
		require.Equal(t, 12*time.Second, time.Since(s.start))
		require.Len(t, s.triesOf("db-0"), 3)
		require.Equal(t, []any{sdkaction.EventError, "PARTIAL_RESULT"}, []any{s.last().Type, s.last().Error.Code})
		says := "Timed out after 12 seconds. 1 of 2 Pods was evicted. Left: shop/db-0. Node worker stays cordoned."
		require.Equal(t, []any{says, says}, []any{s.last().Error.Message, s.last().Activity.Message})
		end := s.last().Activity.Run
		require.Equal(t, []string{"phase evict failed Timeout", "phase wait skipped "}, standsOf(end)[1:3])
		require.Equal(t, resource.ActivityBlocked, end.Items[0].State)
		require.Empty(t, s.deletes)
	})
}

// A Pod that was told to go can take longer than the drain has.
func TestDrainGivesUpOnAPodThatDoesNotStop(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(30)}, testPodOnNode("slow", "shop", "worker"))
		s.client.PrependReactor("create", "pods", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, nil })
		s.run()
		require.ErrorIs(t, s.err, context.DeadlineExceeded)
		require.Equal(t, "Timed out after 30 seconds. 1 of 1 Pod was evicted. Left: shop/slow. Node worker stays cordoned.", s.last().Error.Message)
		require.Equal(t, []string{"phase evict done ", "phase wait failed Timeout"}, standsOf(s.last().Activity.Run)[1:3])
	})
}

// The API server can ask for time because it is busy. No budget has to do with that.
func TestDrainWaitsForABusyServer(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("web", "shop", "worker"))
		s.evict = func(_ string, n int) error {
			switch n {
			case 1:
				return apierrors.NewTooManyRequests("canary", 2)
			case 2:
				return apierrors.NewTooManyRequestsError("canary")
			case 3:
				return apierrors.NewTooManyRequests("canary", 3600)
			}
			return nil
		}
		s.run()
		require.NoError(t, s.err)
		require.Equal(t, []time.Duration{0, 2 * time.Second, 7 * time.Second, 37 * time.Second}, s.triesOf("web"))
		for _, run := range s.runs {
			require.NotEqual(t, resource.ActivityBlocked, stateOf(run))
		}
	})
}

func TestDrainStopsAtOnce(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("web-1", "shop", "worker"))
		s.evict = func(name string, _ int) error {
			if name == "db-0" {
				return refusedByBudget(dbNeeds)
			}
			return nil
		}
		ctx, cancel := context.WithCancel(t.Context())
		s.ctx = ctx
		s.after(7*time.Second, cancel)
		s.run()
		require.ErrorIs(t, s.err, context.Canceled)
		require.Equal(t, 7*time.Second, time.Since(s.start))
		require.Len(t, s.triesOf("db-0"), 2)
	})
}

// The last eviction can be accepted while somebody stops the drain. It is counted.
func TestDrainCountsAnEvictionThatWasAcceptedDuringTheStop(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		q := &drainQueue{node: "worker"}
		a, b := testPodOnNode("a", "shop", "worker"), testPodOnNode("b", "shop", "worker")
		q.takes([]*corev1.Pod{a, b})
		run := newDrainRun(resource.ResourceAddress{}, time.Now())
		run.selects([]*corev1.Pod{a, b})
		q.pods[0].accepted(run, true)
		require.Equal(t, "1 of 2 Pods was evicted. Left: shop/a, shop/b. Node worker stays cordoned.", q.says(true))
		require.Equal(t, "Terminating", run.pods[0].reason)
	})
}

// With force nothing waits for a budget, as before.
func TestDrainWithForceDoesNotWait(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"force": true}, testPodOnNode("db-0", "shop", "worker"))
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.run()
		require.NoError(t, s.err)
		require.Equal(t, []string{"db-0"}, s.deletes)
		require.Len(t, s.tries, 1)
		require.Less(t, time.Since(s.start), time.Second, "only until the first look")
	})
}

func TestDrainWithForceGivesUpWhereTheDeletionIsRefused(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"force": true}, testPodOnNode("db-0", "shop", "worker"))
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.client.PrependReactor("delete", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewTooManyRequests("canary", 1)
		})
		s.run()
		require.True(t, apierrors.IsTooManyRequests(s.err))
		require.Len(t, s.tries, 1)
		require.Zero(t, time.Since(s.start))
	})
}

// The drain looks at a Pod that stops every second. It does not ask the budget as often.
func TestDrainAsksABudgetNoFasterWhileAnotherPodStops(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(12)}, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("slow", "shop", "worker"))
		s.client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
			name := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction).Name
			if name == "slow" {
				return true, nil, nil
			}
			return false, nil, nil
		})
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.run()
		require.Equal(t, []time.Duration{0, 5 * time.Second, 10 * time.Second}, s.triesOf("db-0"))
	})
}

// What happens to a Pod while a budget holds it.
func TestDrainSeesWhatBecomesOfAPodThatWaits(t *testing.T) {
	held := func(change func(s *siege, pod *corev1.Pod)) *siege {
		var s *siege
		siegeOf(t, func(t *testing.T) {
			pod := testPodOnNode("db-0", "shop", "worker", ownedBy("StatefulSet", "db"))
			s = newSiege(t, map[string]any{"timeoutSeconds": int64(60)}, pod)
			s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
			s.after(7*time.Second, func() { change(s, pod.DeepCopy()) })
			s.run()
			require.Len(t, s.tries, 2, "it is not asked for again")
			require.Less(t, time.Since(s.start), 15*time.Second)
		})
		return s
	}
	update := func(s *siege, pod *corev1.Pod) {
		require.NoError(s, s.client.Tracker().Update(podsResource, pod, pod.Namespace))
	}
	t.Run("somebody deletes it", func(t *testing.T) {
		s := held(func(s *siege, pod *corev1.Pod) { s.gone(pod.Namespace, pod.Name) })
		require.NoError(t, s.err)
		require.Equal(t, "1", s.last().Data.Map["drained"].Int)
	})
	t.Run("a new one of its name runs elsewhere", func(t *testing.T) {
		s := held(func(s *siege, pod *corev1.Pod) {
			pod.UID, pod.Spec.NodeName = "another", "other-node"
			update(s, pod)
		})
		require.NoError(t, s.err)
		require.Equal(t, "1", s.last().Data.Map["drained"].Int)
		require.Empty(t, s.deletes)
	})
	t.Run("it ends", func(t *testing.T) {
		s := held(func(s *siege, pod *corev1.Pod) { pod.Status.Phase = corev1.PodSucceeded; update(s, pod) })
		require.NoError(t, s.err)
		require.Equal(t, []string{"0", "1"}, []string{s.last().Data.Map["drained"].Int, s.last().Data.Map["skipped"].Int})
	})
	t.Run("somebody else tells it to stop", func(t *testing.T) {
		s := held(func(s *siege, pod *corev1.Pod) {
			now := metav1.Now()
			pod.DeletionTimestamp, pod.Finalizers = &now, []string{"x/y"}
			update(s, pod)
			s.after(4*time.Second, func() { s.gone(pod.Namespace, pod.Name) })
		})
		require.NoError(t, s.err)
		require.Equal(t, "1", s.last().Data.Map["drained"].Int)
	})
}

// A StatefulSet puts a new Pod of the same name elsewhere. The eviction names the UID, and the API server answers a conflict.
func TestDrainDoesNotTakeAConflictForTheSamePod(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		pod := testPodOnNode("db-0", "shop", "worker")
		s := newSiege(t, nil, pod)
		s.evict = func(string, int) error {
			another := pod.DeepCopy()
			another.UID = "another"
			require.NoError(t, s.client.Tracker().Update(podsResource, another, pod.Namespace))
			return apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, "db-0", errors.New("canary: the UID in the precondition does not match"))
		}
		s.run()
		require.NoError(t, s.err)
		require.Len(t, s.tries, 1)
		require.Equal(t, "1", s.last().Data.Map["drained"].Int)
	})
}

// A DaemonSet puts its Pod on a cordoned node again at once. The drain takes what was there when it began, and ends.
func TestDrainDoesNotChaseTheNewPodsOfADaemonSet(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"ignoreDaemonSets": false}, testPodOnNode("agent-1", "shop", "worker", ownedBy("DaemonSet", "agent")))
		s.evict = func(string, int) error {
			return s.client.Tracker().Add(testPodOnNode("agent-2", "shop", "worker", ownedBy("DaemonSet", "agent")))
		}
		s.run()
		require.NoError(t, s.err)
		require.Equal(t, []try{{"agent-1", 0}}, s.tries)
	})
}

func TestDrainEndsWithItsNode(t *testing.T) {
	nodes := corev1.SchemeGroupVersion.WithResource("nodes")
	for name, c := range map[string]struct {
		change func(s *siege)
		says   string
	}{
		"deleted": {func(s *siege) { require.NoError(s, s.client.Tracker().Delete(nodes, "", "worker")) }, "The node was deleted during the drain. 0 of 1 Pod was evicted. Left: shop/db-0."},
		"replaced": {func(s *siege) {
			node := testNode("worker")
			node.UID = k8stypes.UID("another")
			require.NoError(s, s.client.Tracker().Update(nodes, node, ""))
		}, "The node was replaced by another one of its name. 0 of 1 Pod was evicted. Left: shop/db-0."},
	} {
		t.Run(name, func(t *testing.T) {
			siegeOf(t, func(t *testing.T) {
				s := newSiege(t, nil, testPodOnNode("db-0", "shop", "worker"))
				s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
				s.after(7*time.Second, func() { c.change(s) })
				s.run()
				require.Error(t, s.err)
				require.Equal(t, c.says, s.last().Error.Message)
				require.Len(t, s.tries, 2)
			})
		})
	}
}

// Without the right any more, each Pod is asked for once, and those that were told to go are waited for.
func TestDrainWithoutTheRightAnyMore(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("a", "shop", "worker"), testPodOnNode("b", "shop", "worker"), testPodOnNode("c", "shop", "worker"))
		s.evict = func(name string, _ int) error {
			if name == "a" {
				return nil
			}
			return apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, name, errors.New("canary"))
		}
		s.run()
		require.True(t, apierrors.IsForbidden(s.err))
		require.Len(t, s.tries, 3)
		require.Equal(t, "Eviction of 2 Pods refused: Forbidden. 1 of 3 Pods was evicted. Left: shop/b, shop/c. Node worker stays cordoned.", s.last().Error.Message)
		require.Equal(t, "phase evict failed Forbidden", standsOf(s.last().Activity.Run)[1])
	})
}

// Kubernetes evicts no Pod that two budgets select, however long somebody waits.
func TestDrainDoesNotWaitWhereTwoBudgetsHoldAPod(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("a", "shop", "worker"))
		s.evict = func(string, int) error {
			return &apierrors.StatusError{ErrStatus: metav1.Status{Status: "Failure", Code: 500, Message: "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support."}}
		}
		s.run()
		require.Error(t, s.err)
		require.Len(t, s.tries, 1)
		it := s.last().Activity.Run.Items[0]
		require.Equal(t, []any{resource.ActivityFailed, "More than one disruption budget selects this Pod, and Kubernetes evicts none of those."}, []any{it.State, it.Message})
	})
}

func TestDrainNamesAFewOfThePodsThatAreLeft(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		var pods []*corev1.Pod
		for i := range 30 {
			pods = append(pods, testPodOnNode(fmt.Sprintf("db-%02d", i), "shop", "worker"))
		}
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(3600)}, pods...)
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.run()
		require.Equal(t, "Timed out after 1 hour. 0 of 30 Pods were evicted. Left: shop/db-00, shop/db-01, shop/db-02, shop/db-03 and 26 others. Node worker stays cordoned.", s.last().Error.Message)
		require.Less(t, len(s.events), 100, "nothing changes, so nothing is told for an hour")
		require.Equal(t, 1, strings.Count(textOfEvent(s.last()), `"kind":"PodDisruptionBudget"`))
	})
}

func TestDrainTimeoutHasLimits(t *testing.T) {
	for _, value := range []int64{0, -1, 21001} {
		err := newTestNodeResourcer().StreamAction(t.Context(), nil, workloadActionRequest("drain", "worker", "", map[string]any{"timeoutSeconds": value}), make(chan nodeDrainEvent, 16))
		require.ErrorContains(t, err, "timeoutSeconds")
	}
	actions, err := newTestNodeResourcer().GetActions(t.Context(), nil)
	require.NoError(t, err)
	for _, action := range actions {
		if action.ID == "drain" {
			require.JSONEq(t, "600", string(action.ParamsSchema.Properties["timeoutSeconds"].Default))
			require.Greater(t, action.DeadlineSeconds, uint32(21000), "the drain says itself that its time is over")
			require.Equal(t, "Cordons the node and evicts its pods: workloads can stop. With Delete emptyDir data on, the data in the pods' emptyDir volumes is lost. Force ignores disruption budgets. An evicted pod without an owner does not come back.", action.Confirmation.Message)
			require.Equal(t, []any{sdkaction.EffectDestructive, sdkaction.CancellationStop}, []any{action.Effect, action.Cancellation})
		}
	}
}

// The stop ends the request that is on its way. That is no Pod that nobody can see any more.
func TestDrainThatIsStoppedWhileItLooksIsCancelled(t *testing.T) {
	for _, what := range [][2]string{{"list", "pods"}, {"get", "nodes"}} {
		siegeOf(t, func(t *testing.T) {
			s := newSiege(t, nil, testPodOnNode("slow", "shop", "worker"))
			s.client.PrependReactor("create", "pods", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, nil })
			ctx, cancel := context.WithCancel(t.Context())
			s.ctx = ctx
			s.client.PrependReactor(what[0], what[1], func(k8stesting.Action) (bool, runtime.Object, error) {
				if time.Since(s.start) < 3*time.Second {
					return false, nil, nil
				}
				cancel()
				return true, nil, context.Canceled
			})
			s.run()
			require.ErrorIs(t, s.err, context.Canceled)
			for _, run := range s.runs {
				for _, p := range run.Phases {
					require.NotEqual(t, resource.ActivityUnknown, p.State, what)
				}
				require.NotEqual(t, resource.ActivityUnknown, stateOf(run), what)
			}
		})
	}
}

// What came too soon after the last report is told when its time comes, not when the Pod is asked for again.
func TestDrainTellsSoonThatABudgetHoldsAPod(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(12)}, testPodOnNode("db-0", "shop", "worker"))
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.run()
		held := slices.IndexFunc(s.runs, func(run *resource.ActivityRun) bool { return stateOf(run) == resource.ActivityBlocked })
		require.GreaterOrEqual(t, held, 0)
		require.LessOrEqual(t, s.at[held].Sub(s.start), drainRunEvery)
		require.Len(t, s.tries, 3)
	})
}

// The limit can pass while the node is read. Nothing is evicted after it.
func TestDrainEvictsNothingAfterItsTimeout(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(5)}, testPodOnNode("a", "shop", "worker"))
		s.evict = func(string, int) error { return nil }
		s.client.PrependReactor("get", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
			time.Sleep(6 * time.Second)
			return false, nil, nil
		})
		s.run()
		require.ErrorIs(t, s.err, context.DeadlineExceeded)
		require.Empty(t, s.tries)
		require.Equal(t, "Timed out after 5 seconds. 0 of 1 Pod was evicted. Left: shop/a. Node worker stays cordoned.", s.last().Error.Message)
	})
}

func TestDrainEndsWhenSomebodyUncordonsTheNode(t *testing.T) {
	nodes := corev1.SchemeGroupVersion.WithResource("nodes")
	for name, force := range map[string]bool{"while a budget holds a Pod": false, "before a forced deletion": true} {
		t.Run(name, func(t *testing.T) {
			siegeOf(t, func(t *testing.T) {
				s := newSiege(t, map[string]any{"force": force}, testPodOnNode("db-0", "shop", "worker"))
				uncordon := func() { require.NoError(t, s.client.Tracker().Update(nodes, testNode("worker"), "")) }
				s.evict = func(string, int) error {
					if force {
						uncordon()
					}
					return refusedByBudget(dbNeeds)
				}
				if !force {
					s.after(7*time.Second, uncordon)
				}
				s.run()
				require.Error(t, s.err)
				require.Empty(t, s.deletes)
				require.Len(t, s.tries, map[bool]int{true: 1, false: 2}[force])
				require.Equal(t, "Somebody uncordoned the node during the drain. 0 of 1 Pod was evicted. Left: shop/db-0.", s.last().Error.Message)
			})
		})
	}
}

// Who reads the events can be held up for a while. What comes later is told again, with the state of the Pods.
func TestDrainTellsAgainAfterASendThatStalled(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(60)}, testPodOnNode("db-0", "shop", "worker"))
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		stalled := false
		s.reads = func(event nodeDrainEvent) {
			if event.Activity != nil && !stalled {
				stalled = true
				time.Sleep(3 * time.Second)
			}
		}
		s.run()
		held := slices.IndexFunc(s.runs, func(run *resource.ActivityRun) bool { return stateOf(run) == resource.ActivityBlocked })
		require.GreaterOrEqual(t, held, 0)
		require.Less(t, s.at[held].Sub(s.start), 15*time.Second)
	})
}

func unread() error { return apierrors.NewServiceUnavailable("canary") }

// The API server can be away for a while, for an upgrade of its own.
func TestDrainGoesOnAfterReadsThatFailed(t *testing.T) {
	for _, what := range [][2]string{{"get", "nodes"}, {"list", "pods"}} {
		t.Run(what[1], func(t *testing.T) {
			siegeOf(t, func(t *testing.T) {
				s := newSiege(t, nil, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("slow", "shop", "worker"))
				s.client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
					return action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction).Name == "slow", nil, nil
				})
				s.after(65*time.Second, func() { s.gone("shop", "slow") })
				s.evict = func(string, int) error {
					if time.Since(s.start) < 70*time.Second {
						return refusedByBudget(dbNeeds)
					}
					return nil
				}
				s.client.PrependReactor(what[0], what[1], func(k8stesting.Action) (bool, runtime.Object, error) {
					since := time.Since(s.start)
					if since > 3*time.Second && since < 60*time.Second {
						return true, nil, unread()
					}
					return false, nil, nil
				})
				s.run()
				require.NoError(t, s.err)
				require.Equal(t, []any{sdkaction.EventComplete, "2"}, []any{s.last().Type, s.last().Data.Map["drained"].Int})
				require.True(t, slices.ContainsFunc(s.events, func(e nodeDrainEvent) bool {
					return e.Activity != nil && e.Activity.Message == "The API server does not answer. It is asked again."
				}))
				for _, run := range s.runs {
					require.NotContains(t, strings.Join(standsOf(run), "\n"), "unknown")
				}
			})
		})
	}
}

// When nobody can read until the end, nobody knows. The receipts end before the last events.
func TestDrainThatCannotReadAnyMoreEndsAsUnknown(t *testing.T) {
	for name, c := range map[string]struct {
		err   error
		after time.Duration
	}{"away": {unread(), 30 * time.Second}, "without the right": {apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "slow", errors.New("canary")), 4 * time.Second}} {
		t.Run(name, func(t *testing.T) {
			siegeOf(t, func(t *testing.T) {
				s := newSiege(t, map[string]any{"timeoutSeconds": int64(30)}, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("slow", "shop", "worker"))
				s.client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
					return action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction).Name == "slow", nil, nil
				})
				s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
				s.client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
					return time.Since(s.start) > 3*time.Second, nil, c.err
				})
				s.run()
				require.NoError(t, s.err)
				require.Equal(t, sdkaction.EventUnknown, s.last().Type)
				told := s.events[len(s.events)-2].Activity.Message
				require.Equal(t, "Nobody knows what became of 1 Pod. Node worker stays cordoned.", told)
				require.InDelta(t, c.after.Seconds(), time.Since(s.start).Seconds(), 1)
				final := slices.IndexFunc(s.events, func(e nodeDrainEvent) bool { return e.Affected != nil && e.Affected.Final })
				require.GreaterOrEqual(t, final, 0)
				require.Less(t, final, len(s.events)-1)
			})
		})
	}
}

// Nothing brings such a Pod back. That is found before the node is touched.
func TestDrainRefusesPodsWithoutAnOwner(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		pods := func() []*corev1.Pod {
			return []*corev1.Pod{
				testPodOnNode("debug", "shop", "worker", alone), testPodOnNode("web-1", "shop", "worker"), testPodOnNode("import", "jobs", "worker", alone),
				testPodOnNode("done", "shop", "worker", alone, func(p *corev1.Pod) { p.Status.Phase = corev1.PodSucceeded }),
			}
		}
		s := newSiege(t, map[string]any{"force": true}, pods()...)
		s.run()
		require.Equal(t, "CONFLICT", resource.ErrorCode(s.err))
		says := messageOf(t, s.err)
		require.Contains(t, []string{"shop/debug, jobs/import", "jobs/import, shop/debug"}, strings.Split(says, " have no owner that starts them again. ")[0])
		for _, part := range []string{"\"Evict unowned Pods\" evicts such Pods. Nothing was changed."} {
			require.Contains(t, says, part)
		}
		require.Empty(t, s.tries)
		require.Empty(t, s.deletes)
		for _, action := range s.client.Actions() {
			require.NotEqual(t, "patch", action.GetVerb(), "the node was cordoned")
		}

		// With its own switch they go as any other, with their own time and never against a budget.
		s = newSiege(t, map[string]any{"evictUnowned": true, "timeoutSeconds": int64(3)}, pods()...)
		s.evict = func(name string, _ int) error {
			if name == "debug" {
				return refusedByBudget(dbNeeds)
			}
			return nil
		}
		s.run()
		require.ErrorIs(t, s.err, context.DeadlineExceeded)
		require.Len(t, s.tries, 3)
		require.Empty(t, s.deletes)
	})
}

func messageOf(t *testing.T, err error) string {
	t.Helper()
	var told *resource.ResourceOperationError
	require.ErrorAs(t, err, &told)
	return told.Message
}

// One can come between the first look and the cordon.
func TestDrainLooksForPodsWithoutAnOwnerAgain(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, nil, testPodOnNode("web-1", "shop", "worker"))
		s.client.PrependReactor("patch", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
			return false, nil, s.client.Tracker().Add(testPodOnNode("debug", "shop", "worker", alone))
		})
		s.run()
		require.Equal(t, messageOf(t, s.err), "shop/debug has no owner that starts it again. \"Evict unowned Pods\" evicts such Pods. No Pod was evicted. Node worker stays cordoned.")
		require.Empty(t, s.tries)
	})
}

// A host shows the message where there is no count.
func TestDrainSaysWhichPodWaitsForWhichBudget(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(12)}, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("db-1", "shop", "worker"), testPodOnNode("web-1", "shop", "worker"))
		s.evict = func(name string, _ int) error {
			if name != "web-1" {
				return refusedByBudget(dbNeeds)
			}
			return nil
		}
		s.run()
		waits, bare := "", 0
		for _, e := range s.events[:len(s.events)-1] {
			if e.Activity != nil && strings.HasSuffix(e.Activity.Message, " waits for budget db, +1") {
				waits = e.Activity.Message
				if e.Data.Map["drained"].Int == "1" { // Until then another Pod stops, and that is counted.
					bare++
					require.Equal(t, &resource.ActivityProgress{Kind: "indeterminate"}, e.Activity.Progress)
				}
			}
		}
		require.NotZero(t, bare)
		require.Contains(t, []string{"db-0 waits for budget db, +1", "db-1 waits for budget db, +1"}, waits)
		require.Equal(t, "units", s.last().Activity.Progress.Kind, "the end has its count")
	})
}

// The answer to an eviction can be lost while the Pod goes. A look tells.
func TestDrainLooksWhatBecameOfAnEvictionWithoutAnAnswer(t *testing.T) {
	lost := func(t *testing.T, change func(s *siege)) *siege {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(30)}, testPodOnNode("db-0", "shop", "worker"))
		s.evict = func(string, int) error { change(s); return io.ErrUnexpectedEOF }
		s.run()
		require.Len(t, s.tries, 1, "it is not asked for again")
		return s
	}
	t.Run("gone", func(t *testing.T) {
		siegeOf(t, func(t *testing.T) {
			s := lost(t, func(s *siege) { s.gone("shop", "db-0") })
			require.NoError(t, s.err)
			require.Equal(t, []any{sdkaction.EventComplete, "1"}, []any{s.last().Type, s.last().Data.Map["drained"].Int})
			for _, p := range s.last().Activity.Run.Phases {
				require.NotEqual(t, resource.ActivityFailed, p.State)
			}
		})
	})
	t.Run("on its way", func(t *testing.T) {
		siegeOf(t, func(t *testing.T) {
			s := lost(t, func(s *siege) {
				now, pod := metav1.Now(), testPodOnNode("db-0", "shop", "worker")
				pod.DeletionTimestamp, pod.Finalizers = &now, []string{"x/y"}
				require.NoError(t, s.client.Tracker().Update(podsResource, pod, "shop"))
				s.after(5*time.Second, func() { s.gone("shop", "db-0") })
			})
			require.NoError(t, s.err)
			require.Equal(t, "1", s.last().Data.Map["drained"].Int)
		})
	})
	t.Run("counted beside one that is refused", func(t *testing.T) {
		siegeOf(t, func(t *testing.T) {
			s := newSiege(t, nil, testPodOnNode("db-0", "shop", "worker"), testPodOnNode("web", "shop", "worker"))
			s.evict = func(name string, _ int) error {
				if name == "web" {
					return apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, name, errors.New("canary"))
				}
				s.gone("shop", name)
				return io.ErrUnexpectedEOF
			}
			s.run()
			require.Equal(t, "Eviction of 1 Pod refused: Forbidden. 1 of 2 Pods was evicted. Left: shop/web. Node worker stays cordoned.", s.last().Error.Message)
		})
	})
	t.Run("still there", func(t *testing.T) {
		siegeOf(t, func(t *testing.T) {
			s := lost(t, func(*siege) {})
			require.ErrorIs(t, s.err, io.ErrUnexpectedEOF)
			require.Equal(t, "Eviction of 1 Pod got no answer. 0 of 1 Pod was evicted. Left: shop/db-0. Node worker stays cordoned.", s.last().Error.Message)
		})
	})
}

// A Pod can go in the last second of the time.
func TestDrainLooksOnceMoreAtItsEnd(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(30)}, testPodOnNode("slow", "shop", "worker"), testPodOnNode("web", "shop", "worker"))
		s.client.PrependReactor("create", "pods", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, nil })
		looks := 0
		s.client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
			if time.Since(s.start) == 30*time.Second {
				if looks++; looks == 2 {
					s.gone("shop", "web")
				}
			}
			return false, nil, nil
		})
		s.run()
		require.Equal(t, "Timed out after 30 seconds. 2 of 2 Pods were evicted. Left: shop/slow. Node worker stays cordoned.", s.last().Error.Message)
	})
}

// However many Pods a budget holds, one request looks at all of them.
func TestDrainLooksAtAllPodsAtOnce(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		var pods []*corev1.Pod
		for i := range 40 {
			pods = append(pods, testPodOnNode(fmt.Sprintf("db-%02d", i), "shop", "worker"))
		}
		s := newSiege(t, map[string]any{"timeoutSeconds": int64(20)}, pods...)
		s.evict = func(string, int) error { return refusedByBudget(dbNeeds) }
		s.run()
		counts := make(map[string]int)
		for _, action := range s.client.Actions() {
			counts[action.GetVerb()+" "+action.GetResource().Resource]++
		}
		require.Equal(t, 160, len(s.tries), "every 5 seconds")
		require.Zero(t, counts["get pods"])
		require.LessOrEqual(t, counts["list pods"], 8)
		require.LessOrEqual(t, counts["get nodes"], 18, "before every ten evictions")
	})
}

// slowly answers each request after a time of its own, as many at once as there are. A fake client answers one by one.
func TestDrainEvictsSomePodsSideBySide(t *testing.T) {
	siegeOf(t, func(t *testing.T) {
		var mu sync.Mutex
		now, most, budget := 0, 0, 2 // The budget allows two of the three Pods of db.
		there := make(map[string]*corev1.Pod)
		for i := range 25 {
			pod := testPodOnNode(fmt.Sprintf("web-%02d", i), "shop", "worker")
			there[pod.Name] = pod
		}
		for _, name := range []string{"db-0", "db-1", "db-2"} {
			there[name] = testPodOnNode(name, "shop", "worker")
		}
		answers := func(code int, body any) (*http.Response, error) {
			data, err := json.Marshal(body)
			return &http.Response{StatusCode: code, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(data))}, err
		}
		kube, err := kubernetes.NewForConfigAndClient(&rest.Config{Host: "https://cluster.invalid", QPS: -1}, &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			evicts := strings.HasSuffix(r.URL.Path, "/eviction")
			mu.Lock()
			if evicts {
				now++
				most = max(most, now)
			}
			mu.Unlock()
			time.Sleep(2 * time.Second)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case evicts:
				now--
				name := strings.Split(r.URL.Path, "/")[6]
				if strings.HasPrefix(name, "db-") {
					if budget == 0 {
						return answers(429, refusedByBudget(dbNeeds).(*apierrors.StatusError).ErrStatus)
					}
					budget--
				}
				delete(there, name)
				return answers(201, metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Success"})
			case r.URL.Path == "/api/v1/pods":
				out := corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}}
				for _, name := range slices.Sorted(maps.Keys(there)) {
					out.Items = append(out.Items, *there[name])
				}
				return answers(200, out)
			}
			node := testNode("worker", withUnschedulable)
			node.TypeMeta = metav1.TypeMeta{Kind: "Node", APIVersion: "v1"}
			return answers(200, node)
		})})
		require.NoError(t, err)
		s := &siege{T: t, set: &clients.ClientSet{KubeClient: kube}, params: map[string]any{"timeoutSeconds": int64(25)}, start: time.Now(), ctx: t.Context()}
		s.run()
		require.Equal(t, 10, most)
		require.Contains(t, s.last().Error.Message, "27 of 28 Pods were evicted. Left: shop/db-")
	})
}

// A host shows the last message of a run that failed. It says why, also when no Pod was chosen yet.
func TestDrainThatEndsEarlySaysWhy(t *testing.T) {
	forbidden := func(resource string) error {
		return apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "worker", errors.New("canary"))
	}
	const owner = `shop/debug has no owner that starts it again. "Evict unowned Pods" evicts such Pods. `
	for name, c := range map[string]struct {
		pods       []*corev1.Pod
		verb, what string
		nth        int
		err        error
		says       string
		reason     string
	}{
		"a Pod without an owner":        {pods: []*corev1.Pod{testPodOnNode("debug", "shop", "worker", alone)}, says: owner + "Nothing was changed.", reason: "Refused"},
		"one that came with the cordon": {verb: "patch", what: "nodes", nth: 1, says: owner + "No Pod was evicted. Node worker stays cordoned.", reason: "Refused"},
		"no right to read":              {verb: "list", what: "pods", nth: 1, err: forbidden("pods"), says: "Pods could not be read: Forbidden. Nothing was changed.", reason: "Forbidden"},
		"no right to cordon":            {verb: "patch", what: "nodes", nth: 1, err: forbidden("nodes"), says: "Could not cordon the node: Forbidden.", reason: "Forbidden"},
		"no answer to the cordon":       {verb: "patch", what: "nodes", nth: 1, err: io.ErrUnexpectedEOF, says: "Node worker may be cordoned now. The answer of the API server was lost."},
		"unread after the cordon":       {verb: "list", what: "pods", nth: 2, err: unread(), says: "Pods could not be read: ServiceUnavailable. Node worker stays cordoned.", reason: "ServiceUnavailable"},
	} {
		t.Run(name, func(t *testing.T) {
			siegeOf(t, func(t *testing.T) {
				s := newSiege(t, nil, c.pods...)
				n := 0
				if c.verb != "" {
					s.client.PrependReactor(c.verb, c.what, func(k8stesting.Action) (bool, runtime.Object, error) {
						if n++; n != c.nth {
							return false, nil, nil
						}
						if c.err == nil {
							require.NoError(t, s.client.Tracker().Add(testPodOnNode("debug", "shop", "worker", alone)))
						}
						return c.err != nil, nil, c.err
					})
				}
				s.run()
				require.Error(t, s.err)
				require.Empty(t, s.tries)
				var last *resource.ActivityPresentation
				for _, e := range s.events {
					if e.Activity != nil {
						last = e.Activity
					}
				}
				require.Equal(t, c.says, last.Message)
				require.True(t, slices.ContainsFunc(last.Run.Phases, func(p resource.ActivityPhase) bool {
					return p.State == resource.ActivityFailed && p.Reason == c.reason
				}), standsOf(last.Run))
				if c.reason == "Refused" {
					require.Equal(t, sdkaction.EventError, s.last().Type)
					// Once the node is cordoned no end is a refusal of the drain.
					code := "CONFLICT"
					if c.verb != "" {
						code = "PARTIAL_RESULT"
					}
					require.Equal(t, []string{code, c.says}, []string{s.last().Error.Code, s.last().Error.Message})
				}
			})
		})
	}
}

// A host cuts the last message. The names come first, and no more of them than fit.
func TestDrainNamesPodsWithoutAnOwnerFirst(t *testing.T) {
	require.Equal(t, "dr/lone has no owner that starts it again.", unownedSay([]string{"dr/lone"}))
	require.Equal(t, "dr/lone, dr/two have no owner that starts them again.", unownedSay([]string{"dr/lone", "dr/two"}))
	require.Equal(t, "dr/lone, dr/two, +3 have no owner that starts them again.", unownedSay([]string{"dr/lone", "dr/two", "a/b", "a/c", "a/d"}))
}
