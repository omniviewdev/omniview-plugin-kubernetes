package utils

import (
	"context"
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// gateStub is a gate that answers every connection with err, and records which connections it was asked about.
type gateStub struct {
	err   error
	asked []string
}

func (g *gateStub) AdmitFileIdentity(connectionID string) (uint64, error) {
	g.asked = append(g.asked, connectionID)
	return 0, g.err
}

// installGate installs the gate for one test, as main installs it for the process, and removes it at the end.
func installGate(t *testing.T, gate FileIdentityGate) {
	t.Helper()
	SetFileIdentityGate(gate)
	t.Cleanup(func() { SetFileIdentityGate(nil) })
}

func TestWithNoGateEveryOperationMayBuildFromTheKubeconfig(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")

	require.NoError(t, RequireFileIdentity(connection))
	bundle, err := KubeClientsFromContext(&types.PluginContext{Context: context.Background(), Connection: connection})

	require.NoError(t, err)
	assert.Equal(t, connidtest.Server("prod"), bundle.RestConfig.Host)
}

func TestAGateThatRefusesStopsTheBuildBeforeAnyClientIsBuilt(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	refusal := errors.New("this connection is served by a credential that is not the kubeconfig's")
	gate := &gateStub{err: refusal}
	installGate(t, gate)

	bundle, err := KubeClientsFromContext(&types.PluginContext{Context: context.Background(), Connection: connection})

	require.ErrorIs(t, err, refusal)
	assert.Nil(t, bundle)
	assert.Equal(t, []string{connection.ID}, gate.asked, "the gate is asked about the ID of the connection, once")
	assert.ErrorIs(t, RequireFileIdentity(connection), refusal)
}

func TestAGateThatAllowsLetsTheBuildThrough(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	gate := &gateStub{}
	installGate(t, gate)

	bundle, err := KubeClientsFromContext(&types.PluginContext{Context: context.Background(), Connection: connection})

	require.NoError(t, err)
	assert.Equal(t, connidtest.Server("prod"), bundle.RestConfig.Host)
	assert.Equal(t, []string{connection.ID}, gate.asked)
}

func TestTheGateIsNotAskedAboutAConnectionThatCannotBuildAnyway(t *testing.T) {
	gate := &gateStub{err: errors.New("refused")}
	installGate(t, gate)

	_, err := KubeClientsFromContext(&types.PluginContext{Connection: nil})
	require.EqualError(t, err, "kubeconfig is required")
	_, err = KubeClientsFromContext(&types.PluginContext{Connection: &types.Connection{ID: "no-data"}})
	require.EqualError(t, err, "kubeconfig is required")
	assert.NoError(t, RequireFileIdentity(nil), "an operation with no connection has no identity to refuse")

	assert.Empty(t, gate.asked)
}

func TestRemovingTheGateRestoresTheDefault(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	installGate(t, &gateStub{err: errors.New("refused")})
	require.Error(t, RequireFileIdentity(connection))

	SetFileIdentityGate(nil)

	assert.NoError(t, RequireFileIdentity(connection))
}
