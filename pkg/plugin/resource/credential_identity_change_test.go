package resource

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	pluginexec "github.com/omniview/kubernetes/pkg/plugin/exec"
	"github.com/omniview/kubernetes/pkg/plugin/metric"
	pluginnetworker "github.com/omniview/kubernetes/pkg/plugin/networker"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	sdknetworker "github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

// await waits for an event that the code under test causes, and fails the test, instead of waiting for ever, when it does not come. The
// events of these tests are all things that the code does when it is right: an end that it makes, a connection that it closes.
func await(t *testing.T, event <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-event:
	case <-time.After(30 * time.Second):
		t.Fatal(what)
	}
}

func awaitErr(t *testing.T, result <-chan error, what string) error {
	t.Helper()
	select {
	case err := <-result:
		return err
	case <-time.After(30 * time.Second):
		t.Fatal(what)
		return nil
	}
}

func awaitString(t *testing.T, result <-chan string, what string) string {
	t.Helper()
	select {
	case s := <-result:
		return s
	case <-time.After(30 * time.Second):
		t.Fatal(what)
		return ""
	}
}

// identityServer is an API server for the sessions that run as the identity of a kubeconfig: a terminal, port forwards, a tunnel to a
// Prometheus, and the log follows of a generation. It says, for what it is asked, whether it was asked before or after the test
// told it that the connection was being bound.
type identityServer struct {
	*credentialAPI
	bound atomic.Bool

	mu       sync.Mutex
	requests []string

	execOpened, execEnded chan struct{}
	openOnce, endOnce     sync.Once
	inputs                chan string
	tunnels               chan httpstream.Connection
	logs, logsEnded       chan struct{}
	// holdUpgrades, where set, keeps a port forward's upgrade unanswered until it is closed; upgradeHeld says that one
	// is waiting.
	holdUpgrades, upgradeHeld chan struct{}
	// refuseSPDY has the server answer a SPDY exec the way a proxy that passes WebSocket only does, and refuseWebSocket
	// the other way round.
	refuseSPDY, refuseWebSocket atomic.Bool
	// held says that a request of the namespace "held" has arrived; it is not answered until its client is gone.
	held chan struct{}
}

func newIdentityServer(t *testing.T) *identityServer {
	t.Helper()
	s := &identityServer{
		credentialAPI: &credentialAPI{},
		execOpened:    make(chan struct{}), execEnded: make(chan struct{}),
		inputs: make(chan string, 32), tunnels: make(chan httpstream.Connection, 8),
		logs: make(chan struct{}, 8), logsEnded: make(chan struct{}, 8),
		upgradeHeld: make(chan struct{}, 8),
		held:        make(chan struct{}, 8),
	}
	phase := func() string {
		if s.bound.Load() {
			return "BOUND"
		}
		return "unbound"
	}
	record := func(r *http.Request) {
		s.mu.Lock()
		s.requests = append(s.requests, fmt.Sprintf("%s %s %s %s", phase(), r.Method, r.URL.Path, r.Header.Get("Authorization")))
		s.mu.Unlock()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/namespaces/ns/pods", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[{"metadata":{"name":"web-1","namespace":"ns","labels":{"app":"web"},"creationTimestamp":"2026-01-01T00:00:00Z"},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}}]}`)
	})
	mux.HandleFunc("/api/v1/namespaces/monitoring/endpoints/prometheus", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"Endpoints","apiVersion":"v1","metadata":{"name":"prometheus","namespace":"monitoring"},"subsets":[{"addresses":[{"ip":"10.0.0.1","targetRef":{"kind":"Pod","name":"prom-0","namespace":"monitoring"}}],"ports":[{"port":9090}]}]}`)
	})
	mux.HandleFunc("/api/v1/namespaces/ns/pods/p/log", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "line one\n")
		w.(http.Flusher).Flush()
		s.logs <- struct{}{}
		<-r.Context().Done()
		s.logsEnded <- struct{}{}
	})
	// read takes what is typed into the terminal, until its input ends.
	read := func(input io.Reader) {
		s.openOnce.Do(func() { close(s.execOpened) })
		buf := make([]byte, 256)
		for {
			n, readErr := input.Read(buf)
			if n > 0 {
				s.inputs <- phase() + ":" + string(buf[:n])
			}
			if readErr != nil {
				return
			}
		}
	}
	mux.HandleFunc("/api/v1/namespaces/ns/pods/app/exec", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		spdyAsked := strings.HasPrefix(r.Header.Get("Upgrade"), "SPDY/")
		if spdyAsked && s.refuseSPDY.Load() || !spdyAsked && s.refuseWebSocket.Load() {
			http.Error(w, "the upgrade is not passed", http.StatusBadRequest)
			return
		}
		if spdyAsked {
			serveSPDYExec(t, w, r, read)
			s.endOnce.Do(func() { close(s.execEnded) })
			return
		}
		conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
			wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
		}}})
		_, streams, err := conn.Open(w, r)
		if err != nil {
			t.Errorf("open the exec streams: %v", err)
			return
		}
		defer func() {
			_ = conn.Close()
			s.endOnce.Do(func() { close(s.execEnded) })
		}()
		read(streams[0])
	})
	portForward := func(w http.ResponseWriter, r *http.Request) {
		record(r)
		if s.holdUpgrades != nil {
			s.upgradeHeld <- struct{}{}
			<-s.holdUpgrades // The client's going says nothing: only the test lets this answer.
			return
		}
		if _, err := httpstream.Handshake(r, w, []string{"portforward.k8s.io"}); err != nil {
			return
		}
		conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(httpstream.Stream, <-chan struct{}) error { return nil })
		if conn == nil {
			return
		}
		s.tunnels <- conn
		<-conn.CloseChan()
	}
	mux.HandleFunc("/api/v1/namespaces/ns/pods/web-1/portforward", portForward)
	mux.HandleFunc("/api/v1/namespaces/ns/pods/app/portforward", portForward)
	mux.HandleFunc("/api/v1/namespaces/monitoring/pods/prom-0/portforward", portForward)
	mux.HandleFunc("/api/v1/namespaces/held/", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/configmaps/a") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"kind":"ConfigMap","apiVersion":"v1","metadata":{"name":"a","namespace":"held","uid":"uid-a","resourceVersion":"1"}}`)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		s.held <- struct{}{}
		<-r.Context().Done()
	})
	// HTTP/2, as an API server speaks: a cancelled request there ends by its context alone.
	s.server = httptest.NewUnstartedServer(mux)
	s.server.EnableHTTP2 = true
	s.server.StartTLS()
	t.Cleanup(s.server.Close)
	return s
}

// serveSPDYExec upgrades a SPDY exec of a terminal, and hands its input to read until the connection goes.
func serveSPDYExec(t *testing.T, w http.ResponseWriter, r *http.Request, read func(io.Reader)) {
	if _, err := httpstream.Handshake(r, w, []string{"v4.channel.k8s.io"}); err != nil {
		t.Errorf("exec handshake: %v", err)
		return
	}
	stdin := make(chan httpstream.Stream, 1)
	conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(stream httpstream.Stream, _ <-chan struct{}) error {
		if stream.Headers().Get(corev1.StreamType) == corev1.StreamTypeStdin {
			stdin <- stream
		}
		return nil
	})
	if conn == nil {
		return
	}
	defer func() { _ = conn.Close() }()
	select {
	case input := <-stdin:
		read(input)
	case <-conn.CloseChan():
	}
}

func (s *identityServer) seen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.requests...)
}

// afterTheBind is what the server was asked once the test told it that the connection was being bound.
func (s *identityServer) afterTheBind() []string {
	var after []string
	for _, request := range s.seen() {
		if strings.HasPrefix(request, "BOUND") {
			after = append(after, request)
		}
	}
	return after
}

// session is the connection of a test and what it started: the registry that is the gate of the process, and the provider that starts it.
type session struct {
	connection *types.Connection
	registry   *credentials.Registry
	provider   *kubernetesProvider
}

func newSession(t *testing.T, s *identityServer) *session {
	t.Helper()
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	return &session{connection: stageConnection(t, s.credentialAPI, &clientcmdapi.AuthInfo{Token: fileToken}), registry: registry, provider: provider}
}

// startUnbound starts the connection as the host does when nothing is bound to it.
func (c *session) startUnbound(t *testing.T) *clients.ClientSet {
	t.Helper()
	set, err := startClients(t, mountBroker(t), c.provider, c.connection)
	require.NoError(t, err)
	require.False(t, set.Credential.Bound())
	return set
}

// startBound binds a credential to the connection and starts it, as the host does for "apply now".
func (c *session) startBound(t *testing.T, secret string) *clients.ClientSet {
	t.Helper()
	h := mountBroker(t)
	bindLease(t, h, secret)
	set, err := startClients(t, h, c.provider, c.connection)
	require.NoError(t, err)
	require.True(t, set.Credential.Bound())
	return set
}

func localAddress(t *testing.T) (int32, string) {
	t.Helper()
	listener, err := net.Listen("tcp", "localhost:0")
	require.NoError(t, err)
	port := listener.Addr().(*net.TCPAddr).Port
	require.NoError(t, listener.Close())
	return int32(port), fmt.Sprintf("localhost:%d", port)
}

func nativeValue(t *testing.T, native map[string]any) *resourcev2.Value {
	t.Helper()
	value, err := resourcev2.ValueFromNative(native)
	require.NoError(t, err)
	return &value
}

// openTerminal opens an ordinary Pod terminal, as the host does for a session, and returns where the user types and where the host is told that
// the terminal is over.
func openTerminal(t *testing.T, connection *types.Connection) (*os.File, <-chan error) {
	t.Helper()
	reader, typed, err := os.Pipe()
	require.NoError(t, err)
	t.Cleanup(func() { _ = reader.Close(); _ = typed.Close() })
	session, end := context.WithCancel(context.Background())
	t.Cleanup(end)
	stopped := make(chan error, 1)
	options := sdkexec.SessionOptions{
		ResourcePlugin: "kubernetes", ResourceKey: "k8s:/pods", TTY: true, Command: []string{"sh"},
		ResourceData: nativeValue(t, map[string]any{"metadata": map[string]any{"name": "app", "namespace": "ns"}}),
		Params:       map[string]string{"container": "app"},
	}
	require.NoError(t, pluginexec.PodHandler(&types.PluginContext{Context: session, Connection: connection}, options, reader, stopped, nil))
	return typed, stopped
}

func requireClosed(t *testing.T, listener string, why string) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", listener, 2*time.Second)
	if err == nil {
		_ = conn.Close()
	}
	require.Error(t, err, why)
}

// A terminal that was opened while the connection signed in as the kubeconfig's identity does not go on acting after the user binds a credential
// to the connection: it ends before the start that finds the credential goes on, and what is typed after that reaches nothing.
func TestATerminalOpenedWhileUnboundEndsWhenAStartOfTheConnectionFindsACredentialBoundToIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	typed, stopped := openTerminal(t, c.connection)
	await(t, s.execOpened, "the terminal did not open")
	_, err := typed.WriteString("typed before\n")
	require.NoError(t, err)
	assert.Equal(t, "unbound:typed before\n", awaitString(t, s.inputs, "the Pod did not get what was typed before the bind"))

	s.bound.Store(true)
	c.startBound(t, leasedSecret) // Apply now: the host stops the connection and starts it again, bound.

	await(t, s.execEnded, "the terminal that was opened as the kubeconfig's identity is still open")
	told := awaitErr(t, stopped, "the host was not told that the terminal ended")
	require.Error(t, told)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(told))
	assert.Contains(t, told.Error(), "stored credential", "the host is told why")
	_, _ = typed.WriteString("typed after\n") // Nobody is listening.
	select {
	case input := <-s.inputs:
		t.Fatalf("input reached the Pod through the terminal that was opened as the kubeconfig's identity: %q", input)
	default:
	}
	assert.Empty(t, s.afterTheBind(), "nothing was asked of the cluster as the kubeconfig's identity after the bind")
	_, err = c.registry.AdmitFileIdentity(c.connection.ID)
	require.Error(t, err)
}

// The same connection, restarted so that it signs in as the kubeconfig's identity again, is no change of identity: the terminal goes on, as it did
// before the broker.
func TestATerminalOpenedWhileUnboundGoesOnAcrossARestartThatIsBoundToNothingAsItDidBeforeTheBroker(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	first, err := startClients(t, mountBroker(t), c.provider, c.connection)
	require.NoError(t, err)
	typed, _ := openTerminal(t, c.connection)
	await(t, s.execOpened, "the terminal did not open")

	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), first))
	c.startUnbound(t)

	_, err = typed.WriteString("typed after the restart\n")
	require.NoError(t, err)
	assert.Equal(t, "unbound:typed after the restart\n", awaitString(t, s.inputs, "the terminal did not go on across the restart"))
	select {
	case <-s.execEnded:
		t.Fatal("a restart that signs in as the kubeconfig's identity again ended the terminal")
	default:
	}
}

func startForward(t *testing.T, forwarder sdknetworker.ResourceForwarder, c *session, resource sdknetworker.PortForwardResourceConnection) (*sdknetworker.ForwarderResult, string) {
	t.Helper()
	ctx, end := context.WithCancel(context.Background())
	t.Cleanup(end)
	port, address := localAddress(t)
	result, err := forwarder.ForwardResource(ctx, &types.PluginContext{Context: ctx, Connection: c.connection}, sdknetworker.ResourcePortForwardHandlerOpts{
		Resource: resource, Options: sdknetworker.PortForwardSessionOptions{LocalPort: port, RemotePort: 8080},
	})
	require.NoError(t, err)
	await(t, result.Ready, "the forward did not become ready")
	local, err := net.Dial("tcp", address)
	require.NoError(t, err, "the forward listens")
	_ = local.Close()
	return result, address
}

// A port forward that was opened while the connection signed in as the kubeconfig's identity stops listening, and closes its tunnel, when the user binds a
// credential to the connection; and nothing is asked of the cluster as the file's identity afterwards, by its reconnect or by anything else.
func TestAWorkloadForwardOpenedWhileUnboundEndsWhenAStartOfTheConnectionFindsACredentialBoundToIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	result, address := startForward(t, &pluginnetworker.WorkloadResourceForwarder{}, c, sdknetworker.PortForwardResourceConnection{
		PluginID: "kubernetes", ResourceKey: "k8s:apps/deployments", ResourceID: "web", ConnectionID: c.connection.ID,
		ResourceData: nativeValue(t, map[string]any{
			"metadata": map[string]any{"name": "web", "namespace": "ns"},
			"spec":     map[string]any{"selector": map[string]any{"matchLabels": map[string]any{"app": "web"}}},
		}),
	})
	tunnel := <-s.tunnels

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	select {
	case <-tunnel.CloseChan():
	case <-time.After(30 * time.Second):
		t.Fatal("the tunnel that was opened as the kubeconfig's identity is still open")
	}
	select {
	case loopErr := <-result.ErrCh:
		assert.NoError(t, loopErr, "the loop ended with the identity and not with a failure")
	case <-time.After(30 * time.Second):
		t.Fatal("the reconnect loop of the forward did not end")
	}
	requireClosed(t, address, "the forward still accepts local connections")
	assert.Empty(t, s.afterTheBind(), "and nothing was asked of the cluster as the kubeconfig's identity after the bind, the pod list that the reconnect makes included")
}

func TestAPodForwardOpenedWhileUnboundEndsWhenAStartOfTheConnectionFindsACredentialBoundToIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	_, address := startForward(t, &pluginnetworker.PodResourceForwarder{}, c, sdknetworker.PortForwardResourceConnection{
		PluginID: "kubernetes", ResourceKey: "k8s:/pods", ResourceID: "app", ConnectionID: c.connection.ID,
		ResourceData: nativeValue(t, map[string]any{"metadata": map[string]any{"name": "app", "namespace": "ns"}}),
	})
	tunnel := <-s.tunnels

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	select {
	case <-tunnel.CloseChan():
	case <-time.After(30 * time.Second):
		t.Fatal("the tunnel that was opened as the kubeconfig's identity is still open")
	}
	requireClosed(t, address, "the forward still accepts local connections")
}

// A tunnel to a Prometheus that was opened while the connection signed in as the kubeconfig's identity, wherever in the restart that was, does not
// outlive the identity: it is closed when the credential is bound, and does not wait for its idle time.
func TestAPrometheusTunnelOpenedWhileUnboundEndsWhenAStartOfTheConnectionFindsACredentialBoundToIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	manager := metric.NewPortForwardManager(metric.PortForwardOpts{})
	t.Cleanup(manager.CloseAll)
	bundle, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	url, err := manager.GetOrCreate(t.Context(), c.connection.ID, bundle.RestConfig, bundle.Clientset, "monitoring", "prometheus", 9090)
	require.NoError(t, err)
	require.NotEmpty(t, url)
	tunnel := <-s.tunnels

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	select {
	case <-tunnel.CloseChan():
	case <-time.After(30 * time.Second):
		t.Fatal("the tunnel that was opened as the kubeconfig's identity is still open")
	}
	_, err = manager.GetOrCreate(t.Context(), c.connection.ID, bundle.RestConfig, bundle.Clientset, "monitoring", "prometheus", 9090)
	require.Error(t, err, "and a bound connection is not served one")
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
}

// The streams of a bound generation end with it, and the generations that follow it, bound to another credential or to nothing, do not carry
// them on: each opens its own, with its own token.
func TestTheStreamsOfABoundGenerationEndWithItAndTheNextGenerationOpensItsOwn(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	follow := func(t *testing.T, set *clients.ClientSet) io.ReadCloser {
		t.Helper()
		logs, err := set.StreamingClientset.CoreV1().Pods("ns").GetLogs("p", &corev1.PodLogOptions{Follow: true}).Stream(t.Context())
		require.NoError(t, err)
		await(t, s.logs, "the log follow did not open")
		_, err = io.ReadFull(logs, make([]byte, len("line one\n")))
		require.NoError(t, err)
		return logs
	}
	first := c.startBound(t, "leased-A")
	logsA := follow(t, first)
	ended := make(chan error, 1)
	go func() {
		_, err := logsA.Read(make([]byte, 1))
		ended <- err
	}()

	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), first)) // The host stops the connection to bind another credential.
	require.Error(t, awaitErr(t, ended, "the log follow of the generation that was destroyed is still open"))
	await(t, s.logsEnded, "the server did not see the first log follow end")

	second := c.startBound(t, "leased-B")
	logsB := follow(t, second)
	defer func() { _ = logsB.Close() }()
	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), second)) // The binding is cleared.
	await(t, s.logsEnded, "the second log follow did not end with its generation")
	c.startUnbound(t)
	_, endSession, err := utils.FileIdentitySession(t.Context(), c.connection.ID)
	require.NoError(t, err, "and the connection signs in as the kubeconfig's identity again: a session can be opened")
	endSession()

	var logRequests []string
	for _, request := range s.seen() {
		if strings.Contains(request, "/pods/p/log") {
			logRequests = append(logRequests, strings.SplitN(request, " ", 4)[3])
		}
	}
	assert.Equal(t, []string{"Bearer leased-A", "Bearer leased-B"}, logRequests, "each generation's follow carried its own token")
}

// A start that was replaced while it built ends what it had got, a bound start's holder among it: the token is wiped and the watch is closed
// before the start returns.
func TestABoundStartThatIsReplacedWhileItBuildsEndsItsHolder(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	arrived, release := make(chan struct{}), make(chan struct{})
	var builds atomic.Int32
	var built *kubeauth.KubeClientBundle // The clients of the start that is replaced.
	c.provider.connections.build = func(ctx context.Context, connection *types.Connection) (*kubeauth.KubeClientBundle, error) {
		if builds.Add(1) != 1 {
			return LoadBoundedResourceClients(ctx, connection)
		}
		close(arrived) // The first start is the slow one: its build waits until the test lets it go.
		<-release
		bundle, err := LoadBoundedResourceClients(ctx, connection)
		built = bundle
		return bundle, err
	}
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	var reading int
	var refused error
	late := make(chan error, 1)
	go func() {
		late <- h.Start(t.Context(), func(hook context.Context) (func(), error) {
			_, err := c.provider.connections.CreateClient(resourcev2.WithSession(hook, resourcev2.Session{Connection: c.connection}))
			// While the context of the start is live: nothing but the start itself can have ended its holder.
			reading = watchesReading()
			if built != nil {
				_, refused = built.Clientset.Discovery().ServerVersion()
			}
			return nil, err
		})
	}()
	<-arrived
	c.startUnbound(t) // The next start of the connection begins later, and ends first.
	var during int
	require.Eventually(t, func() bool { during = watchesReading(); return during > 0 }, 10*time.Second, time.Millisecond, "the holder of the start that is building follows the host")

	close(release)

	require.Error(t, awaitErr(t, late, "the replaced start did not end"))
	assert.Equal(t, during-1, reading, "the holder of the replaced start stopped following the host before it returned")
	assert.ErrorContains(t, refused, "The credential of this connection is not available.", "and wiped its token: its clients send nothing")
}

// watchesReading counts the holders that still follow the host: those whose watch has not left its loop. Close returns once a watch has, which is a moment before
// the goroutine is gone, so a count of goroutines there is no count of holders.
func watchesReading() int {
	buf := make([]byte, 1<<20)
	reading := 0
	for _, goroutine := range strings.Split(string(buf[:runtime.Stack(buf, true)]), "\n\n") {
		if strings.Contains(goroutine, "credentials.(*Bearer).watch(") && strings.Contains(goroutine, ".Recv(") {
			reading++
		}
	}
	return reading
}
