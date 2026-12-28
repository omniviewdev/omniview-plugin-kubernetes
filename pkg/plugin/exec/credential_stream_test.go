package exec

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// scopedHold is a hold on a credential whose drop the test makes by hand: the scope that a stream is given ends when it does.
type scopedHold struct {
	scopes atomic.Int32
	drop   atomic.Pointer[context.CancelFunc]
}

func (*scopedHold) Close() error { return nil }
func (*scopedHold) Bound() bool  { return true }

func (h *scopedHold) Scope(ctx context.Context) (context.Context, context.CancelFunc) {
	h.scopes.Add(1)
	scoped, cancel := context.WithCancel(ctx)
	h.drop.Store(&cancel)
	return scoped, cancel
}

// idleTerminal is a terminal whose other end stays open and says nothing until the test is over.
func idleTerminal(t *testing.T) *os.File {
	t.Helper()
	ends, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	require.NoError(t, err)
	// Non-blocking, so that closing an end lets go of a read that waits on it.
	require.NoError(t, syscall.SetNonblock(ends[0], true))
	require.NoError(t, syscall.SetNonblock(ends[1], true))
	tty, other := os.NewFile(uintptr(ends[0]), "tty"), os.NewFile(uintptr(ends[1]), "terminal")
	t.Cleanup(func() {
		require.NoError(t, other.Close())
		require.NoError(t, tty.Close())
	})
	return tty
}

// A Pod shell is an upgraded connection that its executor owns, and ends with the context it was given. The shell of a generation that signs
// in with a credential that the host leases is given the scope of that credential, so that it does not outlive it: when the credential is
// dropped (withdrawn, expired, revoked) the shell ends, and the server sees its input close. The generation, which is still there, is not
// what ended it.
func TestAPodShellEndsWhenTheCredentialOfItsGenerationIsDropped(t *testing.T) {
	input := make(chan string, 1)
	opened := make(chan struct{})
	const path = "/bound/api/v1/namespaces/debug-test/pods/app"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case path:
			w.Header().Set("Content-Type", "application/json")
			if err := json.NewEncoder(w).Encode(shellTargetFixture()); err != nil {
				t.Errorf("write Pod: %v", err)
			}
		case path + "/exec":
			conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
				wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
			}}})
			_, streams, err := conn.Open(w, r)
			if err != nil {
				t.Errorf("open remotecommand streams: %v", err)
				return
			}
			defer func() { _ = conn.Close() }()
			close(opened)
			data, _ := io.ReadAll(streams[0]) // Until the client goes.
			input <- string(data)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	cfg := &rest.Config{Host: srv.URL + "/bound", QPS: -1, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	cfg.Wrap(func(rt http.RoundTripper) http.RoundTripper {
		return transport.NewBearerAuthRoundTripper("bound-principal", rt)
	})
	kube, err := kubernetes.NewForConfig(cfg)
	require.NoError(t, err)
	hold := &scopedHold{}
	generation, retire := context.WithCancel(t.Context())
	t.Cleanup(retire)
	released := make(chan struct{})
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		defer close(released)
		return use(generation, &clients.ClientSet{Clientset: kube, StreamingClientset: kube, RESTConfig: cfg, Credential: hold})
	}
	// A terminal that nobody types at: a read waits. One that is at its end, as an empty file is, closes the shell's input
	// and ends the shell by itself.
	file := idleTerminal(t)
	pc := testPluginContext()
	pc.Context = t.Context()
	stop := make(chan error, 1)

	require.NoError(t, podExecHandler(borrow).TTYHandler(pc, podShellOptionsFixture(), file, stop, nil))
	require.EqualValues(t, 1, hold.scopes.Load(), "the shell's context is the credential's scope")
	select {
	case <-released:
		t.Fatal("released the generation while its Pod shell was live")
	default:
	}

	<-opened              // The handler returns before the server has the shell's streams: a drop before that ends the opening, not a shell.
	(*hold.drop.Load())() // The credential is dropped.

	<-input // The server saw the shell's connection go.
	retire()
	<-released
}
