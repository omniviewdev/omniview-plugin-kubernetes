package resource

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/tools/remotecommand"
	spdystream "k8s.io/client-go/transport/spdy"

	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// fileRequestsSince are the requests that the API server got after the first n that did not carry the leased token: the requests that went
// out as the kubeconfig's identity.
func fileRequestsSince(api *credentialAPI, n int) []string {
	var out []string
	for _, request := range api.seen()[n:] {
		if request.authorization != "Bearer "+leasedSecret {
			out = append(out, request.path+" "+request.authorization)
		}
	}
	return out
}

// A metric query is several requests, and it can begin before the connection is bound and go on after. The request that is already on its way
// completes on the identity it was sent with, and no request that is sent after the bind is the kubeconfig's: the identity is checked before
// each request, and not once for the query.
func TestAMetricQueryThatBeganBeforeABindSendsNoRequestAsTheFileAfterIt(t *testing.T) {
	api := newCredentialAPI(t)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: fileToken})
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	cache := metric.NewClientCache(metric.ClientCacheOpts{Factory: metric.DefaultClientFactory})
	t.Cleanup(cache.Stop)
	_, err := startClients(t, mountBroker(t), provider, connection)
	require.NoError(t, err)

	bundle, err := cache.Get(t.Context(), connection.ID, connection) // the query is admitted, and begins
	require.NoError(t, err)
	_, err = bundle.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})
	require.NoError(t, err, "its first request is the kubeconfig's, as before the bind")
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	bound, err := startClients(t, h, provider, connection) // apply now: the connection is bound while the query goes on
	require.NoError(t, err)
	require.True(t, bound.Credential.Bound())
	before := len(api.seen())

	for range 3 { // the requests that the query has still to send
		_, err = bundle.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})
		require.Error(t, err)
		assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "%v", err)
	}
	assert.Equal(t, before, len(api.seen()), "no request was sent")
	assert.Empty(t, fileRequestsSince(api, before))
}

// The same query, in the window of a rebind: a poll lands between the stop of the connection and the destroy of its generation, and keeps what
// it got until after the next start has bound the connection.
func TestAMetricQueryInTheWindowOfARebindSendsNoRequestAsTheFileAfterTheBind(t *testing.T) {
	api := newCredentialAPI(t)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: fileToken})
	registry := credentials.NewRegistry(true)
	useGate(t, registry)
	provider, _ := newCredentialProvider(t, registry)
	cache := metric.NewClientCache(metric.ClientCacheOpts{Factory: metric.DefaultClientFactory})
	t.Cleanup(cache.Stop)
	h := mountBroker(t)
	var inWindow *kubeauth.KubeClientBundle
	require.NoError(t, h.Start(t.Context(), func(hook context.Context) (func(), error) {
		set, err := provider.connections.CreateClient(resourcev2.WithSession(hook, resourcev2.Session{Connection: connection}))
		if err != nil {
			return nil, err
		}
		return func() {
			cache.Evict(connection.ID) // what the stop of the connection does with the metric clients
			inWindow, err = cache.Get(context.Background(), connection.ID, connection)
			require.NoError(t, err)
			_ = provider.connections.DestroyClient(context.Background(), set)
		}, nil
	}))
	bindLease(t, h, leasedSecret)
	bound, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	require.True(t, bound.Credential.Bound())
	require.NotNil(t, inWindow, "the poll that landed in the window got clients")
	before := len(api.seen())

	_, err = inWindow.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})

	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "%v", err)
	assert.Equal(t, before, len(api.seen()), "no request was sent")
	_, err = cache.Get(t.Context(), connection.ID, connection)
	require.Error(t, err, "and the cache serves the bound connection nothing of the file")
	assert.Zero(t, cache.Len())
}

// What a side path obtains from KubeClientsFromContext is tied to the identity of its connection whether or not the path asks for that. A log
// follow that is opened from such clients ends when the connection is bound; an upgraded stream is refused unless it is opened in a session of the
// connection, and then it ends with it.
func TestAStreamOfClientsFromTheKubeconfigEndsWithTheIdentityOfItsConnectionWithoutItsPathAskingFor(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	bundle, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)

	follow, err := bundle.Clientset.CoreV1().Pods("ns").GetLogs("p", &corev1.PodLogOptions{Follow: true}).Stream(t.Context())
	require.NoError(t, err)
	t.Cleanup(func() { _ = follow.Close() })
	await(t, s.logs, "the log follow did not open")
	stdin, typed := io.Pipe()
	t.Cleanup(func() { _ = typed.Close() })
	exec := func(ctx context.Context) error {
		executor, execErr := remotecommand.NewWebSocketExecutor(bundle.RestConfig, "POST", s.server.URL+"/api/v1/namespaces/ns/pods/app/exec")
		require.NoError(t, execErr)
		return executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Tty: true})
	}

	err = exec(t.Context()) // not in a session of the connection
	require.Error(t, err)
	assert.ErrorContains(t, err, "not tied to the identity")
	select {
	case <-s.execOpened:
		t.Fatal("the stream that was opened outside of a session reached the Pod")
	default:
	}
	session, end, err := utils.FileIdentitySession(t.Context(), c.connection.ID)
	require.NoError(t, err)
	defer end()
	done := make(chan error, 1)
	go func() { done <- exec(session) }()
	await(t, s.execOpened, "the stream that was opened in a session did not open")

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	await(t, s.logsEnded, "the log follow of the kubeconfig's clients is still open")
	await(t, s.execEnded, "the stream of the session is still open")
	_ = awaitErr(t, done, "the executor of the session did not return")
	_, err = io.ReadAll(follow)
	require.Error(t, err, "and the reader of the log follow is told")
}

// The terminal of a connection that stopped signing in as the kubeconfig's identity ends with a reason that the host shows as final: it is not
// to be retried, and it says what to do instead.
func TestATerminalThatTheIdentityChangeEndedIsReportedAsFinalWithAFixedSentence(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	_, stopped := openTerminal(t, c.connection)
	await(t, s.execOpened, "the terminal did not open")

	s.bound.Store(true)
	c.startBound(t, leasedSecret)

	told := awaitErr(t, stopped, "the host was not told that the terminal ended")
	var reason *sdkexec.ExecError
	require.ErrorAs(t, told, &reason)
	assert.False(t, reason.Retryable, "a retry is refused: the connection is bound")
	assert.Equal(t, "Session ended", reason.Title)
	assert.Equal(t, "This connection now signs in with a stored credential, so this terminal ended.", reason.Message)
	assert.Equal(t, "Open a new terminal.", reason.Suggestion)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(told))
	assert.Equal(t, "This connection now signs in with a stored credential, so this terminal ended. Open a new terminal.", told.Error(),
		"the SDK prints the text of the error to the terminal: it is the sentence, and not an encoded error")
	assert.True(t, credentials.IdentityEnded(reason.Err))
}

// The identity of a connection does not change when it restarts and signs in as the file again, so the clients that an operation holds
// across such a restart go on, as its sessions do (a workload forward that reconnects searches for its pod with them). It changes when a
// start finds a credential bound, and what was built before is not used after that, not even when the connection signs in as the file again.
func TestAFileBundleGoesOnAcrossAnUnboundRestartAndIsRefusedForGoodAfterABind(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	first := c.startUnbound(t)
	bundle, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	list := func(b *kubeauth.KubeClientBundle) error {
		_, err := b.Clientset.CoreV1().Pods("ns").List(t.Context(), metav1.ListOptions{})
		return err
	}
	require.NoError(t, list(bundle))

	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), first))
	second := c.startUnbound(t) // the connection restarts and signs in as the file again
	require.NoError(t, list(bundle), "the same identity: what an operation holds across the restart goes on")

	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), second))
	s.bound.Store(true)
	bound := c.startBound(t, leasedSecret)
	before := len(s.seen())
	err = list(bundle)
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "%v", err)
	require.NoError(t, c.provider.connections.DestroyClient(context.Background(), bound))
	c.startUnbound(t) // the credential is withdrawn, and the connection signs in as the file again
	err = list(bundle)
	require.Error(t, err, "what was built before the bind is not of the identity after it")
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "%v", err)
	assert.Len(t, s.seen(), before, "and nothing was sent")
	fresh, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	require.NoError(t, list(fresh), "what is built after it is")
}

// untiedStreams opens, outside of a session of the connection, every kind of upgraded stream that client-go can open from a configuration, by
// the way client-go does it: SPDY adds its Upgrade header below the wrappers of the configuration, so what a wrapper sees of it is not
// what a hand-made request would show. It returns what each was told.
func untiedStreams(t *testing.T, s *identityServer, config *rest.Config) map[string]error {
	t.Helper()
	target, err := url.Parse(s.server.URL + "/api/v1/namespaces/ns/pods/app/exec")
	require.NoError(t, err)
	stdin, typed := io.Pipe()
	t.Cleanup(func() { _ = typed.Close() })
	options := remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Tty: true}
	out := map[string]error{}
	// A stream that is not refused would go on for ever: it is ended, so that the test says so and does not hang.
	ctx, end := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(end)

	spdyExecutor, err := remotecommand.NewSPDYExecutor(config, http.MethodPost, target)
	require.NoError(t, err)
	out["SPDY exec"] = spdyExecutor.StreamWithContext(ctx, options)
	websocketExecutor, err := remotecommand.NewWebSocketExecutor(config, http.MethodGet, target.String())
	require.NoError(t, err)
	out["WebSocket exec"] = websocketExecutor.StreamWithContext(ctx, options)

	transport, upgrader, err := spdystream.RoundTripperFor(config)
	require.NoError(t, err)
	forwardTarget, err := url.Parse(s.server.URL + "/api/v1/namespaces/ns/pods/app/portforward")
	require.NoError(t, err)
	dialer := spdystream.NewDialer(upgrader, &http.Client{Transport: transport}, http.MethodPost, forwardTarget)
	stop := make(chan struct{})
	stopped := context.AfterFunc(ctx, func() { close(stop) })
	defer stopped()
	forwarder, err := portforward.NewOnAddresses(dialer, []string{"localhost"}, []string{"0:8080"}, stop, make(chan struct{}), io.Discard, io.Discard)
	require.NoError(t, err)
	out["SPDY port-forward"] = forwarder.ForwardPorts()
	if err := ctx.Err(); err != nil {
		out["SPDY port-forward"] = errors.New("the stream was opened and went on until it was ended")
	}
	return out
}

func upgradesOf(s *identityServer) int {
	count := 0
	for _, request := range s.seen() {
		if strings.Contains(request, "/exec ") || strings.Contains(request, "/portforward ") {
			count++
		}
	}
	return count
}

// A stream that is opened from the clients of the kubeconfig file is not opened unless it is in a session of its connection, whichever of the
// executors of client-go opens it, and the streams that are opened through the constructors of the plugin are, with a context that comes
// from FileIdentitySession.
func TestAnUpgradedStreamFromTheFilesClientsNeedsASessionWhicheverExecutorOpensIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	bundle, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)

	for name, told := range untiedStreams(t, s, bundle.RestConfig) {
		require.Error(t, told, name)
		assert.Contains(t, told.Error(), "not tied to the identity", name)
	}
	assert.Zero(t, upgradesOf(s), "nothing reached the cluster")

	target, err := url.Parse(s.server.URL + "/api/v1/namespaces/ns/pods/app/portforward")
	require.NoError(t, err)
	_, err = utils.NewTerminalExecutor(t.Context(), bundle.RestConfig, target)
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "the constructor of the terminals asks for a session")
	_, err = utils.NewPortForwarder(t.Context(), bundle.RestConfig, target, []string{"localhost"}, []string{"0:8080"}, make(chan struct{}), make(chan struct{}), io.Discard, io.Discard)
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "and so does the constructor of the port forwards")

	session, end, err := utils.FileIdentitySession(t.Context(), c.connection.ID)
	require.NoError(t, err)
	defer end()
	stop := make(chan struct{})
	ready := make(chan struct{})
	forwarder, err := utils.NewPortForwarder(session, bundle.RestConfig, target, []string{"localhost"}, []string{"0:8080"}, stop, ready, io.Discard, io.Discard)
	require.NoError(t, err)
	done := make(chan error, 1)
	go func() { done <- forwarder.ForwardPorts() }()
	await(t, ready, "the port forward in a session did not open")
	<-s.tunnels
	close(stop)
	require.NoError(t, awaitErr(t, done, "the port forward did not end"))
}

// The same on the side of a credential that the host leases: an upgraded stream that is not given the scope of the credential would outlive its
// drop, so the transport of the credential does not open it, and the constructor of the plugin asks for the scope.
func TestAnUpgradedStreamFromTheClientsOfALeasedCredentialNeedsItsScopeWhicheverExecutorOpensIt(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	set := c.startBound(t, leasedSecret)

	for name, told := range untiedStreams(t, s, set.RESTConfig) {
		require.Error(t, told, name)
		assert.Contains(t, told.Error(), "not tied to the credential", name)
	}
	assert.Zero(t, upgradesOf(s), "nothing reached the cluster")

	target, err := url.Parse(s.server.URL + "/api/v1/namespaces/ns/pods/app/exec")
	require.NoError(t, err)
	_, err = utils.NewTerminalExecutor(t.Context(), set.RESTConfig, target)
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))

	scope, end := set.StreamContext(t.Context())
	defer end()
	executor, err := utils.NewTerminalExecutor(scope, set.RESTConfig, target)
	require.NoError(t, err)
	stdin, typed := io.Pipe()
	t.Cleanup(func() { _ = typed.Close() })
	done := make(chan error, 1)
	go func() {
		done <- executor.StreamWithContext(scope, remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Tty: true})
	}()
	await(t, s.execOpened, "the stream in the scope of the credential did not open")
	end()
	_ = awaitErr(t, done, "the stream did not end with its scope")
}

// execStream opens an exec stream through the constructor of the plugin, under ctx, and returns where its user types and where its end is
// told. It waits until what is typed reaches the Pod, so that a stream that does not end is one that was open.
func execStream(t *testing.T, s *identityServer, ctx context.Context, config *rest.Config) (*io.PipeWriter, <-chan error, error) {
	t.Helper()
	target, err := url.Parse(s.server.URL + "/api/v1/namespaces/ns/pods/app/exec")
	require.NoError(t, err)
	executor, err := utils.NewTerminalExecutor(ctx, config, target)
	if err != nil {
		return nil, nil, err
	}
	stdin, typed := io.Pipe()
	t.Cleanup(func() { _ = typed.Close() })
	done := make(chan error, 1)
	go func() {
		done <- executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Tty: true})
	}()
	go func() { _, _ = typed.Write([]byte("open\n")) }()
	select {
	case <-s.inputs:
		return typed, done, nil
	case err := <-done:
		return nil, nil, err
	case <-time.After(30 * time.Second):
		t.Fatal("the stream did not open")
		return nil, nil, nil
	}
}

// The context that a generation that is bound to no credential gives to a stream ends with the identity, whatever its parent is: a stream that
// is opened under a context that nothing else ends (a Background) on the clients of the generation or on those of a side path ends when
// the connection is bound, as every other stream of the file's identity does.
func TestAStreamUnderAnUnboundGenerationsScopeEndsWhenTheConnectionIsBoundWhateverItsParentIs(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	h := mountBroker(t)
	unbound, err := startClients(t, h, c.provider, c.connection)
	require.NoError(t, err)
	bundle, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	scope, end := unbound.StreamContext(context.Background())
	defer end()
	_, onGeneration, err := execStream(t, s, scope, unbound.RESTConfig)
	require.NoError(t, err, "on the clients of the generation")
	_, onBundle, err := execStream(t, s, scope, bundle.RestConfig)
	require.NoError(t, err, "on the clients of a side path")

	s.bound.Store(true)
	c.startBound(t, leasedSecret) // apply now

	require.Error(t, awaitErr(t, onGeneration, "the stream on the generation's clients is still open after the bind"))
	require.Error(t, awaitErr(t, onBundle, "the stream on the side-path clients is still open after the bind"))
	assert.Empty(t, s.afterTheBind(), "and nothing was sent as the file after it")
}

// A context that is marked for another connection, or that no drop of this credential ends, is not the scope of the credential, however it
// is marked: the transport of the credential refuses the stream, and the credential's drop would not have ended it.
func TestALeasedStreamUnderAnotherConnectionsMarkIsRefused(t *testing.T) {
	s := newIdentityServer(t)
	c := newSession(t, s)
	set := c.startBound(t, leasedSecret)
	before := upgradesOf(s)

	for what, session := range map[string]tie.Session{
		"another connection":    {Connection: "some-other-connection"},
		"this one, of the file": {Connection: c.connection.ID},
	} {
		_, _, err := execStream(t, s, tie.Mark(context.Background(), session), set.RESTConfig)
		require.Error(t, err, what)
		assert.Contains(t, err.Error(), "not tied to the credential", what)
	}
	assert.Equal(t, before, upgradesOf(s), "nothing was sent")

	scope, end := set.StreamContext(context.Background())
	defer end()
	_, done, err := execStream(t, s, scope, set.RESTConfig)
	require.NoError(t, err, "the scope that the generation gives is accepted")
	end()
	require.Error(t, awaitErr(t, done, "the stream did not end with its scope"))
}
