package resourcers

import (
	"context"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	kubecommand "k8s.io/apimachinery/pkg/util/remotecommand"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

// leasedHold is the hold of a generation that signs in with a credential that the host leases to it. The test drops the credential.
type leasedHold struct {
	mu   sync.Mutex
	ends []context.CancelFunc
}

func (h *leasedHold) Close() error { return nil }
func (h *leasedHold) Bound() bool  { return true }

func (h *leasedHold) Scope(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	h.mu.Lock()
	h.ends = append(h.ends, cancel)
	h.mu.Unlock()
	return ctx, cancel
}

// drop is what the host does when it withdraws the credential: whatever was opened under it ends.
func (h *leasedHold) drop() {
	h.mu.Lock()
	ends := append([]context.CancelFunc(nil), h.ends...)
	h.mu.Unlock()
	for _, end := range ends {
		end()
	}
}

func awaitEvent(t *testing.T, event <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-event:
	case <-time.After(30 * time.Second):
		t.Fatal(what)
	}
}

const podExecTestToken = "private-exec-credential"

func newPodExecHTTPClient(t *testing.T, exec http.HandlerFunc, hold clients.CredentialHold) *clients.ClientSet {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/namespaces/default/pods/web", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web","namespace":"default"},"spec":{"containers":[{"name":"app","image":"app"}]}}`)
	})
	mux.HandleFunc("/api/v1/namespaces/default/pods/web/exec", exec)
	server := httptest.NewTLSServer(mux)
	t.Cleanup(server.Close)
	config := &rest.Config{
		Host:            server.URL,
		BearerToken:     podExecTestToken,
		TLSClientConfig: rest.TLSClientConfig{CAData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})},
	}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	return &clients.ClientSet{Clientset: kube, KubeClient: kube, RESTConfig: config, Credential: hold}
}

// Neither a pending upgrade nor an established exec stream outlives the credential.
func TestAnExecActionEndsWithTheCredentialTheGenerationSignsInWith(t *testing.T) {
	for _, stage := range []string{"before upgrade", "after upgrade"} {
		t.Run(stage, func(t *testing.T) {
			opened, ended := make(chan struct{}), make(chan struct{})
			var openOnce, endOnce sync.Once
			hold := &leasedHold{}
			t.Cleanup(hold.drop)
			client := newPodExecHTTPClient(t, func(w http.ResponseWriter, r *http.Request) {
				defer endOnce.Do(func() { close(ended) })
				if stage == "before upgrade" {
					openOnce.Do(func() { close(opened) })
					select {
					case <-r.Context().Done():
					case <-t.Context().Done():
					}
					return
				}
				if _, err := httpstream.Handshake(r, w, []string{kubecommand.StreamProtocolV4Name}); err != nil {
					t.Errorf("negotiate the exec stream: %v", err)
					return
				}
				conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(httpstream.Stream, <-chan struct{}) error {
					openOnce.Do(func() { close(opened) })
					return nil
				})
				if conn == nil {
					t.Error("open the exec stream")
					return
				}
				defer func() { _ = conn.Close() }()
				select {
				case <-conn.CloseChan():
				case <-t.Context().Done():
				}
			}, hold)
			request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"sleep", "60"}, "timeoutSeconds": int64(podExecMaxTimeoutSeconds)})
			request.Reference.Address.Type = "k8s:/pods"
			done := make(chan error, 1)
			go func() {
				_, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), client, request)
				done <- err
			}()
			awaitEvent(t, opened, "the exec session did not open")

			hold.drop()

			select {
			case err := <-done:
				require.ErrorIs(t, err, context.Canceled)
				var opErr *resource.ResourceOperationError
				require.NotErrorAs(t, err, &opErr, "the exec was not refused")
			case <-time.After(30 * time.Second):
				t.Fatal("the command is still running after the credential was dropped")
			}
			awaitEvent(t, ended, "the server did not see the exec connection go")
		})
	}
}
