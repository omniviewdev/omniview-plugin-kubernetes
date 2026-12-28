package kubeauth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	metricsclientset "k8s.io/metrics/pkg/client/clientset/versioned"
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

// A wrapper that the build is given (WithRequestWrap) is in what every client of the bundle sends and in the configuration that the executors are made from, for
// each way the clients authenticate: some of them are built over an HTTP client of their own and ignore the wrappers of the configuration. The clients are read
// off the bundle, so one that is added to it has to be asked here too.
func TestTheRequestWrapOfABuildIsInEveryClientOfTheBundleWhateverTheAuthentication(t *testing.T) {
	cert, key := certificate(t, "somebody")
	program := func(status map[string]any) *clientcmdapi.AuthInfo {
		answer, err := json.Marshal(map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "kind": "ExecCredential", "status": status})
		require.NoError(t, err)
		return &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: "/bin/echo", Args: []string{string(answer)}, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}}
	}
	user := func(user *clientcmdapi.AuthInfo) func(*testing.T, *httptest.Server) string {
		return func(t *testing.T, server *httptest.Server) string {
			return writeTLSKubeconfig(t, server, map[string]*clientcmdapi.AuthInfo{"user": user}, "user")
		}
	}
	for name, kubeconfig := range map[string]func(*testing.T, *httptest.Server) string{
		"nobody":                       user(&clientcmdapi.AuthInfo{}),
		"token":                        user(&clientcmdapi.AuthInfo{Token: "file-token"}),
		"password":                     user(&clientcmdapi.AuthInfo{Username: "one", Password: "two"}),
		"certificate":                  user(&clientcmdapi.AuthInfo{ClientCertificateData: []byte(cert), ClientKeyData: []byte(key)}),
		"a program with a token":       user(program(map[string]any{"token": "t"})),
		"a program with a certificate": user(program(map[string]any{"clientCertificateData": cert, "clientKeyData": key})),
		"EKS (aws exec)":               writeEKSKubeconfig,
	} {
		t.Run(name, func(t *testing.T) {
			if runtime.GOOS == "windows" && strings.HasPrefix(name, "a program") {
				t.Skip("the login program is /bin/echo")
			}
			useSyntheticAWSCredentials(t)
			failIfAWSCLIRuns(t)
			var hits atomic.Int32
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/version":
					_, _ = w.Write([]byte(`{"major":"1","minor":"37"}`))
				case "/apis/metrics.k8s.io/v1beta1/namespaces/ns/pods":
					_, _ = w.Write([]byte(`{"kind":"PodMetricsList","apiVersion":"metrics.k8s.io/v1beta1","metadata":{},"items":[]}`))
				default:
					_, _ = w.Write([]byte(`{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[]}`))
				}
			}))
			defer server.Close()
			path := kubeconfig(t, server)
			gate := &gateOf{}

			bundle, err := LoadKubeClients(WithRequestWrap(context.Background(), gate.wrap), path, "test-context")
			require.NoError(t, err)

			pods := schema.GroupVersionResource{Version: "v1", Resource: "pods"}
			ofField := map[string]map[string]func() error{
				"Clientset": {
					"list": func() error {
						_, err := bundle.Clientset.CoreV1().Pods("ns").List(context.Background(), metav1.ListOptions{})
						return err
					},
					"watch": func() error {
						stream, err := bundle.Clientset.CoreV1().Pods("ns").Watch(context.Background(), metav1.ListOptions{})
						if err == nil {
							stream.Stop()
						}
						return err
					},
				},
				"Discovery": {"version": func() error { _, err := bundle.Discovery.ServerVersion(); return err }},
				"Dynamic": {"list": func() error {
					_, err := bundle.Dynamic.Resource(pods).Namespace("ns").List(context.Background(), metav1.ListOptions{})
					return err
				}},
				"RestConfig": {
					"an HTTP client": func() error {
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
					"a clientset": func() error {
						clientset, err := kubernetes.NewForConfig(bundle.RestConfig)
						if err != nil {
							return err
						}
						_, err = clientset.CoreV1().Pods("ns").List(context.Background(), metav1.ListOptions{})
						return err
					},
					"a metrics client": func() error {
						clientset, err := metricsclientset.NewForConfig(bundle.RestConfig)
						if err != nil {
							return err
						}
						_, err = clientset.MetricsV1beta1().PodMetricses("ns").List(context.Background(), metav1.ListOptions{})
						return err
					},
				},
			}
			clients := map[string]func() error{}
			fields := reflect.ValueOf(*bundle)
			for i := range fields.NumField() {
				field := fields.Type().Field(i).Name
				if fields.Field(i).IsZero() {
					continue
				}
				require.NotEmpty(t, ofField[field], "%s is new in the bundle: say how it sends, so that its tie is tested", field)
				for what, send := range ofField[field] {
					clients[field+", "+what] = send
				}
			}
			require.GreaterOrEqual(t, len(clients), 7)
			for which, send := range clients {
				before := gate.passed.Load()
				require.NoError(t, send(), which)
				require.Equal(t, before+1, gate.passed.Load(), "%s sends its request through the wrapper", which)
			}
			sent := hits.Load()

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
