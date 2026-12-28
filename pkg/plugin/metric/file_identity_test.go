package metric

import (
	"context"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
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

// Every client of the metrics lane (the cache of the native and Prometheus queries, and the metrics-server client) is built
// from the kubeconfig, so each is refused for a connection that is served by a leased credential.
func TestMetricClientsOfAConnectionThatIsServedByALeasedCredentialAreRefused(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	gate := &gateStub{err: refusal}
	installGate(t, gate)

	bundle, err := DefaultClientFactory(context.Background(), connection)
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Nil(t, bundle)

	client, err := getMetricsClient(&sdkmetric.QueryContext{Connection: connection})
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Nil(t, client)

	response, err := queryNodeMetrics(&sdkmetric.QueryContext{Connection: connection}, sdkmetric.QueryRequest{ResourceKey: "k8s:/nodes", ResourceID: "node"})
	require.NoError(t, err)
	assert.False(t, response.Success)
	assert.Contains(t, response.Error, "create metrics client failed (UNSUPPORTED)")

	assert.Equal(t, []string{connection.ID, connection.ID, connection.ID}, gate.asked)
}

func TestMetricClientsOfAConnectionTheGateAllowsAreBuiltAsBefore(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	installGate(t, &gateStub{})

	bundle, err := DefaultClientFactory(context.Background(), connection)
	require.NoError(t, err)
	assert.Equal(t, connidtest.Server("prod"), bundle.RestConfig.Host)

	client, err := getMetricsClient(&sdkmetric.QueryContext{Connection: connection})
	require.NoError(t, err)
	assert.NotNil(t, client)
}
