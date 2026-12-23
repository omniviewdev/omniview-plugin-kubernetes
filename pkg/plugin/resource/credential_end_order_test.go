package resource

import (
	"context"
	"io"
	"net"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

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

// A forward that ends by itself is not over until it has stopped listening: a bind that comes while it is stopping waits
// for it.
func TestABindWaitsForAForwardThatIsStoppingByItself(t *testing.T) {
	s := newIdentityServer(t)
	session := newSession(t, s)
	session.startUnbound(t)
	held := heldStop{Logger: logging.NewNop(), release: make(chan struct{})}
	t.Cleanup(func() { close(held.release) })
	ctx, end := context.WithCancel(context.Background())
	port, address := localAddress(t)
	result, err := (&pluginnetworker.PodResourceForwarder{}).ForwardResource(ctx,
		&types.PluginContext{Context: ctx, Connection: session.connection, Logger: held},
		sdknetworker.ResourcePortForwardHandlerOpts{
			Resource: sdknetworker.PortForwardResourceConnection{
				PluginID: "kubernetes", ResourceKey: "k8s:/pods", ResourceID: "app", ConnectionID: session.connection.ID,
				ResourceData: nativeValue(t, map[string]any{"metadata": map[string]any{"name": "app", "namespace": "ns"}}),
			},
			Options: sdknetworker.PortForwardSessionOptions{LocalPort: port, RemotePort: 8080},
		})
	require.NoError(t, err)
	await(t, result.Ready, "the forward did not become ready")
	<-s.tunnels

	end() // the forward is told to stop, and what stops it is held

	s.bound.Store(true)
	session.startBound(t, leasedSecret)

	requireClosed(t, address, "the forward still accepts local connections after the start went on")
}

// A start is not held up by a forward whose tunnel the server never answers.
func TestAnUnansweredUpgradeDoesNotHoldUpTheStartThatEndsIt(t *testing.T) {
	s := newIdentityServer(t)
	s.holdUpgrades = make(chan struct{})
	session := newSession(t, s)
	session.startUnbound(t)
	t.Cleanup(func() { close(s.holdUpgrades) })
	ctx, end := context.WithCancel(context.Background())
	t.Cleanup(end)
	port, address := localAddress(t)
	result, err := (&pluginnetworker.PodResourceForwarder{}).ForwardResource(ctx,
		&types.PluginContext{Context: ctx, Connection: session.connection},
		sdknetworker.ResourcePortForwardHandlerOpts{
			Resource: sdknetworker.PortForwardResourceConnection{
				PluginID: "kubernetes", ResourceKey: "k8s:/pods", ResourceID: "app", ConnectionID: session.connection.ID,
				ResourceData: nativeValue(t, map[string]any{"metadata": map[string]any{"name": "app", "namespace": "ns"}}),
			},
			Options: sdknetworker.PortForwardSessionOptions{LocalPort: port, RemotePort: 8080},
		})
	require.NoError(t, err)
	await(t, s.upgradeHeld, "the upgrade was not asked")

	s.bound.Store(true)
	started := make(chan struct{})
	go func() {
		defer close(started)
		session.startBound(t, leasedSecret)
	}()
	await(t, started, "the start waits for an upgrade that is not answered")

	requireClosed(t, address, "the forward accepts local connections")
	_ = result
}

// What is typed after the start that ended a terminal went on reaches nothing, however late the terminal would have
// ended by itself.
func TestNothingTypedAfterTheStartThatEndsATerminalIsSent(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	typed, _ := openTerminal(t, c.connection)
	await(t, s.execOpened, "the terminal did not open")

	s.bound.Store(true)
	c.startBound(t, leasedSecret)
	_, _ = typed.WriteString("typed after\n")

	// The server's side of the terminal is over, and had nothing of what was typed.
	await(t, s.execEnded, "the terminal is still open")
	select {
	case input := <-s.inputs:
		t.Fatalf("input reached the Pod after the start went on: %q", input)
	default:
	}
}

// A terminal opens where the way to the cluster passes one of the two upgrades only, and ends with the identity either
// way.
func TestATerminalOpensOverTheUpgradeThatPassesAndEndsWithItsIdentity(t *testing.T) {
	for name, refuse := range map[string]func(*identityServer){
		"SPDY is not passed":      func(s *identityServer) { s.refuseSPDY.Store(true) },
		"WebSocket is not passed": func(s *identityServer) { s.refuseWebSocket.Store(true) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newIdentityServer(t)
			refuse(s)
			c := newSession(t, s)
			c.startUnbound(t)
			typed, _ := openTerminal(t, c.connection)
			await(t, s.execOpened, "the terminal did not open")
			_, err := typed.WriteString("typed before\n")
			require.NoError(t, err)
			assert.Equal(t, "unbound:typed before\n", awaitString(t, s.inputs, "the Pod did not get what was typed"))

			s.bound.Store(true)
			c.startBound(t, leasedSecret)
			_, _ = typed.WriteString("typed after\n")

			await(t, s.execEnded, "the terminal is still open")
			select {
			case input := <-s.inputs:
				t.Fatalf("input reached the Pod after the start went on: %q", input)
			default:
			}
		})
	}
}

// A request of the file's clients that waits on a slow dial when the connection is bound does not go out afterwards.
func TestARequestThatWaitsOnADialIsNotSentAsTheFileAfterTheBind(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	config := rest.CopyConfig(bundle.RestConfig)
	dialing, let := make(chan struct{}, 8), make(chan struct{})
	config.Dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialing <- struct{}{}
		<-let // the dial heeds nothing
		return (&net.Dialer{}).DialContext(context.WithoutCancel(ctx), network, address)
	}
	client, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	answered := make(chan error, 1)
	go func() {
		_, err := client.CoreV1().Pods("ns").List(t.Context(), metav1.ListOptions{})
		answered <- err
	}()
	await(t, dialing, "the request did not dial")

	s.bound.Store(true)
	c.startBound(t, leasedSecret)
	close(let)

	require.Error(t, awaitErr(t, answered, "the request did not end"))
	assert.Empty(t, s.afterTheBind(), "it was sent after the bind")
}

// A log that is being followed as the file's identity is closed by the start that binds a credential.
func TestAFollowedLogIsClosedWithItsIdentity(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	body, err := bundle.Clientset.CoreV1().Pods("ns").GetLogs("p", &corev1.PodLogOptions{Follow: true}).Stream(t.Context())
	require.NoError(t, err)
	line := make([]byte, 9)
	_, err = io.ReadFull(body, line)
	require.NoError(t, err)

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	_, err = body.Read(line)
	require.Error(t, err)
	await(t, s.logsEnded, "the server still sends the log")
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
