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
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/streaming/pkg/httpstream/wsstream"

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

// The command of an exec action runs over an upgraded connection that belongs to its executor, and that ends only with the context of the
// stream: so it ends with the credential that the generation signs in with, and not at the end of the time it was allowed.
func TestAnExecActionEndsWithTheCredentialTheGenerationSignsInWith(t *testing.T) {
	opened, ended := make(chan struct{}), make(chan struct{})
	var openOnce, endOnce sync.Once
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/namespaces/default/pods/web", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web","namespace":"default"},"spec":{"containers":[{"name":"app","image":"app"}]}}`)
	})
	mux.HandleFunc("/api/v1/namespaces/default/pods/web/exec", func(w http.ResponseWriter, r *http.Request) {
		conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
			wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
		}}})
		_, streams, err := conn.Open(w, r)
		if err != nil {
			t.Errorf("open the exec streams: %v", err)
			return
		}
		defer func() {
			_ = conn.Close()
			endOnce.Do(func() { close(ended) })
		}()
		openOnce.Do(func() { close(opened) })
		_, _ = io.ReadAll(streams[0]) // Until the client goes.
	})
	server := httptest.NewTLSServer(mux)
	t.Cleanup(server.Close)
	config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{CAData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	hold := &leasedHold{}
	client := &clients.ClientSet{Clientset: kube, KubeClient: kube, RESTConfig: config, Credential: hold}
	request := workloadActionRequest("exec", "web", "default", map[string]interface{}{"command": []any{"sleep", "60"}, "timeoutSeconds": int64(podExecMaxTimeoutSeconds)})
	request.Reference.Address.Type = "k8s:/pods"
	done := make(chan error, 1)
	go func() {
		_, execErr := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), client, request)
		done <- execErr
	}()
	awaitEvent(t, opened, "the exec session did not open")

	hold.drop()

	select {
	case execErr := <-done:
		require.Error(t, execErr, "the action ended with the credential, and not with a result")
		var opErr *resource.ResourceOperationError
		require.NotErrorAs(t, execErr, &opErr, "and it was not refused")
	case <-time.After(30 * time.Second):
		t.Fatal("the command is still running after the credential was dropped")
	}
	awaitEvent(t, ended, "the server did not see the exec connection go")
}
