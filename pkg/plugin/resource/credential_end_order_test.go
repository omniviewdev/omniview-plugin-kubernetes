package resource

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdknetworker "github.com/omniviewdev/plugin-sdk/pkg/v1/networker"

	"github.com/omniview/kubernetes/pkg/plugin/metric"
	pluginnetworker "github.com/omniview/kubernetes/pkg/plugin/networker"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
)

// heldStop is a logger whose caller waits, where it says that it is stopping a tunnel, until it is let go: what closes
// a forward in its own time is held there.
type heldStop struct {
	logging.Logger
	release chan struct{}
}

func (h heldStop) Named(string) logging.Logger { return h }

func (h heldStop) Info(_ context.Context, message string, _ ...logging.Field) {
	if strings.HasSuffix(message, "stopping tunnel") {
		<-h.release
	}
}

// The start that finds a credential bound to a connection goes on only once the forwards that were opened as the
// kubeconfig's identity have stopped listening, however late whatever else stops them runs: a connection made to one
// after the start is refused.
func TestAForwardStopsListeningBeforeTheStartThatEndsItGoesOn(t *testing.T) {
	for name, c := range map[string]struct {
		forwarder sdknetworker.ResourceForwarder
		resource  sdknetworker.PortForwardResourceConnection
		data      map[string]any
	}{
		"a Pod": {
			forwarder: &pluginnetworker.PodResourceForwarder{},
			resource:  sdknetworker.PortForwardResourceConnection{PluginID: "kubernetes", ResourceKey: "k8s:/pods", ResourceID: "app"},
			data:      map[string]any{"metadata": map[string]any{"name": "app", "namespace": "ns"}},
		},
		"a workload": {
			forwarder: &pluginnetworker.WorkloadResourceForwarder{},
			resource:  sdknetworker.PortForwardResourceConnection{PluginID: "kubernetes", ResourceKey: "k8s:apps/deployments", ResourceID: "web"},
			data: map[string]any{
				"metadata": map[string]any{"name": "web", "namespace": "ns"},
				"spec":     map[string]any{"selector": map[string]any{"matchLabels": map[string]any{"app": "web"}}},
			},
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newIdentityServer(t)
			session := newSession(t, s)
			session.startUnbound(t)
			held := heldStop{Logger: logging.NewNop(), release: make(chan struct{})}
			t.Cleanup(func() { close(held.release) })
			resource := c.resource
			resource.ConnectionID, resource.ResourceData = session.connection.ID, nativeValue(t, c.data)
			ctx, end := context.WithCancel(context.Background())
			t.Cleanup(end)
			port, address := localAddress(t)
			result, err := c.forwarder.ForwardResource(ctx,
				&types.PluginContext{Context: ctx, Connection: session.connection, Logger: held},
				sdknetworker.ResourcePortForwardHandlerOpts{
					Resource: resource, Options: sdknetworker.PortForwardSessionOptions{LocalPort: port, RemotePort: 8080},
				})
			require.NoError(t, err)
			await(t, result.Ready, "the forward did not become ready")
			<-s.tunnels

			s.bound.Store(true)
			session.startBound(t, leasedSecret)

			requireClosed(t, address, "the forward still accepts local connections after the start went on")
		})
	}
}

// So of the tunnel to a Prometheus.
func TestAPrometheusTunnelStopsListeningBeforeTheStartThatEndsItGoesOn(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	manager := metric.NewPortForwardManager(metric.PortForwardOpts{})
	t.Cleanup(manager.CloseAll)
	bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	url, err := manager.GetOrCreate(t.Context(), c.connection.ID, bundle.RestConfig, bundle.Clientset, "monitoring", "prometheus", 9090)
	require.NoError(t, err)
	<-s.tunnels

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	assert.NotEmpty(t, url)
	requireClosed(t, strings.TrimPrefix(url, "http://"), "the tunnel still accepts local connections after the start went on")
}
