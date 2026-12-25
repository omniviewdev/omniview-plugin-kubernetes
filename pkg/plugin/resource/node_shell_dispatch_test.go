package resource

import (
	"context"
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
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

	expect := func(terminal string) *nodewait.Wait {
		wait, ok := nodewait.Expect(nodewait.Key{Connection: "route", Node: "worker-1", UID: "uid-1", Terminal: terminal})
		require.True(t, ok)
		t.Cleanup(wait.Release)
		return wait
	}
	first := expect("a1")
	took := make(chan nodewait.Start, 1)
	go func() {
		took <- (<-first.Answer()).Start
		first.Report(true)
	}()
	_, err = registration.Action(context.Background(), client, nodeShellRequest(t, "node-shell-start", map[string]any{"terminal": "a1", "image": "busybox", "namespace": "kube-system"}))
	require.NoError(t, err)
	assert.Equal(t, nodewait.Start{Image: "busybox", Namespace: "kube-system"}, <-took)

	ask := func(action string, input map[string]any) (resourcev2.Value, error) {
		var declared sdkaction.Descriptor
		for _, descriptor := range editorActionDescriptors(binding) {
			if descriptor.ID == action {
				declared = descriptor
			}
		}
		assert.True(t, declared.Hidden, action)
		assert.Equal(t, sdkaction.EffectRead, declared.Effect, action)
		return editorAction(context.Background(), client, binding, nodeShellRequest(t, action, input))
	}
	waits := func(terminal string) any {
		value, err := ask("kubernetes.node-shell-waiting.v1", map[string]any{"terminal": terminal})
		require.NoError(t, err)
		native, err := resourcev2.NativeFromValue(value)
		require.NoError(t, err)
		return native
	}

	for terminal, tc := range map[string]struct {
		reason map[string]any
		words  string
	}{
		"b2": {nil, "No Node shell was started."},
		"c3": {map[string]any{"reason": "unasked"}, "Not started: Omniview could not ask for a confirmation."},
	} {
		waiting := expect(terminal)
		assert.Equal(t, map[string]any{"waiting": true}, waits(terminal))
		input := map[string]any{"terminal": terminal}
		maps.Copy(input, tc.reason)
		_, err = ask("kubernetes.node-shell-cancel.v1", input)
		require.NoError(t, err)
		assert.Equal(t, map[string]any{"waiting": false}, waits(terminal))
		select {
		case answered := <-waiting.Answer():
			assert.Equal(t, nodewait.Answer{Words: tc.words}, answered)
		default:
			t.Fatal("the waiting terminal was not told")
		}
	}

	// The terminal's words are the plugin's own, and never the page's.
	_, err = ask("kubernetes.node-shell-cancel.v1", map[string]any{"terminal": "b2", "reason": "rm -rf /"})
	assert.Error(t, err)
}

// A kubeconfig context name is as long as its owner made it, and a question's title is bounded: none of it goes into one.
func TestAConnectionWithALongContextNameStillGetsItsCatalog(t *testing.T) {
	name := "gke_" + strings.Repeat("p", 196)
	ctx := resourcev2.WithSession(t.Context(), resourcev2.Session{Connection: &types.Connection{ID: actionBaselineConnection, Name: name}})
	snapshot, err := assembleActionBaselineCatalog(ctx, newActionBaselineProvider(t), actionBaselineDiscovery(), nil)
	require.NoError(t, err)
	actions, ok := snapshot.actions("k8s:/nodes")
	require.True(t, ok)
	index := slices.IndexFunc(actions, func(d sdkaction.Descriptor) bool { return d.ID == "node-shell-start" })
	require.GreaterOrEqual(t, index, 0)
	assert.Equal(t, "Open a privileged root shell on node {name}?", actions[index].Confirmation.Title)
}
