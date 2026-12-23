package resourcers

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// statusFactsOf derives, as a source does, the facts of the object a typed
// manifest describes: the informer's unstructured form of the same JSON the health
// assessors are given as a record's body.
func statusFactsOf(t *testing.T, group, resourceName, kind string, data []byte) map[string]resource.FactValue {
	t.Helper()
	object := &unstructured.Unstructured{}
	require.NoError(t, object.UnmarshalJSON(data))
	derived := resource.Derive[*unstructured.Unstructured](facts.NewNative(group, resourceName, kind, nil).For("kubernetes", "test"), object)
	require.NotNil(t, derived)
	return derived.Facts
}

func factCount(t *testing.T, derived map[string]resource.FactValue, name string) (int, bool) {
	t.Helper()
	value, ok := derived[name]
	if !ok {
		return 0, false
	}
	require.NotNil(t, value.Number, "%s is not a number", name)
	return int(*value.Number), true
}

// The status facts and the health assessors read the same definitions (the
// default count of a Deployment and a StatefulSet, the nodes a DaemonSet should
// run, the Ready condition of a node) in two forms of one object: the informer's
// unstructured object, and a typed object decoded from a record's body. They must
// answer alike, or a person would be told one count by the health of a workload
// and another by its history.
func TestStatusFactsAgreeWithHealth(t *testing.T) {
	ctx := context.Background()
	logger := zap.NewNop().Sugar()
	assess := func(t *testing.T, assessor interface {
		AssessHealth(context.Context, *clients.ClientSet, resource.GetRequest, resource.Value) (*resource.ResourceHealth, error)
	}, data []byte) *resource.ResourceHealth {
		t.Helper()
		health, err := assessor.AssessHealth(ctx, nil, resource.GetRequest{}, mustTestValue(t, data))
		require.NoError(t, err)
		return health
	}
	// counts reads the two numbers of a message such as "2/3 replicas ready".
	counts := func(t *testing.T, health *resource.ResourceHealth) (first, second int) {
		t.Helper()
		_, err := fmt.Sscanf(health.Message, "%d/%d", &first, &second)
		require.NoError(t, err, health.Message)
		return first, second
	}

	t.Run("deployments want the replicas their health is measured against", func(t *testing.T) {
		for _, replicas := range []*int32{nil, int32Ptr(0), int32Ptr(1), int32Ptr(3)} {
			for _, available := range []int32{0, 1, 3} {
				name := fmt.Sprintf("replicas %v available %d", replicas, available)
				if replicas != nil {
					name = fmt.Sprintf("replicas %d available %d", *replicas, available)
				}
				t.Run(name, func(t *testing.T) {
					data, err := json.Marshal(appsv1.Deployment{
						TypeMeta: metav1.TypeMeta{Kind: "Deployment", APIVersion: "apps/v1"}, ObjectMeta: metav1.ObjectMeta{Name: "web"},
						Spec: appsv1.DeploymentSpec{Replicas: replicas}, Status: appsv1.DeploymentStatus{AvailableReplicas: available, ReadyReplicas: available},
					})
					require.NoError(t, err)
					_, healthDesired := counts(t, assess(t, NewDeploymentResourcer(logger), data))
					desired, ok := factCount(t, statusFactsOf(t, "apps", "deployments", "Deployment", data), facts.DesiredReplicas)
					require.True(t, ok)
					require.Equal(t, healthDesired, desired)
				})
			}
		}
	})

	t.Run("stateful sets want and have what their health says", func(t *testing.T) {
		for _, replicas := range []*int32{nil, int32Ptr(3)} {
			for _, ready := range []int32{0, 2, 3} {
				data, err := json.Marshal(appsv1.StatefulSet{
					TypeMeta: metav1.TypeMeta{Kind: "StatefulSet", APIVersion: "apps/v1"}, ObjectMeta: metav1.ObjectMeta{Name: "db"},
					Spec: appsv1.StatefulSetSpec{Replicas: replicas}, Status: appsv1.StatefulSetStatus{ReadyReplicas: ready},
				})
				require.NoError(t, err)
				healthReady, healthDesired := counts(t, assess(t, NewStatefulSetResourcer(logger), data))
				derived := statusFactsOf(t, "apps", "statefulsets", "StatefulSet", data)
				desired, _ := factCount(t, derived, facts.DesiredReplicas)
				got, _ := factCount(t, derived, facts.ReadyReplicas)
				require.Equal(t, [2]int{healthReady, healthDesired}, [2]int{got, desired}, "replicas %v ready %d", replicas, ready)
			}
		}
	})

	t.Run("daemon sets want and have what their health says", func(t *testing.T) {
		for _, desired := range []int32{1, 5} {
			for _, ready := range []int32{0, 2, 5} {
				data, err := json.Marshal(appsv1.DaemonSet{
					TypeMeta: metav1.TypeMeta{Kind: "DaemonSet", APIVersion: "apps/v1"}, ObjectMeta: metav1.ObjectMeta{Name: "agent"},
					Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: desired, NumberReady: ready},
				})
				require.NoError(t, err)
				healthReady, healthDesired := counts(t, assess(t, NewDaemonSetResourcer(logger), data))
				derived := statusFactsOf(t, "apps", "daemonsets", "DaemonSet", data)
				wanted, _ := factCount(t, derived, facts.DesiredReplicas)
				got, _ := factCount(t, derived, facts.ReadyReplicas)
				require.Equal(t, [2]int{healthReady, healthDesired}, [2]int{got, wanted}, "desired %d ready %d", desired, ready)
			}
		}
	})

	t.Run("nodes are ready when their health does not call them not ready", func(t *testing.T) {
		for _, status := range []corev1.ConditionStatus{corev1.ConditionTrue, corev1.ConditionFalse, corev1.ConditionUnknown} {
			data, err := json.Marshal(corev1.Node{
				TypeMeta: metav1.TypeMeta{Kind: "Node", APIVersion: "v1"}, ObjectMeta: metav1.ObjectMeta{Name: "node-a"},
				Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{
					{Type: corev1.NodeMemoryPressure, Status: corev1.ConditionTrue},
					{Type: corev1.NodeReady, Status: status},
				}},
			})
			require.NoError(t, err)
			health := assess(t, NewNodeResourcer(logger), data)
			ready := statusFactsOf(t, "", "nodes", "Node", data)[facts.Ready]
			require.NotNil(t, ready.Bool, "a node with a Ready condition has a readiness")
			require.Equal(t, health.Reason != "NotReady", *ready.Bool, "Ready condition %s, health %s", status, health.Reason)
		}
		// A node that reports no Ready condition has neither.
		data, err := json.Marshal(corev1.Node{TypeMeta: metav1.TypeMeta{Kind: "Node", APIVersion: "v1"}, ObjectMeta: metav1.ObjectMeta{Name: "node-b"}})
		require.NoError(t, err)
		require.Equal(t, resource.HealthUnknown, assess(t, NewNodeResourcer(logger), data).Status)
		require.NotContains(t, statusFactsOf(t, "", "nodes", "Node", data), facts.Ready)
	})
}
