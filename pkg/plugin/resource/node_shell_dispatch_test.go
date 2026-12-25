package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func nodeShellRequest(t *testing.T, action string, input map[string]any) resourcev2.ActionRequest {
	uid := "uid-1"
	return resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{
			Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: "k8s:/nodes", ID: "worker-1", Scope: []resourcev2.ScopeEntry{}},
			Incarnation: &uid,
		},
		Action: action,
		Input:  editorTestValue(t, input),
	}
}

// The yes reaches the Node's resourcer through the provider's routing, and the page's No reaches the waiting terminal.
func TestTheNodeShellActionsReachTheWaitingTerminal(t *testing.T) {
	helper := resourcers.NewNodeResourcer(zap.NewNop().Sugar())
	declared, err := helper.GetActions(t.Context(), nil)
	require.NoError(t, err)
	p := &kubernetesProvider{logger: zap.NewNop().Sugar(), helpers: map[string]any{"k8s:/nodes": helper}}
	binding := nativeType{GVR: boundaryGVR, API: metav1.APIResource{Name: "nodes", Kind: "Node", Verbs: []string{"get"}}, Descriptor: resourcev2.ResourceType{Type: "k8s:/nodes", Representations: []resourcev2.Representation{boundaryRepresentation()}}, Actions: declared}
	registration := p.nativeRegistration(boundaryGet().Route, binding)
	require.NotNil(t, registration.Action)
	client, _ := typed()

	answer, release, ok := nodewait.Expect(nodewait.Key{Connection: "route", Node: "worker-1", UID: "uid-1", Terminal: "a1"})
	require.True(t, ok)
	defer release()
	_, err = registration.Action(context.Background(), client, nodeShellRequest(t, "node-shell-start", map[string]any{"terminal": "a1", "image": "busybox", "namespace": "kube-system"}))
	require.NoError(t, err)
	assert.Equal(t, nodewait.Start{Image: "busybox", Namespace: "kube-system"}, <-answer)

	var cancel sdkaction.Descriptor
	for _, descriptor := range editorActionDescriptors(binding) {
		if descriptor.ID == "kubernetes.node-shell-cancel.v1" {
			cancel = descriptor
		}
	}
	assert.True(t, cancel.Hidden)
	assert.Equal(t, sdkaction.EffectRead, cancel.Effect)
	refused, releaseSecond, ok := nodewait.Expect(nodewait.Key{Connection: "route", Node: "worker-1", UID: "uid-1", Terminal: "b2"})
	require.True(t, ok)
	defer releaseSecond()
	_, err = editorAction(context.Background(), client, binding, nodeShellRequest(t, "kubernetes.node-shell-cancel.v1", map[string]any{"terminal": "b2"}))
	require.NoError(t, err)
	select {
	case _, approved := <-refused:
		assert.False(t, approved)
	default:
		t.Fatal("the waiting terminal was not told")
	}
}
