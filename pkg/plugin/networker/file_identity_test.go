package networker

import (
	"context"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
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

// Both forwarders build their clients from the kubeconfig first and judge the target second (see the identity test of this
// package), so a refusal of the clients and a rejection of the target differ in the classification that they fail with: a target
// of another provider is INVALID_REQUEST, and a connection that is served by a leased credential is UNSUPPORTED.
func TestForwardersRefuseAConnectionThatIsServedByALeasedCredentialAndOtherwiseBuildTheirClients(t *testing.T) {
	path := connidtest.Kubeconfig(t, "prod")
	for name, forwarder := range map[string]networker.ResourceForwarder{
		"pod":      &PodResourceForwarder{},
		"workload": &WorkloadResourceForwarder{},
	} {
		t.Run(name, func(t *testing.T) {
			connection := connidtest.Connection(t, path, "prod")
			pctx := &types.PluginContext{Context: context.Background(), Connection: connection}
			opts := networker.ResourcePortForwardHandlerOpts{Resource: networker.PortForwardResourceConnection{
				PluginID: "another-provider", ResourceKey: "k8s:/pods", ResourceID: "pod", ConnectionID: connection.ID,
			}}
			gate := &gateStub{err: resourcev2.NewError("UNSUPPORTED", "refused by the gate")}
			pluginutils.SetFileIdentityGate(gate)
			t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })

			result, err := forwarder.ForwardResource(context.Background(), pctx, opts)
			require.Error(t, err)
			assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), "no clients were built")
			assert.Nil(t, result)
			assert.Equal(t, []string{connection.ID}, gate.asked)

			gate.err = nil
			_, err = forwarder.ForwardResource(context.Background(), pctx, opts)
			require.Error(t, err)
			assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "the clients were built and the target was judged")
		})
	}
}
