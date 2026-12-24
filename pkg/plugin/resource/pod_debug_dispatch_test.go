package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/debugwait"

	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The provider routes an action by its ID: every action the Pod's resourcer declares reaches the resourcer, and not the editor's protocols.
func TestEveryActionOfThePodResourcerReachesIt(t *testing.T) {
	helper := resourcers.NewPodResourcer(zap.NewNop().Sugar())
	declared, err := helper.GetActions(t.Context(), nil)
	require.NoError(t, err)
	p := &kubernetesProvider{logger: zap.NewNop().Sugar(), helpers: map[string]any{"k8s:/pods": helper}}
	binding := nativeType{GVR: boundaryGVR, API: metav1.APIResource{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: []string{"get"}}, Descriptor: resourcev2.ResourceType{Type: "k8s:/pods", Representations: []resourcev2.Representation{boundaryRepresentation()}}, Actions: declared}
	registration := p.nativeRegistration(boundaryGet().Route, binding)
	require.NotNil(t, registration.Action)
	for _, descriptor := range declared {
		uid := "uid-1"
		client, _ := typed()
		_, err = registration.Action(context.Background(), client, resourcev2.ActionRequest{
			Route: resourcev2.AccessRoute{Connection: "route"},
			Reference: resourcev2.ResourceReference{
				Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: "k8s:/pods", ID: "app", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "shop"}}},
				Incarnation: &uid,
			},
			Action: descriptor.ID,
			Input:  editorTestValue(t, map[string]any{}),
		})
		assert.NotEqual(t, "UNSUPPORTED", resourcev2.ErrorCode(err), descriptor.ID)
	}
}

// The page tells the terminal that waits for a container that none is coming: a person's no, or a refusal of the host's,
// reaches no action of the plugin's.
func TestDebugCancelEndsTheWaitOfItsTerminal(t *testing.T) {
	binding := forwardBinding("k8s:/pods")
	var declared bool
	for _, descriptor := range editorActionDescriptors(binding) {
		if descriptor.ID == "kubernetes.debug-cancel.v1" {
			declared = descriptor.Hidden && descriptor.Effect == sdkaction.EffectRead
		}
	}
	require.True(t, declared)
	refused, release := debugwait.Expect(debugwait.Key{Connection: "route", Namespace: "shop", Pod: "app", Container: "debugger-1a2b"})
	defer release()
	uid := "uid-1"
	client, _ := typed()
	_, err := editorAction(context.Background(), client, binding, resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{
			Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: "k8s:/pods", ID: "app", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "shop"}}},
			Incarnation: &uid,
		},
		Action: "kubernetes.debug-cancel.v1",
		Input:  editorTestValue(t, map[string]any{"name": "debugger-1a2b"}),
	})
	require.NoError(t, err)
	select {
	case words := <-refused:
		assert.Equal(t, "No debug container was added.", words)
	default:
		t.Fatal("the waiting terminal was not told")
	}
}
