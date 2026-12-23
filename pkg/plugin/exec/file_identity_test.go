package exec

import (
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
)

// gateStub answers every connection with err and records the connections it was asked about.
type gateStub struct {
	err   error
	asked []string
}

func (g *gateStub) AdmitFileIdentity(connectionID string) (uint64, error) {
	g.asked = append(g.asked, connectionID)
	return 0, g.err
}

func installGate(t *testing.T, gate pluginutils.FileIdentityGate) {
	t.Helper()
	pluginutils.SetFileIdentityGate(gate)
	t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })
}

var refusal = resourcev2.NewError("UNSUPPORTED", "refused by the gate")

// The plan of a native terminal hands kubectl the kubeconfig file, so a connection that is served by a leased credential
// is refused before the file is read and before any client is asked for.
func TestNativeExecOfAConnectionThatIsServedByALeasedCredentialIsRefusedBeforeAnythingIsBuilt(t *testing.T) {
	f := newNativeFixture(t)
	gate := &gateStub{err: refusal}
	installGate(t, gate)

	plan, err := podNativeCommandWithProvider(f.provider, f.ctx, f.opts)

	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Nil(t, plan)
	assert.Zero(t, f.calls, "no client was asked for")
	assert.Empty(t, f.client.Actions(), "and the cluster was not asked anything")
	assert.Equal(t, []string{f.ctx.Connection.ID}, gate.asked)
}

func TestNativeExecOfAConnectionTheGateAllowsIsPlannedAsBefore(t *testing.T) {
	f := newNativeFixture(t)
	gate := &gateStub{}
	installGate(t, gate)

	plan, err := podNativeCommandWithProvider(f.provider, f.ctx, f.opts)

	require.NoError(t, err)
	assert.Equal(t, "kubectl", plan.Executable)
	assert.Equal(t, 1, f.calls)
	assert.Equal(t, []string{f.ctx.Connection.ID}, gate.asked)
}

// The terminal of a pod builds its clients from the kubeconfig, through the shared constructor, so it is refused too, with the
// classification that every provider failure of the handler keeps. An unbound connection gets its clients, and fails on the target.
func TestPodTerminalOfAConnectionThatIsServedByALeasedCredentialIsRefusedAndOtherwiseGetsItsClients(t *testing.T) {
	path := connidtest.Kubeconfig(t, "prod")
	connection := connidtest.Connection(t, path, "prod")
	pluginContext := &types.PluginContext{Context: t.Context(), Connection: connection}

	gate := &gateStub{err: refusal}
	installGate(t, gate)
	err := PodHandler(pluginContext, sdkexec.SessionOptions{}, nil, nil, nil)
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Contains(t, err.Error(), "load kubernetes client failed (UNSUPPORTED)", "the sentence of the refusal is not shown: the handler keeps only the classification")
	assert.Equal(t, []string{connection.ID}, gate.asked)

	gate.err = nil
	err = PodHandler(pluginContext, sdkexec.SessionOptions{}, nil, nil, nil)
	require.Error(t, err, "there is no pod to run in")
	assert.NotContains(t, err.Error(), "load kubernetes client", "the clients were built, and the target was judged")
}
