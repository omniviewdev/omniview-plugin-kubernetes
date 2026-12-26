package resource

import (
	"context"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
)

// The actions that open a state name the one that ends it, and no other action does. The opposite is one a person is
// offered, on the same object, and names none itself.
func TestTheActionsThatLeaveAStateNameTheOneThatEndsIt(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), nil)
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)

	named := map[string]string{}
	for typ, actions := range fixture.Actions {
		for _, action := range actions {
			if action.ReversedBy == "" {
				continue
			}
			named[typ+" "+action.ID] = action.ReversedBy
			opposite := discoveredAction(t, actions, action.ReversedBy)
			assert.Equal(t, action.Scope, opposite.Scope, action.ID)
			assert.Equal(t, sdkaction.EffectWrite, opposite.Effect, action.ID)
			assert.True(t, opposite.PersonEligible(), action.ID)
			assert.Empty(t, opposite.ReversedBy, action.ID)
			assert.NotNil(t, opposite.Availability, "%s: the opposite is offered only while the state holds", action.ID)
		}
	}
	for _, action := range fixture.ConnectionActions {
		assert.Empty(t, action.ReversedBy, action.ID)
	}
	assert.Equal(t, map[string]string{
		"k8s:batch/cronjobs suspend": "resume",
		"k8s:apps/deployments pause": "resume",
		"k8s:/nodes cordon":          "uncordon",
		"k8s:/nodes drain":           "uncordon",
	}, named)
}

// The opposite is offered after the action that opens its state and no longer once it has run itself, on the record a
// read returns whole and on the model record, which leaves managedFields out.
func TestTheOppositeIsOfferedExactlyWhileTheStateHolds(t *testing.T) {
	log := zap.NewNop().Sugar()
	cronJobs, deployments, nodes := resourcers.NewCronJobResourcer(log), resourcers.NewDeploymentResourcer(log), resourcers.NewNodeResourcer(log)
	managed := []metav1.ManagedFieldsEntry{{Manager: "kubectl"}}
	meta := metav1.ObjectMeta{Name: "a", Namespace: "ns", ManagedFields: managed}
	for _, tc := range []struct {
		open, end, typ, namespace string
		gvr                       schema.GroupVersionResource
		object                    runtime.Object
		resourcer                 interface {
			GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
			ExecuteAction(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (resourcev2.Value, error)
		}
		read func(context.Context, *fake.Clientset) (runtime.Object, error)
	}{
		{
			"suspend", "resume", "k8s:batch/cronjobs", "ns", batchv1.SchemeGroupVersion.WithResource("cronjobs"),
			&batchv1.CronJob{ObjectMeta: meta}, cronJobs,
			func(ctx context.Context, c *fake.Clientset) (runtime.Object, error) {
				return c.BatchV1().CronJobs("ns").Get(ctx, "a", metav1.GetOptions{})
			},
		},
		{
			"pause", "resume", "k8s:apps/deployments", "ns", appsv1.SchemeGroupVersion.WithResource("deployments"),
			&appsv1.Deployment{ObjectMeta: meta}, deployments,
			func(ctx context.Context, c *fake.Clientset) (runtime.Object, error) {
				return c.AppsV1().Deployments("ns").Get(ctx, "a", metav1.GetOptions{})
			},
		},
		{
			"cordon", "uncordon", "k8s:/nodes", "", corev1.SchemeGroupVersion.WithResource("nodes"),
			&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "a", ManagedFields: managed}}, nodes,
			func(ctx context.Context, c *fake.Clientset) (runtime.Object, error) {
				return c.CoreV1().Nodes().Get(ctx, "a", metav1.GetOptions{})
			},
		},
	} {
		t.Run(tc.open, func(t *testing.T) {
			ctx := t.Context()
			kube := fake.NewClientset(tc.object)
			client := &clients.ClientSet{KubeClient: kube}
			actions, err := tc.resourcer.GetActions(ctx, client)
			require.NoError(t, err)
			availability := discoveredAction(t, actions, tc.end).Availability
			address := resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "test", Type: tc.typ, ID: "a"}
			if tc.namespace != "" {
				address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: tc.namespace}}
			}
			offered := func() bool {
				object, err := tc.read(ctx, kube)
				require.NoError(t, err)
				raw, err := runtime.DefaultUnstructuredConverter.ToUnstructured(object)
				require.NoError(t, err)
				var answers []bool
				for _, id := range []string{availability.Representation, nativeModelRepresentationVersion + "/" + tc.gvr.GroupVersion().String()} {
					record, err := nativeRecord(&unstructured.Unstructured{Object: raw}, tc.gvr, address, tc.namespace != "", tc.namespace,
						resourcev2.Representation{ID: id, Revision: id}, nil)
					require.NoError(t, err)
					answers = append(answers, holds(t, availability, record))
				}
				assert.Equal(t, answers[0], answers[1], "the two records agree")
				return answers[0]
			}
			run := func(action string) {
				_, err := tc.resourcer.ExecuteAction(ctx, client, resourcev2.ActionRequest{Action: action, Reference: resourcev2.ResourceReference{Address: address}})
				require.NoError(t, err)
			}

			assert.False(t, offered(), "before")
			run(tc.open)
			assert.True(t, offered(), "while the state holds")
			run(tc.end)
			assert.False(t, offered(), "after")
		})
	}
}

// holds evaluates the conditions of an availability over a record as a host does, and fails for a condition on a part
// that the record says it left out. The representation is not compared: a host evaluates the one the availability names.
func holds(t *testing.T, availability *sdkaction.Availability, record resourcev2.Record) bool {
	t.Helper()
	for _, condition := range availability.When {
		require.Equal(t, sdkaction.ConditionEquals, condition.Op)
		require.False(t, slices.ContainsFunc(record.Coverage.Paths, func(path string) bool { return path == "/"+condition.Field[0] }))
		value := record.Body
		for _, key := range condition.Field {
			value = value.Map[key]
		}
		if value.Kind != condition.Value.Kind || value.Bool != condition.Value.Bool {
			return false
		}
	}
	return true
}
