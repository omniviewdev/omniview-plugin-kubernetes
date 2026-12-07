package resourcers

import (
	"context"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// anyGate admits every connection.
type anyGate struct{}

func (anyGate) AdmitFileIdentity(string) (uint64, error) { return 0, nil }

// scopeOf is a hold whose scope is, or is not, marked as tied to its connection.
type scopeOf struct {
	leasedHold
	marked bool
}

func (h *scopeOf) Scope(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := h.leasedHold.Scope(parent)
	if h.marked {
		ctx = tie.Mark(ctx, tie.Session{Connection: "connection"})
	}
	return ctx, cancel
}

// The command of an exec action opens an upgraded stream, which the plugin opens only for a context that is tied to the identity of its
// connection: the scope that the generation's hold gives it. A hold that gives another context gets the action refused before anything is sent.
func TestAnExecActionOpensItsStreamOnlyInTheScopeThatTheGenerationGives(t *testing.T) {
	var execs atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/namespaces/default/pods/web", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web","namespace":"default"},"spec":{"containers":[{"name":"app","image":"app"}]}}`)
	})
	mux.HandleFunc("/api/v1/namespaces/default/pods/web/exec", func(w http.ResponseWriter, _ *http.Request) {
		execs.Add(1)
		http.Error(w, "no upgrade here", http.StatusBadRequest)
	})
	server := httptest.NewTLSServer(mux)
	t.Cleanup(server.Close)
	utils.SetFileIdentityGate(anyGate{})
	t.Cleanup(func() { utils.SetFileIdentityGate(nil) })
	config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{CAData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	run := func(hold clients.CredentialHold) error {
		client := &clients.ClientSet{Clientset: kube, KubeClient: kube, RESTConfig: config, Credential: hold}
		request := workloadActionRequest("exec", "web", "default", map[string]interface{}{"command": []any{"true"}, "timeoutSeconds": int64(5)})
		request.Reference.Address.Type = "k8s:/pods"
		_, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), client, request)
		return err
	}

	err = run(&scopeOf{marked: false})
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resource.ErrorCode(err))
	assert.Zero(t, execs.Load(), "nothing was sent")

	_ = run(&scopeOf{marked: true}) // the server does not upgrade: what matters is that the request was made
	assert.NotZero(t, execs.Load(), "in the scope that the generation gives, the stream is opened")
}
