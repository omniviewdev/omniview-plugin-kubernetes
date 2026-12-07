package metric

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
)

// epochGate admits a connection under the epoch it is set to, or refuses it with the error it is set to.
type epochGate struct {
	mu    sync.Mutex
	epoch uint64
	err   error
	asked int
}

func (g *epochGate) AdmitFileIdentity(string) (uint64, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.asked++
	return g.epoch, g.err
}

func (g *epochGate) set(epoch uint64, err error) {
	g.mu.Lock()
	g.epoch, g.err = epoch, err
	g.mu.Unlock()
}

func (g *epochGate) questions() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.asked
}

// The cache keeps what was built from the kubeconfig file, so it asks at every use whether the connection may still run as the file's
// identity, and under which generation: not only when it builds.
func TestTheClientCacheAsksAtEveryUseAndServesNoClientsBuiltUnderAnotherGeneration(t *testing.T) {
	gate := &epochGate{epoch: 1}
	installGate(t, gate)
	var builds atomic.Int32
	cache := NewClientCache(ClientCacheOpts{Factory: func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
		builds.Add(1)
		return &kubeauth.KubeClientBundle{}, nil
	}})
	t.Cleanup(cache.Stop)
	connection := &types.Connection{ID: "connection"}
	get := func() (*kubeauth.KubeClientBundle, error) { return cache.Get(t.Context(), connection.ID, connection) }

	first, err := get()
	require.NoError(t, err)
	again, err := get()
	require.NoError(t, err)
	assert.Same(t, first, again, "the same generation: the clients are served from the cache")
	assert.EqualValues(t, 1, builds.Load())
	assert.Equal(t, 2, gate.questions(), "and the gate was asked for the hit as well as for the build")

	gate.set(2, nil) // The connection started again, bound to nothing: another generation.
	next, err := get()
	require.NoError(t, err)
	assert.NotSame(t, first, next, "clients built under another generation are not served")
	assert.EqualValues(t, 2, builds.Load())

	refusal := resourcev2.NewError("UNSUPPORTED", "refused")
	gate.set(0, refusal) // The connection started again bound to a credential.
	bundle, err := get()
	require.ErrorIs(t, err, refusal)
	assert.Nil(t, bundle)
	assert.Zero(t, cache.Len(), "and what was built from the file is not kept for a connection that may not use it")
	assert.EqualValues(t, 2, builds.Load(), "nothing was built for it")

	gate.set(3, nil) // The binding was removed: a generation that is bound to nothing again.
	_, err = get()
	require.NoError(t, err)
	assert.EqualValues(t, 3, builds.Load(), "fresh clients, not the ones that were kept before the refusal")
}

// readyTunnel is a tunnel of the manager that is open, and the function that says it was closed.
func readyTunnel(t *testing.T, epoch uint64) *pfSession {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	tunnel := &pfSession{
		ctx: ctx, cancel: cancel, stopCh: make(chan struct{}), ready: make(chan struct{}), done: make(chan struct{}),
		epoch: epoch, namespace: "monitoring", service: "prometheus", port: 9090, url: "http://127.0.0.1:1", readyClosed: true,
	}
	close(tunnel.ready)
	close(tunnel.done) // The goroutine that owns a real tunnel closes it when the tunnel ends: nothing runs here.
	return tunnel
}

func requireStopped(t *testing.T, tunnel *pfSession, why string) {
	t.Helper()
	select {
	case <-tunnel.stopCh:
	default:
		t.Fatal(why)
	}
}

func TestAnExistingTunnelIsEndedWhenTheConnectionIsNoLongerAdmitted(t *testing.T) {
	gate := &epochGate{epoch: 1}
	installGate(t, gate)
	manager := NewPortForwardManager(PortForwardOpts{})
	t.Cleanup(manager.CloseAll)
	tunnel := readyTunnel(t, 1)
	manager.sessions["connection"] = tunnel

	refusal := resourcev2.NewError("UNSUPPORTED", "refused")
	gate.set(0, refusal) // The connection became bound.
	url, err := manager.GetOrCreate(t.Context(), "connection", nil, nil, "monitoring", "prometheus", 9090)

	require.ErrorIs(t, err, refusal)
	assert.Empty(t, url, "the tunnel that was opened under the file's identity is not served")
	requireStopped(t, tunnel, "and it is not left open")
	assert.Zero(t, manager.Len())
}

// A tunnel that was opened under one generation is not served under another, even when both sign in as the file: the manager opens a new one.
func TestAnExistingTunnelOfAnotherGenerationIsReplacedAndNotServed(t *testing.T) {
	gate := &epochGate{epoch: 1}
	installGate(t, gate)
	manager := NewPortForwardManager(PortForwardOpts{})
	t.Cleanup(manager.CloseAll)
	tunnel := readyTunnel(t, 1)
	manager.sessions["connection"] = tunnel
	unreachable, err := kubernetes.NewForConfig(&rest.Config{Host: "https://127.0.0.1:1"})
	require.NoError(t, err)

	url, same := manager.GetOrCreate(t.Context(), "connection", &rest.Config{Host: "https://127.0.0.1:1"}, unreachable, "monitoring", "prometheus", 9090)
	require.NoError(t, same, "the same generation: the tunnel is served")
	assert.Equal(t, "http://127.0.0.1:1", url)
	requireNotStopped(t, tunnel)

	gate.set(2, nil) // Another generation that signs in as the file.
	url, err = manager.GetOrCreate(t.Context(), "connection", &rest.Config{Host: "https://127.0.0.1:1"}, unreachable, "monitoring", "prometheus", 9090)

	require.Error(t, err, "a new tunnel is opened for it, and there is no cluster behind the address of this test")
	assert.Empty(t, url, "the tunnel of the generation before is not served")
	requireStopped(t, tunnel, "and it is closed")
}

func requireNotStopped(t *testing.T, tunnel *pfSession) {
	t.Helper()
	select {
	case <-tunnel.stopCh:
		t.Fatal("a tunnel of the generation that is current was closed")
	default:
	}
}
