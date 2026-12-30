package resource

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

type failingTransport struct{ err error }

func (f failingTransport) RoundTrip(*http.Request) (*http.Response, error) { return nil, f.err }

// requestError is what a request to config fails with.
func requestError(t *testing.T, config *rest.Config) error {
	t.Helper()
	_, err := discovery.NewDiscoveryClientForConfigOrDie(config).ServerGroups()
	require.Error(t, err)
	return err
}

// failures are the ways a connection gets no client, each as the request to it fails.
func failures(t *testing.T) map[string]*rest.Config {
	t.Helper()
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "broken", http.StatusInternalServerError) }))
	t.Cleanup(failing.Close)
	limiting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "slow down", http.StatusTooManyRequests) }))
	t.Cleanup(limiting.Close)
	untrusted := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(untrusted.Close)
	// A server that wants a client certificate that is not offered says so with a TLS alert.
	certified := httptest.NewUnstartedServer(http.NotFoundHandler())
	certified.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	certified.StartTLS()
	t.Cleanup(certified.Close)
	failWith := func(err error) *rest.Config {
		return &rest.Config{Host: "http://cluster.invalid", Transport: failingTransport{err}}
	}
	timedOut := &net.OpError{Op: "dial", Net: "tcp", Err: os.ErrDeadlineExceeded}
	return map[string]*rest.Config{
		"refused":       {Host: "http://127.0.0.1:1"},
		"unknown host":  failWith(&net.OpError{Op: "dial", Net: "tcp", Err: &net.DNSError{Err: "no such host", Name: "cluster.invalid", IsNotFound: true}}),
		"silent":        failWith(timedOut),
		"answers 500":   {Host: failing.URL},
		"answers 429":   {Host: limiting.URL},
		"untrusted":     {Host: untrusted.URL},
		"TLS alert":     {Host: certified.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}},
		"EKS token":     failWith(fmt.Errorf("failed to generate EKS token: %w", timedOut)),
		"no credential": failWith(resourcev2.NewError("UNAUTHORIZED", "The credential of this connection is not available.")),
	}
}

// A check says a cluster is silent where it gave no answer, refused the connection, or said that it cannot serve now (429, 5xx: an API server that restarts behind a load
// balancer), by the codes TIMEOUT and UNAVAILABLE, which the host reads: the rows that were read stay. A fault of the login asks the person to sign in, a certificate is an
// error of its own code, and everything the server answered keeps its own words.
func TestACheckSaysWhatFailed(t *testing.T) {
	want := map[string]struct {
		status types.ConnectionStatusCode
		said   string
	}{
		"refused":       {types.ConnectionStatusUnavailable, "Connection Refused"},
		// A lookup that fails is what Wi-Fi or a VPN that is off looks like: no answer, and nothing that was not found.
		"unknown host":  {types.ConnectionStatusUnavailable, "Host lookup failed."},
		"silent":        {types.ConnectionStatusTimeout, "dead-east does not answer."},
		"answers 500":   {types.ConnectionStatusUnavailable, "The server answered with status 500."},
		"answers 429":   {types.ConnectionStatusUnavailable, "The server answered with status 429."},
		"TLS alert":     {types.ConnectionStatusUnauthorized, "The connection needs you to sign in."},
		"EKS token":     {types.ConnectionStatusUnauthorized, "The connection needs you to sign in."},
		"no credential": {types.ConnectionStatusUnauthorized, "The connection needs you to sign in."},
	}
	for name, config := range failures(t) {
		t.Run(name, func(t *testing.T) {
			client := &clients.ClientSet{DiscoveryClient: discovery.NewDiscoveryClientForConfigOrDie(config), DynamicClient: dynamic.NewForConfigOrDie(config)}

			status, err := (&kubeConnectionProvider{}).CheckConnection(context.Background(), &types.Connection{ID: "id", Name: "dead-east"}, client)

			if name == "untrusted" {
				var failed *resourcev2.ResourceOperationError
				require.ErrorAs(t, err, &failed)
				assert.Equal(t, "CERTIFICATE_ERROR", failed.Code)
				assert.Equal(t, "Certificate signed by unknown authority.", failed.Message)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, want[name].status, status.Status)
			assert.Equal(t, want[name].said, status.Error)
		})
	}
}

// The sentence is all that a person reads of it, from http to https too.
func TestACheckSaysThatARedirectIsNotFollowed(t *testing.T) {
	final := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(final.Close)
	redirecting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, final.URL+r.URL.RequestURI(), http.StatusMovedPermanently)
	}))
	t.Cleanup(redirecting.Close)
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: redirecting.URL}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster"}
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	bundle, err := kubeauth.LoadResourceKubeClients(t.Context(), path, "context")
	require.NoError(t, err)
	client := &clients.ClientSet{DiscoveryClient: bundle.Discovery, DynamicClient: bundle.Dynamic}

	status, err := (&kubeConnectionProvider{}).CheckConnection(t.Context(), &types.Connection{ID: "id", Name: "moved-east"}, client)

	require.NoError(t, err)
	assert.Equal(t, types.ConnectionStatusError, status.Status)
	const said = "The cluster redirects to another address, which is not followed. Check the server address in the kubeconfig."
	assert.Equal(t, said, status.Error)
	assert.Equal(t, said, status.Details)
}

// An API server that limits requests says when to ask again, and client-go would ask until the check's time is over: the check asks once, and says the status.
func TestARateLimitedCheckSaysSoAtOnce(t *testing.T) {
	var asked atomic.Int32
	limiting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "slow down", http.StatusTooManyRequests)
	}))
	t.Cleanup(limiting.Close)
	config := &rest.Config{Host: limiting.URL}
	client := &clients.ClientSet{DiscoveryClient: discovery.NewDiscoveryClientForConfigOrDie(config), DynamicClient: dynamic.NewForConfigOrDie(config)}

	status, err := (&kubeConnectionProvider{}).CheckConnection(context.Background(), &types.Connection{ID: "id", Name: "dead-east"}, client)

	require.NoError(t, err)
	assert.Equal(t, types.ConnectionStatusUnavailable, status.Status)
	assert.Equal(t, "The server answered with status 429.", status.Error)
	assert.EqualValues(t, 1, asked.Load())
}

// A start that fails says no words of its own but those of its error: the host shows them for a network failure, and reads the class by the code.
func TestAFailedStartKeepsItsReason(t *testing.T) {
	want := map[string]struct{ code, said string }{
		"refused":       {"CONNECTION_ERROR", "Connection refused."},
		"unknown host":  {"CONNECTION_ERROR", "Host lookup failed."},
		"silent":        {"TIMEOUT", "Timed out."},
		"TLS alert":     {"UNAUTHORIZED", "The connection needs you to sign in."},
		"EKS token":     {"UNAUTHORIZED", "The connection needs you to sign in."},
		"no credential": {"UNAUTHORIZED", "The connection needs you to sign in."},
	}
	for name, config := range failures(t) {
		t.Run(name, func(t *testing.T) {
			failed := requestError(t, config)

			got := startFault(failed)

			require.ErrorIs(t, got, failed)
			expected, worded := want[name]
			if !worded { // the server answered, or its certificate was refused: the error says it itself
				assert.Equal(t, failed, got)
				return
			}
			var said *resourcev2.ResourceOperationError
			require.True(t, errors.As(got, &said))
			assert.Equal(t, expected.code, said.Code)
			assert.Equal(t, expected.said, said.Message)
		})
	}
}
