package resource

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// generationTransport stands for the transport of a connection generation's HTTP client: it signs what passes through it
// with the credential that the host leases to the generation. Nothing that is built from the generation's configuration does.
type generationTransport struct {
	base http.RoundTripper
}

func (g generationTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	request = request.Clone(request.Context())
	request.Header.Set("Authorization", "Bearer leased-by-the-host")
	return g.base.RoundTrip(request)
}

// recordingAPIServer serves /version over TLS as a kube-apiserver does, with the serving certificate of a cluster, and
// records every request it is sent.
type recordingAPIServer struct {
	*httptest.Server
	mu        sync.Mutex
	requests  []string
	dropFirst int
}

func newRecordingAPIServer(t *testing.T, ca envTestCA) *recordingAPIServer {
	t.Helper()
	s := &recordingAPIServer{}
	s.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.requests = append(s.requests, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization"))
		drop := len(s.requests) <= s.dropFirst
		s.mu.Unlock()
		if drop { // A loaded API server closes a connection without an answer.
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				_ = conn.Close()
			}
			return
		}
		_, _ = w.Write([]byte(`{"major":"1"}`))
	}))
	s.Config.ErrorLog = log.New(io.Discard, "", 0) // A client that refuses the certificate is a handshake error here, and a test expects it.
	s.TLS = &tls.Config{Certificates: []tls.Certificate{ca.leaf(t, "kubernetes.default.svc")}}
	s.StartTLS()
	t.Cleanup(s.Close)
	return s
}

// dropTheFirst makes the server close the connection of each of its first n requests without an answer.
func (s *recordingAPIServer) dropTheFirst(n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dropFirst = n
}

func (s *recordingAPIServer) seen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.requests...)
}

// A caller that can read no ConfigMap is identified by the root of the chain that the API server presented. That one
// request is sent by hand, so it has to be sent with the HTTP client of the connection's generation, which the
// generation's lifetime and credential tie to the connection, and never with a client that the environment builds from
// the generation's configuration (side_path_guard_test.go lists the file that sends it for that reason).
func TestTheClusterEnvironmentReadsTheTLSRootWithTheHTTPClientOfTheConnectionsGeneration(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")
	callerWhoCannotReadConfigMaps := func() *k8sfake.Clientset {
		kube := k8sfake.NewClientset(envKubeSystem("cluster-uid-A"), envRootCAConfigMap("default", ca.pem))
		envForbid(kube, "configmaps")
		return kube
	}

	t.Run("the request is the generation's own", func(t *testing.T) {
		server := newRecordingAPIServer(t, ca)
		config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{CAData: ca.pem}}
		trusting, err := rest.HTTPClientFor(config)
		require.NoError(t, err)
		generation := &clients.ClientSet{
			KubeClient: callerWhoCannotReadConfigMaps(), RESTConfig: config,
			HTTPClient: &http.Client{Transport: generationTransport{base: trusting.Transport}},
		}
		facts, err := nativeEnvironmentFacts(context.Background(), generation, nil, nil)
		require.NoError(t, err)
		require.Equal(t, []resourcev2.EnvironmentIdentity{envRoot(ca)}, facts, "a private CA and the in-cluster service name identify the cluster")
		require.Equal(t, []string{"GET /version Bearer leased-by-the-host"}, server.seen(),
			"one request, signed by the generation's transport: nothing built from its configuration sent it")
	})
	t.Run("a generation without an HTTP client reads nothing and builds none", func(t *testing.T) {
		server := newRecordingAPIServer(t, ca)
		config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{CAData: ca.pem}}
		generation := &clients.ClientSet{KubeClient: callerWhoCannotReadConfigMaps(), RESTConfig: config}
		facts, err := nativeEnvironmentFacts(context.Background(), generation, nil, nil)
		require.NoError(t, err)
		require.Empty(t, facts)
		require.Empty(t, server.seen(), "the configuration could build a client that trusts the CA, and the environment does not")
	})
}

// newTLSStart is the start of a connection of a caller who can read neither the kube-system namespace nor a ConfigMap, so
// that only the chain that the API server presents can identify its cluster. trusted is the CA that the generation's
// HTTP client trusts.
func newTLSStart(t *testing.T, trusted envTestCA, server *recordingAPIServer) *envFixture {
	t.Helper()
	kube := k8sfake.NewClientset(envKubeSystem("cluster-uid-A"))
	envForbid(kube, "namespaces")
	envForbid(kube, "configmaps")
	f := newEnvFixture(t, sdktypes.Connection{ID: "reads-nothing"}, kube)
	config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{CAData: trusted.pem}}
	trusting, err := rest.HTTPClientFor(config)
	require.NoError(t, err)
	f.client.RESTConfig = config
	f.client.HTTPClient = &http.Client{Transport: generationTransport{base: trusting.Transport}}
	return f
}

// The facts of the environment are read once, when the connection starts, and a refresh carries them forward, so a
// connection that lost its root to a failure that would have passed a moment later would never read it again. The
// request is therefore repeated like the other reads of the start, and one that stays transient fails the start with
// UNAVAILABLE, as the ConfigMap and the cluster property do. An answer that repeating cannot change still yields what it did.
func TestAConnectionDoesNotLoseTheTLSRootToATransientFailure(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")

	t.Run("a failure that stays is UNAVAILABLE, and the next start declares the root", func(t *testing.T) {
		recordRetries(t, 1)
		server := newRecordingAPIServer(t, ca)
		server.dropTheFirst(1)
		f := newTLSStart(t, ca, server)

		err := f.start()
		require.Error(t, err)
		require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "a connection dropped without an answer says nothing about the cluster")
		require.ErrorIs(t, err, io.EOF, "the cause stays inspectable")
		require.NotContains(t, f.provider.catalogs, f.connection.ID, "no catalog is installed without the root it could not read")

		require.NoError(t, f.start())
		require.Equal(t, []resourcev2.EnvironmentIdentity{envRoot(ca)}, f.environment())
		require.Len(t, server.seen(), 2, "the dropped request and the one that was answered")
	})
	t.Run("a failure that passes is absorbed like those of the other reads", func(t *testing.T) {
		retries := recordRetries(t, 3)
		server := newRecordingAPIServer(t, ca)
		server.dropTheFirst(1)
		f := newTLSStart(t, ca, server)

		require.NoError(t, f.start())
		require.Equal(t, 1, retries.count())
		require.Equal(t, []resourcev2.EnvironmentIdentity{envRoot(ca)}, f.environment())
		require.Len(t, server.seen(), 2)
	})
	t.Run("a chain that does not verify is an answer: no fingerprint, no error, no repeat", func(t *testing.T) {
		retries := recordRetries(t, 3)
		server := newRecordingAPIServer(t, ca)
		stranger := newEnvTestCA(t, "not-the-clusters-ca")
		f := newTLSStart(t, stranger, server)

		require.NoError(t, f.start())
		require.Nil(t, f.environment(), "an unidentified cluster gets no environment, and so no durable identity")
		require.Zero(t, retries.count())
		require.Empty(t, server.seen(), "the handshake fails before a request is sent")
	})
	t.Run("a canceled start is its own error and not a missing fingerprint", func(t *testing.T) {
		recordRetries(t, 3)
		server := newRecordingAPIServer(t, ca)
		f := newTLSStart(t, ca, server)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		root, err := nativeServerTLSRoot(ctx, f.client)
		require.ErrorIs(t, err, context.Canceled)
		require.Nil(t, root)
	})
}
