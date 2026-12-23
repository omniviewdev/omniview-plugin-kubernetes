package kubeauth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

var errWrapped = errors.New("the wrapper refused the request")

// gateOf is a request wrapper that counts the requests that go through it and refuses them all once it is closed.
type gateOf struct {
	closed atomic.Bool
	passed atomic.Int32
}

func (g *gateOf) wrap(base http.RoundTripper) http.RoundTripper {
	return roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		if g.closed.Load() {
			return nil, errWrapped
		}
		g.passed.Add(1)
		return base.RoundTrip(req)
	})
}

// A wrapper that the build is given (WithRequestWrap) is in what every client of the bundle sends and in the configuration that the
// executors are made from, for each way the clients authenticate: the clients of EKS are built from a private HTTP client and ignore the
// wrappers of the configuration, so the wrapper has to be put on that client as well.
func TestTheRequestWrapOfABuildIsInEveryClientOfTheBundleWhateverTheAuthentication(t *testing.T) {
	for name, kubeconfig := range map[string]func(*testing.T, *httptest.Server) string{
		"token": func(t *testing.T, server *httptest.Server) string {
			return writeTLSKubeconfig(t, server, map[string]*clientcmdapi.AuthInfo{"user": {Token: "file-token"}}, "user")
		},
		"EKS (aws exec)": writeEKSKubeconfig,
	} {
		t.Run(name, func(t *testing.T) {
			useSyntheticAWSCredentials(t)
			failIfAWSCLIRuns(t)
			var hits atomic.Int32
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/version":
					_, _ = w.Write([]byte(`{"major":"1","minor":"37"}`))
				default:
					_, _ = w.Write([]byte(`{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[]}`))
				}
			}))
			defer server.Close()
			path := kubeconfig(t, server)
			gate := &gateOf{}

			bundle, err := LoadKubeClients(WithRequestWrap(context.Background(), gate.wrap), path, "test-context")
			require.NoError(t, err)

			clients := map[string]func() error{
				"clientset": func() error {
					_, err := bundle.Clientset.CoreV1().Pods("ns").List(context.Background(), metav1.ListOptions{})
					return err
				},
				"discovery": func() error { _, err := bundle.Discovery.ServerVersion(); return err },
				"dynamic": func() error {
					_, err := bundle.Dynamic.Resource(schema.GroupVersionResource{Version: "v1", Resource: "pods"}).Namespace("ns").List(context.Background(), metav1.ListOptions{})
					return err
				},
				"a client made from the configuration": func() error {
					client, err := rest.HTTPClientFor(bundle.RestConfig)
					if err != nil {
						return err
					}
					response, err := client.Get(server.URL + "/version")
					if err == nil {
						_ = response.Body.Close()
					}
					return err
				},
			}
			for which, send := range clients {
				require.NoError(t, send(), which)
			}
			sent := hits.Load()
			require.EqualValues(t, len(clients), gate.passed.Load(), "every client sends its requests through the wrapper")

			gate.closed.Store(true)
			for which, send := range clients {
				err := send()
				require.Error(t, err, which)
				assert.ErrorIs(t, err, errWrapped, which)
			}
			assert.Equal(t, sent, hits.Load(), "nothing reached the server once the wrapper refused")
		})
	}
}

func TestABuildWithNoRequestWrapIsAsItAlwaysWas(t *testing.T) {
	assert.Nil(t, requestWrap(context.Background()))
	var none context.Context
	assert.Nil(t, WithRequestWrap(none, nil), "a build with no context still reports it itself")
	called := false
	ctx := WithRequestWrap(context.Background(), func(rt http.RoundTripper) http.RoundTripper { called = true; return rt })
	require.NotNil(t, requestWrap(ctx))
	requestWrap(ctx)(nil)
	assert.True(t, called)
}
