package utils

import (
	"context"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// tieGate is a gate that opens sessions of its own and numbers the eras of the identity, which a test moves to another era or ends the
// sessions of.
type tieGate struct {
	mu       sync.Mutex
	live     atomic.Uint64 // the era that holds: 0 when none does
	off      bool          // the broker is off: no era is numbered
	err      error
	sessions map[*int]context.CancelCauseFunc
}

var errTestEnded = errors.New("the identity of the connection ended")

func newTieGate(era uint64) *tieGate {
	g := &tieGate{}
	g.live.Store(era)
	return g
}

func (g *tieGate) AdmitFileIdentity(string) (uint64, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.live.Load(), g.err
}

func (g *tieGate) FileIdentityEra(string) (tie.Era, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.err != nil {
		return tie.Era{}, g.err
	}
	if g.off {
		return tie.Era{}, nil
	}
	return tie.NewEra(g.live.Load(), &g.live), nil
}

func (g *tieGate) FileIdentitySession(parent context.Context, connectionID string) (context.Context, context.CancelFunc, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.err != nil {
		return nil, nil, g.err
	}
	ctx, cancel := context.WithCancelCause(parent)
	ctx = tie.Mark(ctx, tie.Session{Connection: connectionID, Era: g.live.Load()})
	key := new(int)
	if g.sessions == nil {
		g.sessions = map[*int]context.CancelCauseFunc{}
	}
	g.sessions[key] = cancel
	return ctx, func() {
		g.mu.Lock()
		delete(g.sessions, key)
		g.mu.Unlock()
		cancel(nil)
	}, nil
}

// move is the identity of the connection changing: the era that the clients were built in no longer holds.
func (g *tieGate) move(era uint64) { g.live.Store(era) }

func (g *tieGate) end() {
	g.mu.Lock()
	sessions := g.sessions
	g.sessions = nil
	g.mu.Unlock()
	for _, cancel := range sessions {
		cancel(errTestEnded)
	}
}

func (g *tieGate) open() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.sessions)
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// closeSpy is a body that says whether it was closed.
type closeSpy struct {
	io.Reader
	closed atomic.Bool
}

func (b *closeSpy) Close() error { b.closed.Store(true); return nil }

func request(t *testing.T, ctx context.Context, header http.Header) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://cluster.example/api/v1/namespaces", nil)
	require.NoError(t, err)
	for name, values := range header {
		req.Header[name] = values
	}
	return req
}

// watchRequest is a request for a watch, which is answered with a response that goes on until it is ended.
func watchRequest(t *testing.T, ctx context.Context) *http.Request {
	t.Helper()
	req := request(t, ctx, nil)
	req.URL.RawQuery = "watch=true&resourceVersion=1"
	return req
}

// An operation of several requests (a paginated list, a sweep of namespaces, a poll) is decided request by request: the one that would be sent
// after the identity changed is not sent, and the ones that were sent before it completed on the identity they were sent with.
func TestEveryRequestAsksWhetherTheConnectionMayStillRunAsTheFileAndOneAfterTheChangeIsNotSent(t *testing.T) {
	gate := newTieGate(3)
	installGate(t, gate)
	var sent int
	base := roundTripFunc(func(*http.Request) (*http.Response, error) {
		sent++
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	})
	transport := tieToIdentity("connection", tie.NewEra(3, &gate.live))(base)

	for range 3 {
		response, err := transport.RoundTrip(request(t, t.Context(), nil))
		require.NoError(t, err)
		_ = response.Body.Close()
	}
	gate.move(4) // the connection started again, or was bound, between two requests of the operation
	body := &closeSpy{Reader: strings.NewReader("")}
	refused := request(t, t.Context(), nil)
	refused.Body = body
	response, err := transport.RoundTrip(refused)

	require.Error(t, err)
	assert.Nil(t, response)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	assert.Equal(t, 3, sent, "nothing was sent after the change")
	assert.True(t, body.closed.Load(), "the body of a request that is not sent is closed")
	assert.Zero(t, gate.open(), "and no session is left behind")

	gate.move(0) // the connection is bound, or not started: no era holds
	_, err = transport.RoundTrip(request(t, t.Context(), nil))
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "the same class mid-operation, whatever the reason")
	assert.Equal(t, 3, sent)
}

// A response that a request is still reading (a watch, a log follow) ends when the connection stops signing in as the file, and a response
// that is over leaves nothing behind.
func TestTheResponseOfARequestEndsWithTheSessionOfTheConnection(t *testing.T) {
	gate := newTieGate(1)
	installGate(t, gate)
	started := make(chan struct{})
	base := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		reader, writer := io.Pipe()
		go func() {
			close(started)
			<-req.Context().Done()
			_ = writer.CloseWithError(context.Cause(req.Context()))
		}()
		return &http.Response{StatusCode: http.StatusOK, Body: reader}, nil
	})
	transport := tieToIdentity("connection", tie.NewEra(1, &gate.live))(base)

	response, err := transport.RoundTrip(watchRequest(t, t.Context()))
	require.NoError(t, err)
	<-started
	assert.Equal(t, 1, gate.open())
	gate.end()
	finished := make(chan error, 1)
	go func() { _, err := io.ReadAll(response.Body); finished <- err }()
	select {
	case err = <-finished:
	case <-time.After(30 * time.Second):
		t.Fatal("the response of a watch was not ended with the identity of the connection")
	}

	require.ErrorIs(t, err, errTestEnded, "the stream ended with the identity of the connection")
	_ = response.Body.Close()

	// A body that is read to its end, or closed, leaves its session.
	done := roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: &closeSpy{Reader: strings.NewReader("ok")}}, nil
	})
	transport = tieToIdentity("connection", tie.NewEra(1, &gate.live))(done)
	read, err := transport.RoundTrip(watchRequest(t, t.Context()))
	require.NoError(t, err)
	assert.Equal(t, 1, gate.open())
	_, err = io.ReadAll(read.Body)
	require.NoError(t, err)
	assert.Zero(t, gate.open(), "read to its end")
	closed, err := transport.RoundTrip(watchRequest(t, t.Context()))
	require.NoError(t, err)
	require.NoError(t, closed.Body.Close())
	assert.Zero(t, gate.open(), "closed")
	empty := roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusNoContent, Body: http.NoBody}, nil
	})
	_, err = tieToIdentity("connection", tie.NewEra(1, &gate.live))(empty).RoundTrip(watchRequest(t, t.Context()))
	require.NoError(t, err)
	assert.Zero(t, gate.open(), "a response with no body")
}

func TestARequestThatIsAlreadyInASessionOfTheConnectionOpensNoOther(t *testing.T) {
	gate := newTieGate(1)
	installGate(t, gate)
	session, end, err := FileIdentitySession(t.Context(), "connection")
	require.NoError(t, err)
	defer end()
	var seen context.Context
	base := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		seen = req.Context()
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	})

	_, err = tieToIdentity("connection", tie.NewEra(1, &gate.live))(base).RoundTrip(watchRequest(t, session))

	require.NoError(t, err)
	assert.True(t, seen == session, "the request runs under the session it has")
	assert.Equal(t, 1, gate.open())
}

// An upgraded connection belongs to its executor and ends only with the context it was given, so a stream that is not opened in a session of the
// connection is refused, whichever executor opens it.
func TestAnUpgradeIsRefusedUnlessItsContextIsASessionOfTheConnection(t *testing.T) {
	// client-go adds the Upgrade header of SPDY below the wrappers of a configuration, so what a wrapper sees of SPDY is the header that names
	// the protocols (the tests of the executors that use client-go itself are in the resource package).
	headers := map[string]http.Header{
		"SPDY":                         {"Connection": {"Upgrade"}, "Upgrade": {"SPDY/3.1"}},
		"SPDY, as the wrapper sees it": {httpstream.HeaderProtocolVersion: {"v4.channel.k8s.io"}},
		"WebSocket":                    {wsstream.WebSocketProtocolHeader: {"v5.channel.k8s.io"}},
	}
	for name, header := range headers {
		t.Run(name, func(t *testing.T) {
			gate := newTieGate(1)
			installGate(t, gate)
			upgraded := &http.Response{StatusCode: http.StatusSwitchingProtocols, Body: &closeSpy{Reader: strings.NewReader("")}}
			var sent int
			base := roundTripFunc(func(*http.Request) (*http.Response, error) { sent++; return upgraded, nil })
			transport := tieToIdentity("connection", tie.NewEra(1, &gate.live))(base)

			_, err := transport.RoundTrip(request(t, t.Context(), header))
			require.Error(t, err)
			assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
			assert.Zero(t, sent, "nothing was sent")
			other, endOther, err := FileIdentitySession(t.Context(), "another-connection")
			require.NoError(t, err)
			defer endOther()
			_, err = transport.RoundTrip(request(t, other, header))
			require.Error(t, err, "a session of another connection is not this one's")
			for what, forged := range map[string]tie.Session{
				"another era of this connection":   {Connection: "connection", Era: 99},
				"the scope of a leased credential": {Connection: "connection", Era: 1, Holder: new(int)},
			} {
				_, err = transport.RoundTrip(request(t, tie.Mark(t.Context(), forged), header))
				require.Error(t, err, what)
			}

			session, end, err := FileIdentitySession(t.Context(), "connection")
			require.NoError(t, err)
			defer end()
			response, err := transport.RoundTrip(request(t, session, header))
			require.NoError(t, err)
			assert.True(t, response == upgraded, "the upgrade goes through untouched")
			assert.Equal(t, 1, sent)
			assert.Equal(t, 2, gate.open(), "and the request opened no session of its own")
		})
	}
}

// stageKubeconfig is a kubeconfig whose cluster is the server, for a connection that is called "connection".
func stageKubeconfig(t *testing.T, server *httptest.Server) *types.Connection {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: server.URL, CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "file-token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return &types.Connection{ID: "connection", Name: "context", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: "context"}}
}

// The clients that KubeClientsFromContext returns are tied, whatever opens them: a list of pages that began before the identity of the connection
// changed does not send its next page after it, and with the broker off nothing is added.
func TestAPagedListThatBeganBeforeTheIdentityChangedDoesNotSendItsNextPage(t *testing.T) {
	var pages atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pages.Add(1)
		w.Header().Set("Content-Type", "application/json")
		next := ""
		if r.URL.Query().Get("continue") == "" {
			next = "page-two"
		}
		_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","metadata":{"continue":"`+next+`"},"items":[]}`)
	}))
	t.Cleanup(server.Close)
	connection := stageKubeconfig(t, server)
	gate := newTieGate(7)
	installGate(t, gate)
	bundle, err := KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: connection})
	require.NoError(t, err)

	first, err := bundle.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{Limit: 1})
	require.NoError(t, err)
	require.Equal(t, "page-two", first.Continue)
	gate.move(8)
	_, err = bundle.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{Limit: 1, Continue: first.Continue})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "changed while the operation ran")
	assert.EqualValues(t, 1, pages.Load(), "the second page was not sent")

	// With the broker off the gate admits in epoch 0, and the clients are as they always were: no later change reaches them.
	off := newTieGate(0)
	off.off = true
	installGate(t, off)
	plain, err := KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: connection})
	require.NoError(t, err)
	for _, epoch := range []uint64{0, 5} {
		off.move(epoch)
		_, err = plain.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})
		require.NoError(t, err)
	}
	assert.Zero(t, off.open(), "the clients of a process with the broker off open no session")
}

// The executor that NewTerminalExecutor makes streams only under a tied context of its own, whatever the context is that it was made with:
// the transports of the clients of a generation that is bound to nothing have no check of their own, so this is the only one that those
// streams have.
func TestTheExecutorOfATerminalStreamsOnlyUnderATiedContext(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		http.Error(w, "no upgrade here", http.StatusBadRequest)
	}))
	t.Cleanup(server.Close)
	gate := newTieGate(1)
	installGate(t, gate)
	session, end, err := FileIdentitySession(t.Context(), "connection")
	require.NoError(t, err)
	defer end()
	config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	target, err := url.Parse(server.URL + "/api/v1/namespaces/ns/pods/app/exec")
	require.NoError(t, err)
	executor, err := NewTerminalExecutor(session, config, target)
	require.NoError(t, err)

	err = executor.StreamWithContext(t.Context(), remotecommand.StreamOptions{Stdout: io.Discard})

	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	assert.Contains(t, err.Error(), "not tied to the identity")
	assert.Zero(t, hits.Load(), "nothing was sent")

	err = executor.StreamWithContext(session, remotecommand.StreamOptions{Stdout: io.Discard})
	require.Error(t, err, "the server does not upgrade")
	assert.NotZero(t, hits.Load(), "under the session the request is made")
}
