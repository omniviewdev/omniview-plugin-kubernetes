package resourcers

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestNodeCordonExample(t *testing.T) {
	ctx := t.Context()
	const (
		nodeType       = "k8s:/nodes"
		representation = "kubernetes.object.v1/v1"
		name           = "worker-1"
	)

	// Use the real resourcer and SDK controller with an in-memory Kubernetes API.
	kube := fake.NewSimpleClientset(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name, UID: "original-node"}})
	enforceNodePatchUID(kube)
	node := NewNodeResourcer(zap.NewNop().Sugar())
	declarations, err := node.GetActions(ctx, nil)
	require.NoError(t, err)
	profile := types.Connection{ID: "example", Name: "Cordon example"}
	route := resource.AccessRoute{Connection: profile.ID}
	controller, err := resource.NewController(resource.Config[clients.ClientSet]{
		Catalog: func(context.Context, resource.CatalogRequest) (resource.Catalog, error) {
			return resource.Catalog{
				Provider: "kubernetes",
				Revision: "example-catalog",
				Coverage: resource.Coverage{Kind: "complete"},
				Types: []resource.ResourceType{{
					Type:                  nodeType,
					DisplayName:           "Node",
					Representations:       []resource.Representation{{ID: representation, Revision: representation}},
					DefaultRepresentation: representation,
					Capabilities:          []resource.Capability{{Operation: resource.OperationAction, Scope: resource.QueryScope{}}},
				}},
			}, nil
		},
		Registrations: []resource.Registration[clients.ClientSet]{{
			Type: nodeType, Actions: declarations, Action: node.ExecuteAction, PreviewAction: node.PreviewAction, StreamAction: node.StreamAction,
		}},
		Lifecycle: &resource.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]types.Connection, error) { return []types.Connection{profile}, nil },
			CreateClient: func(context.Context, types.Connection) (*clients.ClientSet, error) {
				return &clients.ClientSet{KubeClient: kube}, nil
			},
			DestroyClient: func(context.Context, *clients.ClientSet) error { return nil },
		},
	})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(ctx)
	require.NoError(t, err)
	_, err = controller.StartConnection(ctx, route.Connection)
	require.NoError(t, err)

	// Discover and retain the exact action and catalog revision for this route.
	catalog, err := controller.Catalog(ctx, resource.CatalogRequest{Route: route})
	require.NoError(t, err)
	ctx = resource.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	advertised, err := controller.GetActions(ctx, route, nodeType)
	require.NoError(t, err)
	index := slices.IndexFunc(advertised, func(action sdkaction.Descriptor) bool { return action.ID == "cordon" })
	require.NotEqual(t, -1, index, "cordon must be discoverable")
	cordon := &advertised[index]

	nodes := kube.CoreV1().Nodes()
	observed, err := nodes.Get(ctx, name, metav1.GetOptions{})
	require.NoError(t, err)
	require.False(t, observed.Spec.Unschedulable)
	request := resource.ActionRequest{
		Route: route,
		Reference: resource.ResourceReference{
			Address:     resource.ResourceAddress{Provider: catalog.Provider, Authority: "example-authority", Type: nodeType, ID: observed.Name},
			Incarnation: new(string(observed.UID)),
		},
		Action:             cordon.ID,
		Input:              resource.Value{Kind: "map"}, // An empty object, not null.
		ExpectedDescriptor: cordon,
	}
	result, err := controller.Action(ctx, request)
	require.NoError(t, err)
	require.True(t, result.Map["success"].Bool)
	cordoned, err := nodes.Get(ctx, name, metav1.GetOptions{})
	require.NoError(t, err)
	require.True(t, cordoned.Spec.Unschedulable)
	t.Logf("%s (spec.unschedulable=%t)", result.Map["message"].String, cordoned.Spec.Unschedulable)

	// Recreate the node under the same name, then reuse the stale observation.
	require.NoError(t, nodes.Delete(ctx, name, metav1.DeleteOptions{}))
	replacement, err := nodes.Create(ctx, &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name, UID: "replacement-node"}}, metav1.CreateOptions{})
	require.NoError(t, err)
	_, err = controller.Action(ctx, request)
	require.True(t, apierrors.IsInvalid(err), "Kubernetes must reject the stale UID: %v", err)
	current, err := nodes.Get(ctx, name, metav1.GetOptions{})
	require.NoError(t, err)
	require.Equal(t, replacement.UID, current.UID)
	require.False(t, current.Spec.Unschedulable)
	t.Logf("Stale UID rejected; replacement %s stays schedulable", current.Name)
}

// The fake tracker applies patches but does not enforce Kubernetes UID immutability.
// Reject only a supplied, mismatched UID; a patch that omits it remains unfenced.
func enforceNodePatchUID(kube *fake.Clientset) {
	kube.PrependReactor("patch", "nodes", func(action k8stesting.Action) (bool, runtime.Object, error) {
		patch := action.(k8stesting.PatchAction)
		var body struct {
			Metadata struct {
				UID k8stypes.UID `json:"uid"`
			} `json:"metadata"`
		}
		if err := json.Unmarshal(patch.GetPatch(), &body); err != nil {
			return true, nil, err
		}
		if body.Metadata.UID == "" {
			return false, nil, nil
		}
		current, err := kube.Tracker().Get(patch.GetResource(), patch.GetNamespace(), patch.GetName())
		if err != nil {
			return true, nil, err
		}
		if body.Metadata.UID != current.(*corev1.Node).UID {
			return true, nil, apierrors.NewInvalid(corev1.SchemeGroupVersion.WithKind("Node").GroupKind(), patch.GetName(),
				field.ErrorList{field.Invalid(field.NewPath("metadata", "uid"), body.Metadata.UID, "field is immutable")})
		}
		return false, nil, nil
	})
}
