package resourcers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func ownedBy(kind, name string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		pod.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: kind, Name: name, UID: k8stypes.UID("uid-" + name), Controller: new(true)}}
	}
}

func refusedByBudget(says string) error {
	err := apierrors.NewTooManyRequests("canary-text", 10) // As for a budget that is being processed.
	err.ErrStatus.Details.Causes = append(err.ErrStatus.Details.Causes, metav1.StatusCause{Type: policyv1.DisruptionBudgetCause, Message: says})
	return err
}

// alone has no owner that starts it again.
func alone(pod *corev1.Pod) { pod.OwnerReferences = nil }

// oneByOne is for a test whose API server answers one request after the other, as a fake one does.
func oneByOne(t *testing.T) {
	together := drainTogether
	drainTogether = 1
	t.Cleanup(func() { drainTogether = together })
}

type drained struct {
	events []nodeDrainEvent
	runs   []*resource.ActivityRun
	at     []time.Time
	err    error
}

// drains runs a drain whose evictions are answered by evict. A Pod whose eviction was accepted is gone after that time.
func drains(t *testing.T, takes, stops time.Duration, evict func(name string) error, pods ...*corev1.Pod) (out drained) {
	t.Helper()
	oneByOne(t)
	objects := []runtime.Object{testNode("worker")}
	for _, pod := range pods {
		objects = append(objects, pod)
	}
	cs := newNodeClientSet(objects...)
	client := cs.KubeClient.(*fake.Clientset)
	client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		time.Sleep(takes)
		eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
		if err := evict(eviction.Name); err != nil {
			return true, nil, err
		}
		time.AfterFunc(stops, func() {
			_ = client.Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), eviction.Namespace, eviction.Name)
		})
		return true, nil, nil
	})
	stream, done := make(chan nodeDrainEvent), make(chan error, 1)
	go func() {
		request := workloadActionRequest("drain", "worker", "", map[string]any{"evictUnowned": true})
		request.Reference.Address.Provider, request.Reference.Address.Authority = "kubernetes", "cluster"
		done <- newTestNodeResourcer().StreamAction(context.Background(), cs, request, stream)
		close(stream)
	}()
	for event := range stream {
		out.events = append(out.events, event)
		if event.Activity == nil {
			continue
		}
		require.NoError(t, resource.ValidateActivityPresentation(event.Activity.WithBoundedRun()))
		if event.Activity.Run != nil {
			out.runs, out.at = append(out.runs, event.Activity.Run), append(out.at, time.Now())
		}
	}
	out.err = <-done
	return out
}

func standsOf(run *resource.ActivityRun) (out []string) {
	for _, p := range run.Phases {
		out = append(out, fmt.Sprintf("phase %s %s %s", p.ID, p.State, p.Reason))
	}
	for _, g := range run.Groups {
		out = append(out, fmt.Sprintf("%s %s %s %s %d+%d/%d", g.Kind, g.Title, g.State, g.Reason, g.Done, g.Failed, g.Total))
	}
	for _, it := range run.Items {
		out = append(out, fmt.Sprintf("%s of %s %s %s", it.Title, it.Group, it.State, it.Reason))
	}
	return out
}

func TestDrainActivityNamesThePodThatABudgetHolds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		got := drains(t, 10*time.Millisecond, time.Second, func(name string) error {
			if name == "db-0" {
				return refusedByBudget("The disruption budget db needs 1 healthy pods and has 1 currently")
			}
			return nil
		}, testPodOnNode("alone", "shop", "worker", alone), testPodOnNode("db-0", "shop", "worker", ownedBy("StatefulSet", "db")), testPodOnNode("web-1", "shop", "worker", ownedBy("ReplicaSet", "web-7d9c")))
		require.Error(t, got.err)
		last := got.runs[len(got.runs)-1]
		require.Equal(t, []string{
			"phase cordon done ", "phase evict failed Timeout", "phase wait skipped ",
			"StatefulSet db blocked db 0+0/1", "ReplicaSet web-7d9c done  1+0/1", "PodDisruptionBudget db blocked  0+0/1",
			"alone of  done ", "db-0 of uid-db blocked db", "web-1 of uid-web-7d9c done ",
		}, standsOf(last))
		require.Equal(t, "The disruption budget db needs 1 healthy pod and has 1 currently.", last.Items[1].Message)
		require.Equal(t, "k8s:apps/statefulsets", last.Groups[0].Resource.Address.Type)
		require.Equal(t, "cluster", last.Items[1].Resource.Address.Authority)
	})
}

// A rollout can have Pods of two ReplicaSets on the node. A person knows the Deployment. A ReplicaSet of its own stays one.
func TestDrainActivityNamesTheDeployment(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		of := func(name, set, hash string) *corev1.Pod {
			pod := testPodOnNode(name, "shop", "worker", ownedBy("ReplicaSet", set))
			pod.Labels = map[string]string{"pod-template-hash": hash}
			return pod
		}
		got := drains(t, 0, 10*time.Second, func(string) error { return nil }, of("web-1", "web-7d9c", "7d9c"), of("web-2", "web-5f6b", "5f6b"), of("own-1", "own", ""), of("odd-1", "odd", "7d9c"))
		require.NoError(t, got.err)
		run := got.runs[len(got.runs)-1]
		require.Equal(t, []string{"ReplicaSet odd done  1+0/1", "ReplicaSet own done  1+0/1", "Deployment web done  2+0/2"}, standsOf(run)[3:6])
		at := run.Groups[2].Resource
		require.Equal(t, []any{"k8s:apps/deployments", "web", true}, []any{at.Address.Type, at.Address.ID, at.Incarnation == nil})
	})
}

// The API server, a webhook and an aggregated API write the text of a refusal, and it can hold anything.
func TestDrainActivityRepeatsNoTextOfAServer(t *testing.T) {
	for name, c := range map[string]struct {
		err                    error
		state                  resource.ActivityState
		reason, message, phase string
	}{
		"a budget with another sentence": {refusedByBudget("canary budget"), resource.ActivityBlocked, "DisruptionBudget", "A disruption budget allows no eviction now.", "Timeout"},
		"too many requests":              {apierrors.NewTooManyRequests("canary", 0), resource.ActivitySkipped, "TooManyRequests", "", "Timeout"},
		"a reason of its own":            {&apierrors.StatusError{ErrStatus: metav1.Status{Status: "Failure", Code: 403, Reason: "canary", Message: "canary"}}, resource.ActivityFailed, "", "", ""},
		"no answer":                      {io.ErrUnexpectedEOF, resource.ActivityUnknown, "", "The answer of the API server was lost.", ""},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				got := drains(t, 0, time.Second, func(string) error { return c.err }, testPodOnNode("a", "shop", "worker"))
				last := got.runs[len(got.runs)-1]
				it := last.Items[0]
				require.Equal(t, []any{c.state, c.reason, c.message, c.phase}, []any{it.State, it.Reason, it.Message, last.Phases[1].Reason})
				for _, event := range got.events {
					require.NotContains(t, textOfEvent(event), "canary")
				}
			})
		})
	}
}

func textOfEvent(event nodeDrainEvent) string {
	data, _ := json.Marshal(event.Activity)
	return string(data)
}

// Nothing else happens while a Pod stops, and what was held back for the rate is told all the same.
func TestDrainActivitySaysThatItWaits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		got := drains(t, 0, 10*time.Second, func(string) error { return nil }, testPodOnNode("web", "shop", "worker", alone))
		require.NoError(t, got.err)
		require.Equal(t, []string{"phase cordon done ", "phase evict done ", "phase wait running ", "web of  running Terminating"}, standsOf(got.runs[len(got.runs)-3]))
	})
}

func TestDrainActivityIsToldTwiceASecondAndToTheEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var pods []*corev1.Pod
		for i := range 200 {
			pods = append(pods, testPodOnNode(fmt.Sprintf("web-%03d", i), "shop", "worker", ownedBy("ReplicaSet", fmt.Sprintf("web-%d", i%20))))
		}
		got := drains(t, 20*time.Millisecond, 3*time.Second, func(string) error { return nil }, pods...)
		require.NoError(t, got.err)
		for i := 1; i < len(got.at)-1; i++ {
			require.GreaterOrEqual(t, got.at[i].Sub(got.at[i-1]), 500*time.Millisecond)
			require.NotEqual(t, got.runs[i-1], got.runs[i])
		}
		require.Greater(t, len(got.runs), 8)
		terminal := got.events[len(got.events)-1]
		require.Equal(t, sdkaction.EventComplete, terminal.Type)
		run := terminal.Activity.Run
		require.Equal(t, []string{"phase cordon done ", "phase evict done ", "phase wait done ", "ReplicaSet web-0 done  10+0/10"}, standsOf(run)[:4])
		require.Len(t, run.Groups, 20)
		require.Len(t, run.Items, 200)
		bounded := resource.BoundActivityRun(*run)
		t.Logf("%d runs, %d Pods of 200 fit", len(got.runs), len(bounded.Items))
	})
}
