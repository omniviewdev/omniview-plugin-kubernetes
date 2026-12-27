package kubeauth

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"syscall"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// What the run of an action is told by the clients of a connection: a write counts as soon as it is handed out, and is
// taken back only where it provably never left.
func TestTheClientsTellARunOfItsWrites(t *testing.T) {
	const pods = "/api/v1/namespaces/ns/pods"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cut") == "" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
			_ = conn.Close()
		}
	}))
	defer server.Close()
	at, err := url.Parse(server.URL)
	require.NoError(t, err)
	plain := &http.Transport{}
	defer plain.CloseIdleConnections()
	noDial := &http.Transport{DialContext: (&net.Dialer{Control: func(string, string, syscall.RawConn) error { return syscall.ECONNREFUSED }}).DialContext}
	// A login helper asks for a token with a POST of its own, and is refused.
	noLogin := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		asked, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/token", strings.NewReader("{}"))
		if err != nil {
			return nil, err
		}
		answer, err := plain.RoundTrip(asked)
		if err != nil {
			return nil, err
		}
		_ = answer.Body.Close()
		return nil, tie.RefuseRequest(req, errors.New("no login"))
	})
	for _, c := range []struct {
		name, method, path, body string
		cut, gone                bool
		base                     http.RoundTripper
		refuse                   func() error
		sent                     bool
	}{
		{name: "a read", method: "GET", path: pods},
		{name: "a write", method: "PATCH", path: pods + "/a", body: "{}", sent: true},
		{name: "a write whose answer is cut", method: "PATCH", path: pods + "/a", body: "{}", cut: true, sent: true},
		{name: "a delete", method: "DELETE", path: pods + "/a", sent: true},
		{name: "a dry run", method: "PATCH", path: pods + "/a?dryRun=All", body: "{}"},
		{name: "a delete as a dry run", method: "DELETE", path: pods + "/a", body: `{"dryRun":["All"]}`},
		{name: "a question about rights", method: "POST", path: "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", body: "{}"},
		{name: "a question about another's rights", method: "POST", path: "/apis/authorization.k8s.io/v1/subjectaccessreviews", body: "{}"},
		{name: "a question about a token", method: "POST", path: "/apis/authentication.k8s.io/v1/tokenreviews", body: "{}"},
		{name: "exec", method: "POST", path: pods + "/a/exec", sent: true},
		{name: "exec by a read", method: "GET", path: pods + "/a/exec?command=rm", sent: true},
		{name: "attach", method: "POST", path: pods + "/a/attach", sent: true},
		{name: "port-forward", method: "POST", path: pods + "/a/portforward", sent: true},
		{name: "a proxy", method: "GET", path: "/api/v1/namespaces/ns/services/a/proxy/run", sent: true},
		{name: "a run that is over", method: "PATCH", path: pods + "/a", body: "{}", gone: true},
		{name: "a server that is not there", method: "PATCH", path: pods + "/a", body: "{}", base: noDial},
		{name: "a login that is refused", method: "PATCH", path: pods + "/a", body: "{}", base: noLogin},
		{name: "a guard that refuses", method: "PATCH", path: pods + "/a", body: "{}", refuse: func() error { return errors.New("another cluster") }},
	} {
		base := c.base
		if base == nil {
			base = plain
		}
		clients := map[string]http.RoundTripper{
			"finite": &resourceResponseTransport{base: base, apiServer: at, refuse: c.refuse}, "streaming": &seenTransport{base: base},
		}
		for client, transport := range clients {
			if client == "streaming" && (c.refuse != nil || strings.HasSuffix(c.path, "reviews")) {
				continue // It has no guard, and takes a review that Helm does not ask for a write.
			}
			t.Run(c.name+"/"+client, func(t *testing.T) {
				ctx, sent := writeoutcome.Watch(t.Context())
				ctx, cancel := context.WithCancel(ctx)
				defer cancel()
				if c.gone {
					cancel()
				}
				var body io.Reader
				if c.body != "" {
					body = strings.NewReader(c.body)
				}
				req, err := http.NewRequestWithContext(ctx, c.method, server.URL+c.path, body)
				require.NoError(t, err)
				if c.cut {
					req.Header.Set("Cut", "yes")
				}
				if answer, err := transport.RoundTrip(req); err == nil {
					_ = answer.Body.Close()
				}
				require.Equal(t, !c.sent, resourcev2.IsWriteRefused(sent.Prove(errors.New("away"), false)))
			})
		}
	}
}

// Every client of a connection tells the run: a client that did not would have a write told as never sent.
func TestEachClientOfAConnectionTellsTheRun(t *testing.T) {
	path, _ := writeLimitKubeconfig(t)
	clients, err := LoadResourceKubeClients(t.Context(), path, "limits")
	require.NoError(t, err)
	namespaces := schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}
	for name, write := range map[string]func(context.Context) error{
		"clientset": func(ctx context.Context) error {
			return clients.Clientset.CoreV1().Namespaces().Delete(ctx, "a", metav1.DeleteOptions{})
		},
		"dynamic": func(ctx context.Context) error {
			return clients.Dynamic.Resource(namespaces).Delete(ctx, "a", metav1.DeleteOptions{})
		},
		"metadata": func(ctx context.Context) error {
			return clients.Metadata.Resource(namespaces).Delete(ctx, "a", metav1.DeleteOptions{})
		},
		"streaming": func(ctx context.Context) error {
			return clients.StreamingClientset.CoreV1().Namespaces().Delete(ctx, "a", metav1.DeleteOptions{})
		},
		"the client that Helm gets": func(ctx context.Context) error {
			req, err := http.NewRequestWithContext(ctx, http.MethodDelete, clients.RestConfig.Host+"/api/v1/namespaces/a", nil)
			if err != nil {
				return err
			}
			answer, err := clients.StreamingHTTPClient.Do(req)
			if err != nil {
				return err
			}
			return answer.Body.Close()
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, sent := writeoutcome.Watch(t.Context())
			_, other := writeoutcome.Watch(t.Context())
			_ = write(ctx)
			require.False(t, resourcev2.IsWriteRefused(sent.Prove(errors.New("away"), false)))
			require.True(t, resourcev2.IsWriteRefused(other.Prove(errors.New("away"), false)), "it is told of this run alone")
		})
	}
}

// The first try finds no server and the second one does: one of them left.
func TestAWriteThatIsTriedAgainIsCountedEachTime(t *testing.T) {
	tries := 0
	base := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if tries++; tries == 1 {
			return nil, tie.RefuseRequest(req, errors.New("no login yet"))
		}
		return nil, io.ErrUnexpectedEOF
	})
	ctx, sent := writeoutcome.Watch(t.Context())
	for range 2 {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://cluster/api/v1/namespaces", strings.NewReader("{}"))
		require.NoError(t, err)
		answer, err := (&seenTransport{base: base}).RoundTrip(req)
		if err == nil {
			_ = answer.Body.Close()
		}
		require.Error(t, err)
	}
	require.False(t, resourcev2.IsWriteRefused(sent.Prove(errors.New("away"), false)))
}

// A write whose run is known by another context, as Helm's are, counts for that run alone: another run keeps its proof.
func TestAWriteOfAKnownRunTakesNothingFromAnother(t *testing.T) {
	run, writes := writeoutcome.Watch(t.Context())
	_, other := writeoutcome.Watch(t.Context())
	base := roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF })
	req, err := http.NewRequestWithContext(writeoutcome.Join(context.Background(), run), http.MethodPost, "http://cluster/api/v1/namespaces", strings.NewReader("{}"))
	require.NoError(t, err)
	answer, err := (&seenTransport{base: base}).RoundTrip(req)
	if err == nil {
		_ = answer.Body.Close()
	}
	require.Error(t, err)
	require.False(t, resourcev2.IsWriteRefused(writes.Prove(errors.New("away"), false)))
	require.True(t, resourcev2.IsWriteRefused(other.Prove(errors.New("away"), false)))
}

// A write that a closed gate holds back never left, by whatever client it was to go.
func TestAWriteThatTheLoginGateRefusesWasNotSent(t *testing.T) {
	for name, close := range map[string]func(*signedIn){
		"a login that the cluster refuses": func(s *signedIn) { s.takes.Store("another") },
		"a login program that fails":       func(s *signedIn) { s.program(t, "exit 1") },
	} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			close(server)
			c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
			require.Error(t, list(t.Context(), c.pages.Clientset))
			by := func(client *http.Client) func(context.Context) error {
				return func(ctx context.Context) error {
					req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/api/v1/namespaces", strings.NewReader("{}"))
					if err != nil {
						return err
					}
					answer, err := client.Do(req)
					if err == nil {
						_ = answer.Body.Close()
					}
					return err
				}
			}
			for client, write := range map[string]func(context.Context) error{
				"clientset": func(ctx context.Context) error {
					return c.pages.Clientset.CoreV1().Namespaces().Delete(ctx, "a", metav1.DeleteOptions{})
				},
				"finite":    by(c.pages.HTTPClient),
				"streaming": by(c.pages.StreamingHTTPClient),
			} {
				asked := server.asked.Load()
				ctx, sent := writeoutcome.Watch(t.Context())
				err := write(ctx)
				require.Error(t, err, client)
				require.Equal(t, asked, server.asked.Load(), "%s: a closed gate sends nothing", client)
				require.True(t, resourcev2.IsWriteRefused(sent.Prove(err, false)), "%s: %v", client, err)
			}
		})
	}
}
