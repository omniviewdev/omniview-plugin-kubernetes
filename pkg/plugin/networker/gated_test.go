package networker

import (
	"context"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	pluginutils "github.com/omniview/kubernetes/pkg/utils"
)

// The clients of a workload forward were built from the kubeconfig file when it was set up, and its reconnect loop opens a new
// tunnel with them every time the connection to the pod is lost, for as long as the forward lives. Each of those tunnels is a use of
// the file's identity that the connection may no longer be admitted to.
func TestEachTunnelOfAReconnectLoopAsksWhetherTheConnectionMayStillRunAsTheKubeconfigsIdentity(t *testing.T) {
	gate := &gateStub{}
	pluginutils.SetFileIdentityGate(gate)
	t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })
	connection := &types.Connection{ID: "connection"}
	var opened []string
	forward := gated(connection, func(_ context.Context, pod string, _ chan struct{}) error {
		opened = append(opened, pod)
		return nil
	})

	require.NoError(t, forward(t.Context(), "pod-1", nil)) // The first tunnel.
	gate.err = resourcev2.NewError("UNSUPPORTED", "refused")
	err := forward(t.Context(), "pod-2", nil) // The connection was bound while the forward ran, and the loop reconnects.

	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Equal(t, []string{"pod-1"}, opened, "no tunnel was opened for the connection that is no longer admitted")
	assert.Equal(t, []string{"connection", "connection"}, gate.asked)
}

func TestAForwardOfAConnectionThatHasNoGateOpensEveryTunnelAsBefore(t *testing.T) {
	pluginutils.SetFileIdentityGate(nil)
	var opened int
	forward := gated(&types.Connection{ID: "connection"}, func(context.Context, string, chan struct{}) error {
		opened++
		return nil
	})

	for range 3 {
		require.NoError(t, forward(t.Context(), "pod", nil))
	}

	assert.Equal(t, 3, opened)
}

// The reconnect loop finds the backing pod again before it opens a tunnel, and that is a pod list that authenticates as the kubeconfig's
// identity too: when the connection is no longer admitted it is not sent.
func TestEachSearchOfAReconnectLoopForItsPodAsksWhetherTheConnectionMayStillRunAsTheKubeconfigsIdentity(t *testing.T) {
	gate := &gateStub{}
	pluginutils.SetFileIdentityGate(gate)
	t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })
	connection := &types.Connection{ID: "connection"}
	var listed int
	resolve := gatedResolve(connection, func(context.Context) (string, error) {
		listed++
		return "pod-1", nil
	})

	pod, err := resolve(t.Context())
	require.NoError(t, err)
	assert.Equal(t, "pod-1", pod)
	gate.err = resourcev2.NewError("UNSUPPORTED", "refused")
	pod, err = resolve(t.Context()) // The connection was bound while the forward ran, and the loop looks for its pod again.

	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Empty(t, pod)
	assert.Equal(t, 1, listed, "the pod list was not sent for the connection that is no longer admitted")
}
