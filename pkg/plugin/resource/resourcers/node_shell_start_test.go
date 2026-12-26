package resourcers

import (
	"context"
	"errors"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
)

// The host asks the person before this action runs, and its run is the only yes a Node shell's terminal takes.
func TestTheNodeShellStartIsAsked(t *testing.T) {
	declared, err := newTestNodeResourcer().GetActions(t.Context(), nil)
	require.NoError(t, err)
	var start sdkaction.Descriptor
	for _, descriptor := range declared {
		if descriptor.ID == "node-shell-start" {
			start = descriptor
		}
	}
	require.NotNil(t, start.Confirmation)
	assert.True(t, start.Hidden)
	require.NotNil(t, start.Presentation)
	assert.Equal(t, new(false), start.Presentation.Agent)
	assert.Equal(t, sdkaction.EffectWrite, start.Effect)
	assert.Contains(t, start.Confirmation.Title, "{name}")
	assert.Contains(t, start.Confirmation.Message, "root")
	require.NotNil(t, start.ParamsSchema)
	assert.ElementsMatch(t, []string{"terminal", "image", "namespace"}, start.ParamsSchema.Required)
}

func nodeShellStart(t *testing.T, params map[string]any) resource.ActionRequest {
	t.Helper()
	input, err := resource.ValueFromNative(params)
	require.NoError(t, err)
	uid := "node-uid"
	return resource.ActionRequest{
		Route:     resource.AccessRoute{Connection: "kind"},
		Reference: resource.ResourceReference{Incarnation: &uid, Address: resource.ResourceAddress{Provider: "kubernetes", Authority: "host", Type: "k8s:/nodes", ID: "worker-1", Scope: []resource.ScopeEntry{}}},
		Action:    "node-shell-start",
		Input:     input,
	}
}

func TestTheNodeShellStartReachesItsTerminalOnce(t *testing.T) {
	params := map[string]any{"terminal": "a1", "image": "busybox:1.37.0", "namespace": "kube-system"}
	key := nodewait.Key{Connection: "kind", Node: "worker-1", UID: "node-uid", Terminal: "a1"}
	wait, ok := nodewait.Expect(key)
	require.True(t, ok)
	defer wait.Release()

	for name, change := range map[string]func(*resource.ActionRequest){
		"another connection": func(r *resource.ActionRequest) { r.Route.Connection = "prod" },
		"another node":       func(r *resource.ActionRequest) { r.Reference.Address.ID = "worker-2" },
		"a replaced node":    func(r *resource.ActionRequest) { r.Reference.Incarnation = new("another") },
		"no identity":        func(r *resource.ActionRequest) { r.Reference.Incarnation = nil },
		"no image": func(r *resource.ActionRequest) {
			r.Input = nodeShellStart(t, map[string]any{"terminal": "a1", "namespace": "kube-system"}).Input
		},
	} {
		request := nodeShellStart(t, params)
		change(&request)
		_, err := newTestNodeResourcer().ExecuteAction(t.Context(), nil, request)
		assert.Error(t, err, name)
	}
	assert.Empty(t, wait.Answer(), "none of those is this terminal's yes")

	told := terminalTakes(wait, true)
	_, err := newTestNodeResourcer().ExecuteAction(t.Context(), nil, nodeShellStart(t, params))
	require.NoError(t, err)
	answered := <-told
	assert.True(t, answered.Approved)
	assert.Equal(t, nodewait.Start{Image: "busybox:1.37.0", Namespace: "kube-system"}, answered.Start)

	_, err = newTestNodeResourcer().ExecuteAction(t.Context(), nil, nodeShellStart(t, params))
	assert.Equal(t, "CONFLICT", resource.ErrorCode(err), "no terminal waits for a second yes")

	closed, ok := nodewait.Expect(key)
	require.True(t, ok)
	defer closed.Release()
	terminalTakes(closed, false)
	_, err = newTestNodeResourcer().ExecuteAction(t.Context(), nil, nodeShellStart(t, params))
	assert.Equal(t, "CONFLICT", resource.ErrorCode(err), "a yes that the terminal could not use started nothing")

	said, ok := nodewait.Expect(key)
	require.True(t, ok)
	defer said.Release()
	go func() {
		<-said.Answer()
		said.Refused()
	}()
	_, err = newTestNodeResourcer().ExecuteAction(t.Context(), nil, nodeShellStart(t, params))
	assert.Equal(t, "CONFLICT", resource.ErrorCode(err))
	assert.ErrorContains(t, err, "The terminal says why.", "the page reads this and adds nothing (ui/src/kinds/nodes/shell.tsx)")
}

// A yes that ran out, or whose Pod nobody knows of, is answered while the action still runs: at its deadline the host stops listening.
func TestTheNodeShellStartAnswersBeforeItsDeadline(t *testing.T) {
	params := map[string]any{"terminal": "slow", "image": "busybox:1.37.0", "namespace": "kube-system"}
	wait, ok := nodewait.Expect(nodewait.Key{Connection: "kind", Node: "worker-1", UID: "node-uid", Terminal: "slow"})
	require.True(t, ok)
	defer wait.Release()
	ctx, cancel := context.WithTimeout(t.Context(), nodeShellAnswer+10*time.Millisecond)
	defer cancel()

	_, err := newTestNodeResourcer().ExecuteAction(ctx, nil, nodeShellStart(t, params))
	require.Error(t, err)
	require.NoError(t, ctx.Err())
	var unknown interface{ ActionOutcomeUnknown() bool }
	assert.False(t, errors.As(err, &unknown))
	assert.Error(t, (<-wait.Answer()).Asked.Err(), "the terminal makes no Pod for it any more")

	wait.Release()
	lost, ok := nodewait.Expect(nodewait.Key{Connection: "kind", Node: "worker-1", UID: "node-uid", Terminal: "slow"})
	require.True(t, ok)
	defer lost.Release()
	go func() {
		<-lost.Answer()
		lost.Unsure()
	}()
	_, err = newTestNodeResourcer().ExecuteAction(t.Context(), nil, nodeShellStart(t, params))
	require.ErrorAs(t, err, &unknown)
	assert.True(t, unknown.ActionOutcomeUnknown())
}

// terminalTakes stands in for the terminal that waits: it takes the answer and says whether a Pod came of it.
func terminalTakes(wait *nodewait.Wait, started bool) <-chan nodewait.Answer {
	told := make(chan nodewait.Answer, 1)
	go func() {
		told <- <-wait.Answer()
		wait.Report(started)
	}()
	return told
}
