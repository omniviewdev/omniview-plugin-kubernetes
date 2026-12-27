package resource

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/scheme"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/credential/credentialtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// The tests of the registry and of the side paths are about the file's identity: the token of the kubeconfig that these tests stage, which is
// what an operation that runs as the file's identity sends, and which the API server of a test never gets from a bound connection.
const fileToken = "file-admin-token"

// Scope is the scope of a generation that holds no credential: nothing to drop.
func (unboundHold) Scope(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithCancel(ctx)
}

// useGate installs the registry as the gate of the process for one test, as main does.
func useGate(t *testing.T, registry *credentials.Registry) {
	t.Helper()
	utils.SetFileIdentityGate(registry)
	t.Cleanup(func() { utils.SetFileIdentityGate(nil) })
}

func authorizationsOf(api *credentialAPI) []string {
	var out []string
	for _, request := range api.seen() {
		out = append(out, request.authorization)
	}
	return out
}

// window is what a query that landed between the stop of a connection and the end of its generation found.
type window struct {
	mu     sync.Mutex
	err    error
	cached int
}

func (w *window) record(err error, cached int) {
	w.mu.Lock()
	w.err, w.cached = err, cached
	w.mu.Unlock()
}

func (w *window) result() (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cached, w.err
}

// A metric client that was built from the file in the window between the stop of a connection (OnStop retires the metrics) and the end
// of its generation (DestroyClient) is what the generation that follows must not be served: the connection is bound now.
func TestAMetricClientBuiltInTheWindowOfARebindIsNotServedToTheBoundConnection(t *testing.T) {
	api := newCredentialAPI(t)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: fileToken})
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	cache := metric.NewClientCache(metric.ClientCacheOpts{})
	t.Cleanup(cache.Stop)
	h := mountBroker(t) // Nothing is bound yet.
	found := &window{}

	require.NoError(t, h.Start(t.Context(), func(hook context.Context) (func(), error) {
		session := resourcev2.WithSession(hook, resourcev2.Session{Connection: connection})
		set, err := provider.connections.CreateClient(session)
		if err != nil {
			return nil, err
		}
		return func() {
			// What the SDK does to stop a connection: OnStop retires the metrics, a query lands, and DestroyClient ends the generation.
			cache.Evict(connection.ID)
			_, queryErr := cache.Get(context.Background(), connection.ID, connection)
			found.record(queryErr, cache.Len())
			_ = provider.connections.DestroyClient(context.Background(), set)
		}, nil
	}))
	require.NoError(t, registry.RequireFileIdentity(connection.ID), "the connection is started, and bound to nothing")

	bindLease(t, h, leasedSecret) // "now": the host stops the connection and starts it again.
	cached, queryErr := found.result()
	require.NoError(t, queryErr, "the query in the window was admitted: the generation was still the started one")
	require.Equal(t, 1, cached, "and it left clients that were built from the file in the cache")

	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	require.True(t, set.Credential.Bound())

	bundle, err := cache.Get(t.Context(), connection.ID, connection)
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Nil(t, bundle, "the clients that were built from the file are not served to the bound connection")
	assert.Zero(t, cache.Len(), "and they are not kept")
	assert.NotContains(t, authorizationsOf(api), "Bearer "+fileToken, "the API server never saw the file's identity")
}

// The reverse: a connection that was bound and stops being, and one that stays unbound across generations, are not served clients that
// were built under the generation before.
func TestAMetricClientCacheServesAConnectionThatBecameUnboundWithClientsBuiltForItsNewGeneration(t *testing.T) {
	api := newCredentialAPI(t)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: fileToken})
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	var builds atomic.Int32
	cache := metric.NewClientCache(metric.ClientCacheOpts{Factory: func(ctx context.Context, conn *types.Connection) (*kubeauth.KubeClientBundle, error) {
		builds.Add(1)
		return metric.DefaultClientFactory(ctx, conn)
	}})
	t.Cleanup(cache.Stop)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	require.True(t, set.Credential.Bound())

	_, err = cache.Get(t.Context(), connection.ID, connection)
	require.Error(t, err, "a bound connection is refused")
	assert.Zero(t, builds.Load(), "and nothing was built for it")

	require.NoError(t, provider.connections.DestroyClient(context.Background(), set)) // The generation ends, and the binding is cleared.
	unbound := mountBroker(t)                                                         // The next start of the connection is bound to nothing.
	set, err = startClients(t, unbound, provider, connection)
	require.NoError(t, err)
	require.False(t, set.Credential.Bound())
	first, err := cache.Get(t.Context(), connection.ID, connection)
	require.NoError(t, err)
	_, err = first.Clientset.Discovery().ServerVersion()
	require.NoError(t, err)
	assert.Equal(t, "Bearer "+fileToken, authorizationsOf(api)[len(authorizationsOf(api))-1], "an unbound connection runs as the file's identity, as it always did")
	require.EqualValues(t, 1, builds.Load())

	again, err := cache.Get(t.Context(), connection.ID, connection)
	require.NoError(t, err)
	assert.Same(t, first, again, "the same generation: the clients are served from the cache")

	require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
	another := mountBroker(t)
	set, err = startClients(t, another, provider, connection) // Another generation, bound to nothing as well.
	require.NoError(t, err)
	next, err := cache.Get(t.Context(), connection.ID, connection)
	require.NoError(t, err)
	assert.NotSame(t, first, next, "clients that were built under another generation are not served, even to a connection that is bound to nothing again")
	assert.EqualValues(t, 2, builds.Load())
	_ = set
}

// An older start that finishes after a newer one must not take the place of what the newer one registered, whatever the order in which the
// SDK destroys what they return.
func TestAnUnboundStartThatEndsAfterTheBoundOneDoesNotMakeTheConnectionUnbound(t *testing.T) {
	api := newCredentialAPI(t)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: fileToken})
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	arrived, release := make(chan struct{}), make(chan struct{})
	var builds atomic.Int32
	provider.connections.build = func(ctx context.Context, c *types.Connection) (*kubeauth.KubeClientBundle, error) {
		if builds.Add(1) == 1 { // The first start is the slow one: its build waits until the test lets it go.
			close(arrived)
			<-release
		}
		return LoadBoundedResourceClients(ctx, c)
	}
	late := make(chan error, 1)
	go func() {
		_, err := provider.connections.CreateClient(resourcev2.WithSession(context.Background(), resourcev2.Session{Connection: connection}))
		late <- err
	}()
	<-arrived

	h := mountBroker(t) // The next start of the connection is bound, and ends first.
	bindLease(t, h, leasedSecret)
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	require.True(t, set.Credential.Bound())

	close(release)
	err = <-late
	require.Error(t, err, "the start that was replaced does not serve")
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))

	_, err = registry.AdmitFileIdentity(connection.ID)
	require.Error(t, err, "the connection is bound, and everything that would run as the file's identity is refused")
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	_, err = utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: connection})
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.NotContains(t, authorizationsOf(api), "Bearer "+fileToken)

	require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
	_, err = registry.AdmitFileIdentity(connection.ID)
	require.Error(t, err, "and once the bound generation is destroyed the connection is not started, whatever else ended")
}

func holdersRunning() int {
	buf := make([]byte, 1<<20)
	return strings.Count(string(buf[:runtime.Stack(buf, true)]), "credentials.(*Bearer).watch")
}

// A start that fails after its credential was had ends the holder of it with the start: its watch is closed and its token is wiped before the
// start returns. The context of the start is still live then, so nothing but the end of the holder can have stopped the watch.
func TestAStartThatFailsAfterItsCredentialWasHadLeavesNoHolderRunning(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	provider, _ := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	provider.connections.build = func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
		return nil, errors.New("the kubeconfig cannot be built")
	}
	before := holdersRunning()
	var ended atomic.Bool

	err := h.Start(t.Context(), func(hook context.Context) (func(), error) {
		_, createErr := provider.connections.CreateClient(resourcev2.WithSession(hook, resourcev2.Session{Connection: connection}))
		// Close returns once the watch has said it is done, which is a moment before its goroutine is gone.
		ended.Store(assert.Eventually(t, func() bool { return holdersRunning() <= before }, 10*time.Second, time.Millisecond))
		return nil, createErr
	})

	require.Error(t, err)
	assert.True(t, ended.Load(), "the holder of the credential that was had ended with the start that failed, while the context of the start was live")
}

// streamServer is an API server whose answers are streams that it holds open until the client ends them, and that says so when it sees
// them end.
type streamServer struct {
	*credentialAPI
	logOpened, logEnded, watchOpened, watchEnded, execOpened, execEnded chan struct{}
}

func newStreamServer(t *testing.T) *streamServer {
	t.Helper()
	s := &streamServer{
		credentialAPI: &credentialAPI{},
		logOpened:     make(chan struct{}), logEnded: make(chan struct{}),
		watchOpened: make(chan struct{}), watchEnded: make(chan struct{}),
		execOpened: make(chan struct{}), execEnded: make(chan struct{}),
	}
	record := func(r *http.Request) {
		s.mu.Lock()
		s.requests = append(s.requests, credentialRequest{path: r.URL.Path, authorization: r.Header.Get("Authorization")})
		s.mu.Unlock()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/namespaces/ns/pods/p/log", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "line one\n")
		w.(http.Flusher).Flush()
		close(s.logOpened)
		<-r.Context().Done()
		close(s.logEnded)
	})
	mux.HandleFunc("/api/v1/namespaces", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"type":"ADDED","object":{"kind":"Namespace","apiVersion":"v1","metadata":{"name":"one","resourceVersion":"1"}}}`+"\n")
		w.(http.Flusher).Flush()
		close(s.watchOpened)
		<-r.Context().Done()
		close(s.watchEnded)
	})
	mux.HandleFunc("/api/v1/namespaces/ns/pods/p/exec", func(w http.ResponseWriter, r *http.Request) {
		record(r)
		conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
			wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
		}}})
		_, streams, err := conn.Open(w, r)
		if err != nil {
			t.Errorf("open the exec streams: %v", err)
			return
		}
		defer func() { _ = conn.Close() }()
		close(s.execOpened)
		_, _ = io.ReadAll(streams[0]) // Until the client goes.
		close(s.execEnded)
	})
	s.server = httptest.NewTLSServer(mux)
	t.Cleanup(s.server.Close)
	return s
}

// startBound starts a connection to the server of a test as a generation that is bound to a credential.
func startBound(t *testing.T, s *streamServer) (*credentialtest.Harness, *clients.ClientSet) {
	t.Helper()
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	provider, _ := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, s.credentialAPI, &clientcmdapi.AuthInfo{Token: "file-token"})
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	require.True(t, set.Credential.Bound())
	return h, set
}

// Streams that were opened before the credential was dropped end with it: a log follow and a watch (their bodies are the stream), and an exec
// session (an upgraded connection that its executor owns, which ends with the context of the stream). Nothing is sent with the token after.
func TestALogFollowAndAWatchOpenedUnderTheCredentialEndWhenItIsDropped(t *testing.T) {
	s := newStreamServer(t)
	h, set := startBound(t, s)
	logs, err := set.StreamingClientset.CoreV1().Pods("ns").GetLogs("p", &corev1.PodLogOptions{Follow: true}).Stream(t.Context())
	require.NoError(t, err)
	defer func() { _ = logs.Close() }()
	line := make([]byte, len("line one\n"))
	_, err = io.ReadFull(logs, line)
	require.NoError(t, err)
	require.Equal(t, "line one\n", string(line))
	watcher, err := set.Clientset.CoreV1().Namespaces().Watch(t.Context(), metav1.ListOptions{})
	require.NoError(t, err)
	defer watcher.Stop()
	require.EqualValues(t, "ADDED", (<-watcher.ResultChan()).Type)
	<-s.logOpened
	<-s.watchOpened
	logEnded := make(chan error, 1)
	go func() {
		_, readErr := logs.Read(make([]byte, 1))
		logEnded <- readErr
	}()

	require.NoError(t, h.Withdraw(credentials.SlotAccess)) // The credential is deleted.

	require.Error(t, awaitErr(t, logEnded, "the log follow did not end with the credential"), "the log follow ended with the credential")
	drained := make(chan struct{})
	go func() {
		for range watcher.ResultChan() { // The watch ends: its channel closes.
		}
		close(drained)
	}()
	await(t, drained, "the watch did not end with the credential")
	await(t, s.logEnded, "the server did not see the log follow end")
	await(t, s.watchEnded, "the server did not see the watch end") // The server saw both of them end.
	before := len(s.seen())
	for _, requestErr := range requestsOf(t, set) {
		require.Error(t, requestErr)
		assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(requestErr))
	}
	assert.Len(t, s.seen(), before, "nothing was sent with the token after the drop")
	for _, authorization := range authorizationsOf(s.credentialAPI) {
		assert.Equal(t, "Bearer "+leasedSecret, authorization)
	}
}

func TestAnExecSessionOpenedUnderTheCredentialEndsWhenItIsDropped(t *testing.T) {
	s := newStreamServer(t)
	h, set := startBound(t, s)
	request := set.Clientset.CoreV1().RESTClient().Post().Resource("pods").Name("p").Namespace("ns").SubResource("exec")
	request.VersionedParams(&corev1.PodExecOptions{Command: []string{"sh"}, Container: "c", Stdin: true, Stdout: true, Stderr: true}, scheme.ParameterCodec)
	executor, err := remotecommand.NewWebSocketExecutor(set.RESTConfig, "GET", request.URL().String())
	require.NoError(t, err)
	stdin, endStdin := io.Pipe() // Never written to: the session waits for input.
	t.Cleanup(func() { _ = endStdin.Close() })
	ctx, endStream := set.StreamContext(t.Context())
	defer endStream()
	done := make(chan error, 1)
	go func() {
		done <- executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Stderr: io.Discard})
	}()
	<-s.execOpened

	require.NoError(t, h.Withdraw(credentials.SlotAccess))

	require.Error(t, awaitErr(t, done, "the exec session did not end with the credential"), "the session ended with the credential")
	await(t, s.execEnded, "the server did not see the exec connection go") // The server saw the connection go.
	assert.Equal(t, []string{"Bearer " + leasedSecret}, authorizationsOf(s.credentialAPI), "the upgrade carried the leased token, and nothing was sent after")
}
