//go:build canary

// Canary leak test of the native actions (plan item E11, local M0 version): node cordon, taints, conditions and drain at
// every stage, and the workload actions of Deployments, StatefulSets, DaemonSets, CronJobs and Pods, for canary objects of
// a canary connection, with every write refused by a message that names the canaries. canary.Recorder.Assert fails if a
// canary reaches a span or a log line at Warn or above. Run with `make canary`.
package resourcers

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/canary"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func canaryForbidden(resourceName, name string) error {
	return apierrors.NewForbidden(schema.GroupResource{Resource: resourceName}, name,
		fmt.Errorf("user of context %s may not touch %s in %s (%s)", canary.Context, name, canary.Namespace, canary.Kubeconfig))
}

func canaryActionRequest(action, id, namespace string, params map[string]any) resource.ActionRequest {
	request := workloadActionRequest(action, id, namespace, params)
	request.Route.Connection = canary.Context
	return request
}

type executor interface {
	ExecuteAction(context.Context, *clients.ClientSet, resource.ActionRequest) (resource.Value, error)
}

type streamer interface {
	StreamAction(context.Context, *clients.ClientSet, resource.ActionRequest, chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]) error
}

func drainEvents() chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation] {
	stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 256)
	return stream
}

func TestCanaryNativeActions(t *testing.T) {
	recorder := canary.Install(t)
	ctx := t.Context()
	node := testNode(canary.Node, withTaints(corev1.Taint{Key: "taint-canary-q7", Value: "v-canary-q7", Effect: corev1.TaintEffectNoSchedule}))
	pod := testPodOnNode(canary.Pod, canary.Namespace, canary.Node)

	t.Run("node", func(t *testing.T) {
		for _, tc := range []struct {
			action string
			params map[string]any
			verb   string
		}{
			{"cordon", nil, "patch"},
			{"uncordon", nil, "patch"},
			{"add-taint", map[string]any{"key": "other-canary-q7", "value": "v-canary-q7", "effect": "NoSchedule"}, "patch"},
			{"add-taint", map[string]any{"key": "taint-canary-q7", "value": "v-canary-q7", "effect": "NoSchedule"}, ""},
			{"add-taint", map[string]any{"key": "taint-canary-q7", "value": "w-canary-q7", "effect": "NoSchedule"}, ""},
			{"remove-taint", map[string]any{"key": "taint-canary-q7"}, "patch"},
			{"remove-taint", map[string]any{"key": "missing-canary-q7"}, ""},
			{"get-conditions", nil, "get"},
			{"add-taint", map[string]any{"key-canary-q7": "invalid"}, ""},
		} {
			cs := newNodeClientSet(node.DeepCopy())
			if tc.verb != "" {
				cs.KubeClient.(*fake.Clientset).PrependReactor(tc.verb, "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, canaryForbidden("nodes", canary.Node)
				})
			}
			_, err := NewNodeResourcer(zap.S()).ExecuteAction(ctx, cs, canaryActionRequest(tc.action, canary.Node, "", tc.params))
			t.Logf("%s: %v", tc.action, err != nil)
		}
		_, err := NewNodeResourcer(zap.S()).ExecuteAction(ctx, newNodeClientSet(), canaryActionRequest("cordon", "node-missing-canary-q7", "", nil))
		require.Error(t, err)
	})

	t.Run("drain", func(t *testing.T) {
		for _, tc := range []struct {
			name, verb, resource string
			params               map[string]any
		}{
			{"cordon refused", "patch", "nodes", nil},
			{"pods not listed", "list", "pods", nil},
			{"eviction refused", "create", "pods", nil},
			{"force delete refused", "delete", "pods", map[string]any{"force": true}},
			{"pod not observed", "get", "pods", nil},
			{"invalid input", "", "", map[string]any{"key-canary-q7": "val-canary-q7"}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				cs := newNodeClientSet(node.DeepCopy(), pod.DeepCopy())
				client := cs.KubeClient.(*fake.Clientset)
				if tc.verb != "" {
					client.PrependReactor(tc.verb, tc.resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
						return true, nil, canaryForbidden(tc.resource, canary.Pod)
					})
				}
				if tc.name == "force delete refused" {
					client.PrependReactor("create", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
						return true, nil, canaryForbidden("pods/eviction", canary.Pod)
					})
				}
				err := NewNodeResourcer(zap.S()).StreamAction(ctx, cs, canaryActionRequest("drain", canary.Node, "", tc.params), drainEvents())
				t.Logf("drain %s: %v", tc.name, err != nil)
			})
		}
	})

	t.Run("workloads", func(t *testing.T) {
		meta := func(name string) metav1.ObjectMeta {
			return metav1.ObjectMeta{Name: name, Namespace: canary.Namespace, UID: "uid-canary-q7", ResourceVersion: "7"}
		}
		replicas := int32(1)
		for _, tc := range []struct {
			kind     string
			resource string
			object   runtime.Object
			name     string
			actor    any
			actions  []string
		}{
			{"deployment", "deployments", &appsv1.Deployment{ObjectMeta: meta(canary.Deployment), Spec: appsv1.DeploymentSpec{Replicas: &replicas}}, canary.Deployment,
				NewDeploymentResourcer(zap.S()), []string{"restart", "rollout-restart", "scale", "pause", "resume"}},
			{"statefulset", "statefulsets", &appsv1.StatefulSet{ObjectMeta: meta("sts-canary-q7"), Spec: appsv1.StatefulSetSpec{Replicas: &replicas}}, "sts-canary-q7",
				NewStatefulSetResourcer(zap.S()), []string{"restart", "rollout-restart", "scale"}},
			{"daemonset", "daemonsets", &appsv1.DaemonSet{ObjectMeta: meta("ds-canary-q7")}, "ds-canary-q7",
				NewDaemonSetResourcer(zap.S()), []string{"restart", "rollout-restart"}},
			{"cronjob", "cronjobs", &batchv1.CronJob{ObjectMeta: meta("cron-canary-q7"), Spec: batchv1.CronJobSpec{Schedule: "* * * * *"}}, "cron-canary-q7",
				NewCronJobResourcer(zap.S()), []string{"trigger", "suspend", "resume"}},
			{"pod", "pods", pod.DeepCopy(), canary.Pod, NewPodResourcer(zap.S()), []string{"debug", "evict", "delete"}},
		} {
			for _, action := range tc.actions {
				for _, refused := range []string{"patch", "update", "create", "get"} {
					cs := newNodeClientSet(tc.object.DeepCopyObject())
					cs.KubeClient.(*fake.Clientset).PrependReactor(refused, "*", func(k8stesting.Action) (bool, runtime.Object, error) {
						return true, nil, canaryForbidden(tc.resource, tc.name)
					})
					request := canaryActionRequest(action, tc.name, canary.Namespace, map[string]any{"replicas": 3})
					// A short deadline ends rollout observation early, which
					// also drives the observation-lost path.
					actionCtx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
					var err error
					if s, ok := tc.actor.(streamer); ok {
						err = s.StreamAction(actionCtx, cs, request, drainEvents())
					}
					if e, ok := tc.actor.(executor); ok {
						_, err = e.ExecuteAction(actionCtx, cs, request)
					}
					cancel()
					t.Logf("%s %s (%s refused): %v", tc.kind, action, refused, err != nil)
				}
			}
		}
	})

	stats := recorder.Assert(t)
	stats.RequireSome(t)
}
