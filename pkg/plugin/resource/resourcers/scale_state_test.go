package resourcers

import (
	"context"
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func scaler(name, kind, target string, minimum *int32, maximum int32) *autoscalingv2.HorizontalPodAutoscaler {
	return &autoscalingv2.HorizontalPodAutoscaler{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"},
		Spec: autoscalingv2.HorizontalPodAutoscalerSpec{
			ScaleTargetRef: autoscalingv2.CrossVersionObjectReference{APIVersion: "apps/v1", Kind: kind, Name: target},
			MinReplicas:    minimum, MaxReplicas: maximum,
		},
	}
}

func TestScaleStateSaysTheReplicasAndTheBoundsThatAnAutoscalerKeeps(t *testing.T) {
	whole := func(n string) *resource.Value { return &resource.Value{Kind: "int64", Int: n} }
	replicas := int32(3)
	deployment := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"}, Spec: appsv1.DeploymentSpec{Replicas: &replicas}}
	read := func(t *testing.T, client *fake.Clientset) resource.FieldState {
		r := NewDeploymentResourcer(zap.NewNop().Sugar())
		actions, err := r.GetActions(context.Background(), nil)
		require.NoError(t, err)
		var scale, state = actions[0], actions[0]
		for _, action := range actions {
			switch action.ID {
			case "scale":
				scale = action
			case "scale-state":
				state = action
			}
		}
		require.Equal(t, "scale-state", scale.FormState)
		require.True(t, state.Hidden)
		result, err := r.ExecuteAction(context.Background(), &clients.ClientSet{KubeClient: client}, workloadActionRequest("scale-state", "web", "shop", nil))
		require.NoError(t, err)
		parsed, err := resource.ParseFormState(result, *scale.ParamsSchema)
		require.NoError(t, err)
		return parsed.Fields["replicas"]
	}

	t.Run("an autoscaler of the deployment", func(t *testing.T) {
		field := read(t, fake.NewClientset(deployment.DeepCopy(), scaler("other", "StatefulSet", "web", nil, 4), scaler("web-hpa", "Deployment", "web", new(int32(2)), 8)))
		assert.Equal(t, resource.FieldState{Current: whole("3"), Minimum: whole("2"), Maximum: whole("8"), Unit: "replicas", SetBy: "web-hpa"}, field)
	})
	t.Run("one replica is said as one", func(t *testing.T) {
		one := deployment.DeepCopy()
		one.Spec.Replicas = new(int32(1))
		assert.Equal(t, resource.FieldState{Current: whole("1"), Unit: "replica"}, read(t, fake.NewClientset(one)))
	})
	t.Run("a minimum that is not set is one", func(t *testing.T) {
		field := read(t, fake.NewClientset(deployment.DeepCopy(), scaler("web-hpa", "Deployment", "web", nil, 8)))
		assert.Equal(t, whole("1"), field.Minimum)
	})
	t.Run("none states nothing of one", func(t *testing.T) {
		assert.Equal(t, resource.FieldState{Current: whole("3"), Unit: "replicas"}, read(t, fake.NewClientset(deployment.DeepCopy())))
	})
	t.Run("two state no bounds, and that there are several", func(t *testing.T) {
		client := fake.NewClientset(deployment.DeepCopy(), scaler("a", "Deployment", "web", nil, 8), scaler("b", "Deployment", "web", nil, 9))
		assert.Equal(t, resource.FieldState{Current: whole("3"), Unit: "replicas", SetBy: "several autoscalers"}, read(t, client))
	})
	t.Run("autoscalers that cannot be listed are not known", func(t *testing.T) {
		client := fake.NewClientset(deployment.DeepCopy())
		client.PrependReactor("list", "horizontalpodautoscalers", func(ktesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("forbidden")
		})
		assert.Equal(t, resource.FieldState{Current: whole("3"), Unit: "replicas"}, read(t, client))
	})
}
