//go:build canary

// Canary leak test of the log feed (plan item E11, local M0 version): the source engine follows a StatefulSet and a
// Deployment of a canary namespace whose lists, watches and watch error events fail with messages naming the canaries,
// and the native log error path. canary.Recorder.Assert fails if a canary reaches a span or a log line at Warn or above.
// Run with `make canary`.
package logs

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/omniview/kubernetes/pkg/canary"
	logging "github.com/omniviewdev/plugin-sdk/log"
)

func canaryDenied(what string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: 403, Reason: metav1.StatusReasonForbidden,
		Message: fmt.Sprintf("%s in namespace %q is forbidden for context %q (%s)", what, canary.Namespace, canary.Context, canary.Kubeconfig)}}
}

func inCanaryNamespace(pod *corev1.Pod) { pod.Namespace = canary.Namespace }

func TestCanaryLogFeed(t *testing.T) {
	recorder := canary.Install(t)
	labels := map[string]string{"app": "app-canary-q7"}
	statefulSet := testStatefulSet("sts-canary-q7", labels)
	statefulSet.Namespace = canary.Namespace
	deployment := testDeployment(canary.Deployment, labels)
	deployment.Namespace = canary.Namespace
	engineOf := func(api *fakeAPI) *engine { return &engine{log: logging.Default(), clock: api.clock, jitter: noJitter} }

	t.Run("watch error event, then the relist fails", func(t *testing.T) {
		api := newFakeAPI(t, statefulSet)
		api.setPods(testPod(canary.Pod, inCanaryNamespace, labeled(labels), ownedBy("StatefulSet", statefulSet.Name)))
		api.startWith(engineOf(api), subject{resourceStatefulSets, statefulSet.Name, canary.Namespace, nil, ""})
		require.Equal(t, "pods", api.attempt())
		api.failList("pods", canaryDenied("list of pods of "+statefulSet.Name))
		api.watcher("pods").Error(&metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonExpired, Code: 410,
			Message: "watch of " + canary.Pod + " in " + canary.Namespace + " expired"})
		api.waitBackoff(500 * time.Millisecond)
		api.waitTimer()
	})

	t.Run("the watch is denied", func(t *testing.T) {
		api := newFakeAPI(t, statefulSet)
		api.setPods(testPod(canary.Pod, inCanaryNamespace, labeled(labels), ownedBy("StatefulSet", statefulSet.Name)))
		api.failWatch("pods", canaryDenied("watch of pods of "+statefulSet.Name))
		api.startWith(engineOf(api), subject{resourceStatefulSets, statefulSet.Name, canary.Namespace, nil, ""})
		require.Equal(t, "pods", api.attempt())
		api.waitBackoff(500 * time.Millisecond)
		require.Equal(t, "pods", api.attempt())
	})

	t.Run("the watch cannot be created", func(t *testing.T) {
		api := newFakeAPI(t, statefulSet)
		api.setPods(testPod(canary.Pod, inCanaryNamespace, labeled(labels), ownedBy("StatefulSet", statefulSet.Name)))
		api.failWatch("pods", apierrors.NewInternalError(errors.New("etcd of "+canary.Context+" lost "+canary.Namespace)))
		api.startWith(engineOf(api), subject{resourceStatefulSets, statefulSet.Name, canary.Namespace, nil, ""})
		require.Equal(t, "pods", api.attempt())
		api.waitBackoff(500 * time.Millisecond)
		require.Equal(t, "pods", api.attempt())
	})

	t.Run("the ReplicaSets of a Deployment are denied and given up", func(t *testing.T) {
		api := newFakeAPI(t, deployment)
		set := testReplicaSet("rs-canary-q7", controlledBy("Deployment", deployment.Name), labeledSet(labels))
		set.Namespace = canary.Namespace
		api.setReplicaSets(set)
		api.setPods(testPod(canary.Pod, inCanaryNamespace, ownedBy("ReplicaSet", set.Name), labeled(labels), templateHash("a")))
		api.failWatch("replicasets", canaryDenied("watch of replicasets of "+deployment.Name))
		api.startWith(engineOf(api), subject{resourceDeployments, deployment.Name, canary.Namespace, nil, ""})
		require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
		require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
	})

	t.Run("the workload is not there", func(t *testing.T) {
		api := newFakeAPI(t)
		api.getErr["statefulsets"] = apierrors.NewNotFound(schema.GroupResource{Group: "apps", Resource: "statefulsets"}, "sts-canary-q7")
		_, err := engineOf(api).open(t.Context(), api.kube, subject{resourceStatefulSets, "sts-canary-q7", canary.Namespace, nil, ""})
		require.Error(t, err)
	})

	t.Run("native log operations fail", func(t *testing.T) {
		for _, err := range []error{
			canaryDenied("log of pod " + canary.Pod),
			apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, canary.Pod),
			fmt.Errorf("stream %s/%s container %s: %w", canary.Namespace, canary.Pod, canary.Container, errors.New("connection reset by peer")),
			fmt.Errorf("open %s: %w", canary.Kubeconfig, context.DeadlineExceeded),
		} {
			_ = safeLogError(context.Background(), logging.Default(), "open", err)
		}
	})

	stats := recorder.Assert(t)
	stats.RequireSome(t)
	require.Positive(t, stats.Shipped)
}
