package resource

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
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
	mu       sync.Mutex
	requests []string
}

func newRecordingAPIServer(t *testing.T, ca envTestCA) *recordingAPIServer {
	t.Helper()
	s := &recordingAPIServer{}
	s.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.requests = append(s.requests, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization"))
		s.mu.Unlock()
		_, _ = w.Write([]byte(`{"major":"1"}`))
	}))
	s.TLS = &tls.Config{Certificates: []tls.Certificate{ca.leaf(t, "kubernetes.default.svc")}}
	s.StartTLS()
	t.Cleanup(s.Close)
	return s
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
