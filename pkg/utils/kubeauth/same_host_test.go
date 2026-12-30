package kubeauth

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// sends are a read, a watch, a followed log and a write of each client of a bundle, and of one that is made of its configuration.
func sends(t *testing.T, bundle *KubeClientBundle, server string) map[string]func(context.Context) error {
	t.Helper()
	pods := schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	out := map[string]func(context.Context) error{
		"discovery": func(context.Context) error { _, err := bundle.Discovery.ServerVersion(); return err },
		"dynamic": func(ctx context.Context) error {
			_, err := bundle.Dynamic.Resource(pods).Namespace("ns").List(ctx, metav1.ListOptions{})
			return err
		},
	}
	of := func(name string, client kubernetes.Interface) {
		out[name+" list"] = func(ctx context.Context) error {
			_, err := client.CoreV1().Pods("ns").List(ctx, metav1.ListOptions{})
			return err
		}
		out[name+" watch"] = func(ctx context.Context) error {
			stream, err := client.CoreV1().Pods("ns").Watch(ctx, metav1.ListOptions{})
			if err == nil {
				stream.Stop()
			}
			return err
		}
		out[name+" log"] = func(ctx context.Context) error {
			stream, err := client.CoreV1().Pods("ns").GetLogs("p", &corev1.PodLogOptions{Follow: true}).Stream(ctx)
			if err == nil {
				_ = stream.Close()
			}
			return err
		}
		out[name+" create"] = func(ctx context.Context) error {
			_, err := client.CoreV1().Pods("ns").Create(ctx, &corev1.Pod{}, metav1.CreateOptions{})
			return err
		}
	}
	get := func(name string, client *http.Client) {
		out[name] = func(ctx context.Context) error {
			request, err := http.NewRequestWithContext(ctx, http.MethodGet, server+"/version", nil)
			if err != nil {
				return err
			}
			response, err := client.Do(request)
			if err == nil {
				_ = response.Body.Close()
			}
			return err
		}
	}
	of("clientset", bundle.Clientset)
	if bundle.StreamingClientset != nil {
		of("streaming clientset", bundle.StreamingClientset)
		get("HTTP client", bundle.HTTPClient)
		get("streaming HTTP client", bundle.StreamingHTTPClient)
		out["metadata"] = func(ctx context.Context) error {
			_, err := bundle.Metadata.Resource(pods).Namespace("ns").List(ctx, metav1.ListOptions{})
			return err
		}
		return out
	}
	made, err := kubernetes.NewForConfig(bundle.RestConfig)
	require.NoError(t, err)
	of("made of the configuration", made)
	return out
}

func impersonating(t *testing.T, path string) string {
	t.Helper()
	config, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	for _, user := range config.AuthInfos {
		user.Impersonate = "somebody-else"
	}
	out := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, out))
	return out
}

func TestAConnectionFollowsNoRedirectToAnotherHost(t *testing.T) {
	cert, key := certificate(t, "somebody")
	user := func(user *clientcmdapi.AuthInfo) func(*testing.T, *httptest.Server) string {
		return func(t *testing.T, server *httptest.Server) string {
			return writeTLSKubeconfig(t, server, map[string]*clientcmdapi.AuthInfo{"user": user}, "user")
		}
	}
	answer, err := json.Marshal(map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "kind": "ExecCredential", "status": map[string]any{"token": "t"}})
	require.NoError(t, err)
	signIns := map[string]func(*testing.T, *httptest.Server) string{
		"token":       user(&clientcmdapi.AuthInfo{Token: "file-token"}),
		"certificate": user(&clientcmdapi.AuthInfo{ClientCertificateData: []byte(cert), ClientKeyData: []byte(key)}),
		"impersonation": func(t *testing.T, server *httptest.Server) string {
			return impersonating(t, user(&clientcmdapi.AuthInfo{Token: "file-token"})(t, server))
		},
		"EKS": writeEKSKubeconfig,
		// The user of the kubeconfig is not read: what is leased signs in (boundAuthStrategy).
		"leased": user(&clientcmdapi.AuthInfo{Token: "file-token"}),
	}
	if runtime.GOOS != "windows" {
		signIns["a program"] = user(&clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1", Command: "/bin/echo", Args: []string{string(answer)}, InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
		}})
	}
	loaders := map[string]func(context.Context, string, string) (*KubeClientBundle, error){"plain": LoadKubeClients, "resource": LoadResourceKubeClients}
	for name, kubeconfig := range signIns {
		for loader, load := range loaders {
			if name == "leased" && loader == "plain" {
				continue // Only the resource clients are built for a leased sign-in.
			}
			t.Run(name+"/"+loader, func(t *testing.T) {
				useSyntheticAWSCredentials(t)
				failIfAWSCLIRuns(t)
				var connections atomic.Int32
				elsewhere := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "{}") }))
				elsewhere.TLS = &tls.Config{ClientAuth: tls.RequestClientCert, GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
					connections.Add(1)
					return nil, nil
				}}
				elsewhere.StartTLS()
				defer elsewhere.Close()
				var status atomic.Int32
				server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					http.Redirect(w, r, elsewhere.URL+r.URL.RequestURI(), int(status.Load()))
				}))
				defer server.Close()
				path, ctx := kubeconfig(t, server), t.Context()
				if name == "leased" {
					noProxyEnvironment(t)
					ctx = WithBoundAuth(ctx, NewBoundEndpoint(path, "test-context"), leased)
				}
				bundle, err := load(ctx, path, "test-context")
				require.NoError(t, err)

				for _, code := range []int{http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
					status.Store(int32(code))
					for what, send := range sends(t, bundle, server.URL) {
						ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
						require.Error(t, send(ctx), "%s, %d", what, code)
						require.NoError(t, ctx.Err(), "%s, %d", what, code)
						cancel()
						require.Zero(t, connections.Swap(0), "%s, %d: the redirect was followed", what, code)
					}
				}
			})
		}
	}
}

// What client-go does with a redirect within the host of the cluster stays: a read, a watch and a followed log go where it says.
func TestARedirectWithinTheHostIsFollowedAsBefore(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/moved") {
			http.Redirect(w, r, "/moved"+r.URL.RequestURI(), http.StatusFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer file-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/version") {
			_, _ = io.WriteString(w, `{"major":"1","minor":"37"}`)
			return
		}
		_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[]}`)
	}))
	defer server.Close()
	path := writeTLSKubeconfig(t, server, map[string]*clientcmdapi.AuthInfo{"user": {Token: "file-token"}}, "user")
	for loader, load := range map[string]func(context.Context, string, string) (*KubeClientBundle, error){"plain": LoadKubeClients, "resource": LoadResourceKubeClients} {
		bundle, err := load(t.Context(), path, "test-context")
		require.NoError(t, err)
		for what, send := range sends(t, bundle, server.URL) {
			if strings.HasSuffix(what, " create") {
				continue // net/http makes a GET of it, which is no write.
			}
			require.NoError(t, send(t.Context()), "%s, %s", loader, what)
		}
	}
}

func TestSameHost(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		want     bool
	}{
		{"https://cluster.test/a", "https://cluster.test/b", true},
		{"https://cluster.test/a", "https://CLUSTER.test:443/b", true},
		{"http://cluster.test:80/a", "http://cluster.test/b", true},
		{"https://cluster.test/a", "https://cluster.test:6443/a", false},
		{"https://cluster.test/a", "http://cluster.test/a", false},
		{"http://cluster.test/a", "https://cluster.test/a", false},
		{"https://cluster.test:6443/a", "http://cluster.test:6443/a", false},
		{"https://cluster.test/a", "https://cluster.test.elsewhere.test/a", false},
	} {
		from, err := http.NewRequest(http.MethodGet, tc.from, nil)
		require.NoError(t, err)
		to, err := http.NewRequest(http.MethodGet, tc.to, nil)
		require.NoError(t, err)
		require.Equal(t, tc.want, origin(from.URL) == origin(to.URL), "%s to %s", tc.from, tc.to)
	}
}
