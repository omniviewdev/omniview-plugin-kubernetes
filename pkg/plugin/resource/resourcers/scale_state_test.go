package resourcers

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	autoscalingclient "k8s.io/client-go/kubernetes/typed/autoscaling/v2"
	"k8s.io/client-go/rest"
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

// Whoever asks for a number of replicas is told before the yes who else sets it.
func TestThePreviewOfAScaleNamesTheAutoscaler(t *testing.T) {
	long := strings.Repeat("a", 253)
	refused := apierrors.NewForbidden(autoscalingv2.Resource("horizontalpodautoscalers"), "", errors.New("not yours"))
	two, none := new(int32(2)), new(int32(0))
	otherGroup := scaler("web-hpa", "", "web", two, 4)
	otherGroup.Spec.ScaleTargetRef.APIVersion = "example.com/v1"
	for name, tc := range map[string]struct {
		scalers []*autoscalingv2.HorizontalPodAutoscaler // The kind is that of the workload where none is named.
		listed  error
		wants   int
		says    []string
	}{
		"in range":              {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", two, 4)}, nil, 3, []string{"Autoscaler web-hpa keeps 2 to 4 replicas and can change this again"}},
		"at the maximum":        {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", two, 4)}, nil, 4, []string{"Autoscaler web-hpa keeps 2 to 4 replicas and can change this again"}},
		"above the maximum":     {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", nil, 4)}, nil, 9, []string{"Autoscaler web-hpa keeps 1 to 4 replicas and will change 9 to 4"}},
		"below the minimum":     {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", two, 4)}, nil, 1, []string{"Autoscaler web-hpa keeps 2 to 4 replicas and will change 1 to 2"}},
		"none, which pauses it": {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", two, 4)}, nil, 0, []string{"Autoscaler web-hpa keeps 2 to 4 replicas, but does nothing at 0"}},
		"none, which it may do": {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", none, 4)}, nil, 0, []string{"Autoscaler web-hpa keeps 0 to 4 replicas and can change this again"}},
		"several":               {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("a", "", "web", two, 4), scaler("b", "", "web", two, 5)}, nil, 9, []string{"Several autoscalers target this workload"}},
		"a name too long to say": {
			[]*autoscalingv2.HorizontalPodAutoscaler{scaler(long, "", "web", two, 4)}, nil, 9, []string{"An autoscaler keeps 2 to 4 replicas and will change 9 to 4"},
		},
		"another kind of the same name":  {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "ReplicaSet", "web", two, 4)}, nil, 9, nil},
		"another group of the same name": {[]*autoscalingv2.HorizontalPodAutoscaler{otherGroup}, nil, 9, nil},
		"another name":                   {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "api", two, 4)}, nil, 9, nil},
		"no autoscaler":                  {nil, nil, 9, nil},
		"may not be read":                {[]*autoscalingv2.HorizontalPodAutoscaler{scaler("web-hpa", "", "web", two, 4)}, refused, 9, nil},
	} {
		for _, kind := range []string{"Deployment", "StatefulSet"} {
			t.Run(name+"/"+kind, func(t *testing.T) {
				deployment, set := testDeployment("web", "shop", 2), testStatefulSet("web", "shop", 2)
				deployment.ResourceVersion, set.ResourceVersion = "10", "10"
				kube := fake.NewClientset(deployment, set)
				for _, item := range tc.scalers {
					item = item.DeepCopy()
					if item.Spec.ScaleTargetRef.Kind == "" {
						item.Spec.ScaleTargetRef.Kind = kind
					}
					require.NoError(t, kube.Tracker().Add(item))
				}
				if tc.listed != nil {
					kube.PrependReactor("list", "horizontalpodautoscalers", func(ktesting.Action) (bool, runtime.Object, error) { return true, nil, tc.listed })
				}
				serveDryRun(kube)
				var resourcer interface {
					PreviewAction(context.Context, *clients.ClientSet, resource.ActionRequest) (sdkaction.Preview, error)
				} = newTestDeploymentResourcer()
				if kind == "StatefulSet" {
					resourcer = newTestStatefulSetResourcer()
				}

				preview, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, workloadActionRequest("scale", "web", "shop", map[string]any{"replicas": tc.wants}))

				require.NoError(t, err)
				require.Equal(t, tc.says, preview.Warnings)
				require.Empty(t, preview.Blockers)
				require.Len(t, preview.Changes, 1)
				require.NoError(t, preview.Validate())
			})
		}
	}
}

// silentAutoscalers never answers what autoscalers there are.
type silentAutoscalers struct {
	kubernetes.Interface
	autoscalingclient.AutoscalingV2Interface
	autoscalingclient.HorizontalPodAutoscalerInterface
}

func (s silentAutoscalers) AutoscalingV2() autoscalingclient.AutoscalingV2Interface { return s }

func (s silentAutoscalers) HorizontalPodAutoscalers(string) autoscalingclient.HorizontalPodAutoscalerInterface {
	return s
}

func (s silentAutoscalers) RESTClient() rest.Interface { return nil }

func (s silentAutoscalers) List(ctx context.Context, _ metav1.ListOptions) (*autoscalingv2.HorizontalPodAutoscalerList, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// The preview has a time of its own, and the warning is only advice.
func TestThePreviewOfAScaleWaitsShortlyForTheAutoscalers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		deployment := testDeployment("web", "shop", 2)
		deployment.ResourceVersion = "10"
		kube := fake.NewClientset(deployment)
		serveDryRun(kube)
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		began := time.Now()

		preview, err := newTestDeploymentResourcer().PreviewAction(ctx, &clients.ClientSet{KubeClient: silentAutoscalers{Interface: kube}}, workloadActionRequest("scale", "web", "shop", map[string]any{"replicas": 9}))

		require.NoError(t, err)
		require.Empty(t, preview.Warnings)
		require.Len(t, preview.Changes, 1)
		require.Equal(t, 3*time.Second, time.Since(began))
	})
}
