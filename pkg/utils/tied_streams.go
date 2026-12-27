package utils

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	gwebsocket "github.com/gorilla/websocket"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	utilnet "k8s.io/apimachinery/pkg/util/net"
	kubecommand "k8s.io/apimachinery/pkg/util/remotecommand"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/transport"
	"k8s.io/client-go/transport/spdy"
	"k8s.io/client-go/transport/websocket"
	"k8s.io/klog/v2"
	"k8s.io/streaming/pkg/httpstream"
	streamspdy "k8s.io/streaming/pkg/httpstream/spdy"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// An upgraded stream belongs to its executor and ends with the context it was given. These constructors require a context tied to the
// connection's identity (FileIdentitySession for the kubeconfig identity, ClientSet.StreamContext for a leased credential). The guard
// test of this package fails on any other use of the client-go packages that open an upgraded stream.

// errUntiedStream is what a stream that is opened under a context that is tied to no identity gets: nothing was sent.
var errUntiedStream = resourcev2.NewError("UNAVAILABLE", "This stream is not tied to the identity its connection signs in with, so it was not opened.")

// requireTied is nil for a context that is tied to the identity of a connection. With no gate installed (the broker is off) every context
// is as good as any: the stream is as it was before the broker.
func requireTied(ctx context.Context) error {
	if fileIdentity.Load() == nil || tie.In(ctx, "") {
		return nil
	}
	return errUntiedStream
}

// endsOf is what the end of the identity of session runs before it goes on, and nil where it is tied to none.
func endsOf(session context.Context) *tie.Ends {
	tied, _ := tie.From(session)
	return tied.Ends
}

var errSessionEnded = resourcev2.NewError("UNAVAILABLE", "The connection signs in another way now.")

// ownedConns is an HTTP/1.1 transport for one upgraded stream of session, whose connections are the plugin's own: where the
// session has Ends, its end closes each of them, a pending upgrade included, before it goes on, and nothing is dialed
// after it. client-go's own upgrade transports keep their connection to themselves, and one of them reads the answer to
// an upgrade without heeding cancellation.
func ownedConns(session context.Context, config *rest.Config) (*http.Transport, error) {
	tlsConfig, err := rest.TLSConfigFor(config)
	if err != nil {
		return nil, err
	}
	proxy := config.Proxy
	if proxy == nil {
		proxy = utilnet.NewProxierWithNoProxyCIDR(http.ProxyFromEnvironment)
	}
	dial := config.Dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	return &http.Transport{
		Proxy:             proxy,
		TLSClientConfig:   tlsConfig,
		Protocols:         protocols,
		DisableKeepAlives: true, // a fresh connection is not retried
		DialContext:       ownedDial(session, dial),
	}, nil
}

// ownedDial is dial, with each connection it makes closed by the end of session, where the session has Ends.
func ownedDial(
	session context.Context, dial func(context.Context, string, string) (net.Conn, error),
) func(context.Context, string, string) (net.Conn, error) {
	ends := endsOf(session)
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil || ends == nil {
			return conn, err
		}
		owned := &endedConn{Conn: conn}
		owned.drained.L = &owned.mu
		remove, ok := ends.Add(func() { _ = owned.shut() })
		if !ok {
			_ = conn.Close()
			return nil, errSessionEnded
		}
		owned.remove = remove
		return owned, nil
	}
}

// ownedWebSocket is the WebSocket upgrade of client-go over connections that the plugin dials (ownedDial). client-go's
// own gives its dialer no seam, but it is the round tripper that its executor takes the connection from, so this dials in
// its place and hands it the connection. It has to be the innermost wrapper of the configuration.
type ownedWebSocket struct {
	holder *websocket.RoundTripper
	dial   func(context.Context, string, string) (net.Conn, error)
}

// RoundTrip is websocket.RoundTripper's, but for the dialer: what the server refuses is an UpgradeFailureError, on which
// the executor falls back to SPDY.
func (o ownedWebSocket) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.Body != nil {
		defer func() { _ = request.Body.Close() }()
	}
	offered := request.Header[wsstream.WebSocketProtocolHeader]
	delete(request.Header, wsstream.WebSocketProtocolHeader)
	dialer := gwebsocket.Dialer{
		Proxy:           o.holder.Proxier,
		TLSClientConfig: o.holder.TLSConfig,
		NetDialContext:  o.dial,
		Subprotocols:    offered,
		ReadBufferSize:  o.holder.DataBufferSize() + 1024,
		WriteBufferSize: o.holder.DataBufferSize() + 1024,
	}
	switch request.URL.Scheme {
	case "https":
		request.URL.Scheme = "wss"
	case "http":
		request.URL.Scheme = "ws"
	default:
		return nil, errors.New("unknown URL scheme")
	}
	conn, response, err := dialer.DialContext(request.Context(), request.URL.String(), request.Header)
	if err != nil {
		if !errors.Is(err, gwebsocket.ErrBadHandshake) {
			return nil, err
		}
		if response != nil {
			err = refusedUpgrade(err, response)
		}
		return nil, &httpstream.UpgradeFailureError{Cause: err}
	}
	if !slices.Contains(offered, conn.Subprotocol()) {
		_ = conn.Close()
		return nil, &httpstream.UpgradeFailureError{Cause: errors.New("the server chose a protocol that was not offered")}
	}
	o.holder.Conn = conn
	return response, nil
}

// refusedUpgrade is why the server did not upgrade: its Status where the answer holds one.
func refusedUpgrade(cause error, response *http.Response) error {
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	if err == nil {
		var status metav1.Status
		if json.Unmarshal(body, &status) == nil && status.Kind == "Status" {
			return &apierrors.StatusError{ErrStatus: status}
		}
	}
	return fmt.Errorf("%w (%s)", cause, response.Status)
}

// ownedWebSocketExecutor is client-go's WebSocket executor over connections that the end of session closes.
func ownedWebSocketExecutor(session context.Context, config *rest.Config, target *url.URL) (remotecommand.Executor, error) {
	dial := config.Dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	owned := rest.CopyConfig(config)
	owned.WrapTransport = transport.Wrappers(func(inner http.RoundTripper) http.RoundTripper {
		holder, ok := inner.(*websocket.RoundTripper)
		if !ok {
			return inner // the SPDY side of a configuration, which this one is not used for
		}
		return ownedWebSocket{holder: holder, dial: ownedDial(session, dial)}
	}, owned.WrapTransport)
	return remotecommand.NewWebSocketExecutor(owned, http.MethodGet, target.String())
}

// endedConn leaves the Ends of its session once it is closed. Its Close returns only once no write is in flight, and no
// write is made after it: closing a connection that another is closing returns at once, with a write perhaps still in it.
type endedConn struct {
	net.Conn
	remove func()
	// mu guards writing, the writes in flight, and closed; drained says that a write has returned.
	mu      sync.Mutex
	drained sync.Cond
	writing int
	closed  bool
}

func (c *endedConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	c.writing++
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.writing--
		c.drained.Broadcast()
	}()
	return c.Conn.Write(p)
}

func (c *endedConn) Close() error {
	err := c.shut()
	c.remove() // only now: until then the end of the session waits here too
	return err
}

// shut closes the connection, which ends a write that waits on the peer, and waits for the writes in flight.
func (c *endedConn) shut() error {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	err := c.Conn.Close()
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.writing > 0 {
		c.drained.Wait()
	}
	return err
}

// ownedUpgrade is the SPDY upgrade of one stream of session over connections of its own (ownedConns), with what the
// configuration does to a request.
func ownedUpgrade(session context.Context, config *rest.Config) (*spdyUpgrade, *http.Transport, error) {
	base, err := ownedConns(session, config)
	if err != nil {
		return nil, nil, err
	}
	transport, err := rest.HTTPWrappersForConfig(config, base)
	if err != nil {
		return nil, nil, err
	}
	return &spdyUpgrade{transport: transport}, base, nil
}

// fencedInput is the input of a terminal of a session: nothing that is read once the session is over is handed to the
// executor, and what was handed to it before is sent or, with the connection that the end closes, dropped.
type fencedInput struct {
	io.Reader
	session context.Context
}

func (f fencedInput) Read(p []byte) (int, error) {
	if f.session.Err() != nil {
		return 0, errSessionEnded
	}
	n, err := f.Reader.Read(p)
	if f.session.Err() != nil {
		return 0, errSessionEnded
	}
	return n, err
}

// fencedSizes is fencedInput for the sizes of the terminal's window.
type fencedSizes struct {
	remotecommand.TerminalSizeQueue
	session context.Context
}

func (f fencedSizes) Next() *remotecommand.TerminalSize {
	if f.session.Err() != nil {
		return nil
	}
	size := f.TerminalSizeQueue.Next()
	if f.session.Err() != nil {
		return nil
	}
	return size
}

// NewTerminalExecutor is the executor of an exec or attach stream to target: a WebSocket one, which falls back to SPDY where
// the cluster, or what is in the way to it, does not upgrade it. The session is the context of the stream, and has to be
// tied (see above): the executor streams under it and under no other context. A session that has Ends gets both over
// connections of its own, which its end closes; client-go's executors keep theirs to themselves.
func NewTerminalExecutor(session context.Context, config *rest.Config, target *url.URL) (remotecommand.Executor, error) {
	if err := requireTied(session); err != nil {
		return nil, err
	}
	var spdyExecutor, websocketExecutor remotecommand.Executor
	var err error
	if endsOf(session) != nil {
		var upgrade *spdyUpgrade
		if upgrade, _, err = ownedUpgrade(session, config); err != nil {
			return nil, err
		}
		spdyExecutor, err = remotecommand.NewSPDYExecutorRejectRedirects(upgrade, spdy.NewUpgraderForStreaming(upgrade), http.MethodPost, target)
		if err != nil {
			return nil, err
		}
		websocketExecutor, err = ownedWebSocketExecutor(session, config, target)
	} else {
		if spdyExecutor, err = remotecommand.NewSPDYExecutor(config, http.MethodPost, target); err != nil {
			return nil, err
		}
		websocketExecutor, err = remotecommand.NewWebSocketExecutor(config, http.MethodGet, target.String())
	}
	if err != nil {
		return nil, err
	}
	executor, err := remotecommand.NewFallbackExecutor(websocketExecutor, spdyExecutor, httpstream.IsUpgradeFailure)
	if err != nil {
		return nil, err
	}
	return &tiedExecutor{Executor: executor, session: session}, nil
}

// tiedExecutor streams only under a tied context.
type tiedExecutor struct {
	remotecommand.Executor
	session context.Context
}

// Stream streams under the session the executor was made with.
func (e *tiedExecutor) Stream(options remotecommand.StreamOptions) error {
	return e.StreamWithContext(e.session, options)
}

// StreamWithContext streams under ctx, which has to be tied too: it is the session or one that derives from it. A stream whose session is
// over when it returns is told as ended with it, never as one that ended of itself: the end stops the input and closes the connections,
// which the cluster can answer with a clean end before the executor notices the context.
func (e *tiedExecutor) StreamWithContext(ctx context.Context, options remotecommand.StreamOptions) error {
	if err := requireTied(ctx); err != nil {
		return err
	}
	if endsOf(ctx) != nil {
		if options.Stdin != nil {
			options.Stdin = fencedInput{Reader: options.Stdin, session: ctx}
		}
		if options.TerminalSizeQueue != nil {
			options.TerminalSizeQueue = fencedSizes{TerminalSizeQueue: options.TerminalSizeQueue, session: ctx}
		}
	}
	if err := e.Executor.StreamWithContext(ctx, options); err != nil {
		return err
	}
	return ctx.Err()
}

// NewFiniteExecExecutor opens at most one POST to the Pod exec subresource. It does not follow redirects or fall back to another protocol:
// a failed upgrade can be reported after the server has already seen the command.
func NewFiniteExecExecutor(session context.Context, config *rest.Config, target *url.URL) (*FiniteExecExecutor, error) {
	if err := requireTied(session); err != nil {
		return nil, err
	}
	upgrade, base, err := ownedUpgrade(session, config)
	if err != nil {
		return nil, err
	}
	upgrade.finite = true
	executor, err := remotecommand.NewSPDYExecutorRejectRedirects(upgrade, spdy.NewUpgraderForStreaming(upgrade), http.MethodPost, target)
	if err != nil {
		return nil, err
	}
	return &FiniteExecExecutor{executor: executor, upgrade: upgrade, base: base}, nil
}

// FiniteExecExecutor is a single-use Pod exec executor.
type FiniteExecExecutor struct {
	executor remotecommand.Executor
	upgrade  *spdyUpgrade
	base     *http.Transport
	used     atomic.Bool
}

// StreamWithContext streams under a tied context. It reports whether the command may have run: false only when the request did not reach
// the server, or was refused there. The caller must still handle an explicit exit status or its own cancellation.
func (e *FiniteExecExecutor) StreamWithContext(ctx context.Context, options remotecommand.StreamOptions) (bool, error) {
	if err := requireTied(ctx); err != nil {
		return false, err
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if !e.used.CompareAndSwap(false, true) {
		return false, resourcev2.NewError("INVALID_REQUEST", "This Pod exec request was already attempted.")
	}
	defer e.base.CloseIdleConnections()
	upgrade := e.upgrade
	defer func() {
		if upgrade.body != nil {
			_ = upgrade.body.Close()
		}
	}()
	// Client-go can log the request URL at debug verbosity, including its command arguments.
	err := e.executor.StreamWithContext(klog.NewContext(ctx, klog.Logger{}), options)
	if err == nil {
		return true, nil
	}
	if upgrade.requestErr != nil {
		// client-go formats HTTP transport errors without wrapping them. Recover the original auth or transport failure.
		err = upgrade.requestErr
	}
	if upgrade.conn == nil {
		var refused *resourcev2.ResourceOperationError
		if errors.As(err, &refused) {
			return false, refused
		}
		return false, &resourcev2.ResourceOperationError{Err: err, Code: "UNAVAILABLE", Message: "The Pod exec request could not be sent."}
	}
	if code := upgrade.status; code >= 400 && code < 500 && code != http.StatusRequestTimeout {
		return false, apierrors.NewGenericServerResponse(code, http.MethodPost, schema.GroupResource{}, "", "The cluster rejected the Pod exec request.", 0, false)
	}
	return true, err
}

// spdyUpgrade hands the upgraded HTTP connection, including any buffered bytes, to SPDY. It is of one upgrade.
type spdyUpgrade struct {
	transport http.RoundTripper
	// finite is true for a Pod exec of one command, which offers its own protocols and takes only an exit status as an end.
	finite     bool
	conn       net.Conn
	body       io.ReadWriteCloser
	status     int
	requestErr error
}

func (u *spdyUpgrade) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) { u.conn = info.Conn },
	}))
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", streamspdy.HeaderSpdy31)
	if u.finite {
		req.Header[httpstream.HeaderProtocolVersion] = []string{kubecommand.StreamProtocolV5Name, kubecommand.StreamProtocolV4Name}
	}
	resp, err := u.transport.RoundTrip(req)
	u.requestErr = err
	if resp != nil {
		u.status = resp.StatusCode
		if resp.StatusCode == http.StatusSwitchingProtocols {
			if body, ok := resp.Body.(io.ReadWriteCloser); ok {
				u.body = body
				// client-go closes the HTTP body when negotiation returns. SPDY takes ownership of the actual connection.
				resp.Body = http.NoBody
			}
		}
	}
	return resp, err
}

func (u *spdyUpgrade) NewConnection(resp *http.Response) (httpstream.Connection, error) {
	if !u.finite && resp.StatusCode != http.StatusSwitchingProtocols {
		return nil, refusedSPDY(resp)
	}
	if u.body == nil || !strings.EqualFold(resp.Header.Get("Upgrade"), streamspdy.HeaderSpdy31) {
		return nil, errors.New("the server did not establish a SPDY connection")
	}
	if u.finite {
		switch resp.Header.Get(httpstream.HeaderProtocolVersion) {
		case kubecommand.StreamProtocolV4Name, kubecommand.StreamProtocolV5Name:
		default:
			return nil, errors.New("the server did not negotiate an exec protocol with exit status")
		}
	}
	body := u.body
	u.body = nil
	conn := &finiteExecConn{
		Conn: u.conn, body: body,
		stop: context.AfterFunc(resp.Request.Context(), func() { _ = body.Close() }),
	}
	streams, err := streamspdy.NewClientConnectionWithPings(conn, 5*time.Second)
	if err != nil {
		return nil, err
	}
	if !u.finite {
		return streams, nil
	}
	return finiteExecStatusConnection{Connection: streams}, nil
}

// refusedSPDY is what a server that did not upgrade said: its Status's message, or else what it answered with.
func refusedSPDY(response *http.Response) error {
	body, err := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	if err != nil {
		return errors.New("unable to upgrade connection: the server's answer could not be read")
	}
	var status metav1.Status
	if json.Unmarshal(body, &status) == nil && status.Message != "" {
		return errors.New("unable to upgrade connection: " + status.Message)
	}
	if said := strings.TrimSpace(string(body)); said != "" {
		return errors.New("unable to upgrade connection: " + said)
	}
	return errors.New("unable to upgrade connection: " + response.Status)
}

type finiteExecStatusConnection struct{ httpstream.Connection }

func (c finiteExecStatusConnection) CreateStream(headers http.Header) (httpstream.Stream, error) {
	stream, err := c.Connection.CreateStream(headers)
	if err != nil || headers.Get(corev1.StreamType) != corev1.StreamTypeError {
		return stream, err
	}
	return &finiteExecStatusStream{Stream: stream}, nil
}

type finiteExecStatusStream struct {
	httpstream.Stream
	received bool
}

func (s *finiteExecStatusStream) Read(p []byte) (int, error) {
	n, err := s.Stream.Read(p)
	s.received = s.received || n > 0
	// A connection loss can look like EOF on every stream. Client-go treats an empty status stream as success instead of
	// invoking the v4/v5 status decoder. Require a nonempty status so only an actual terminal status can report an exit code.
	if err == io.EOF && !s.received {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

// finiteExecConn uses the HTTP response body for stream I/O because it includes bytes read ahead by the HTTP transport.
type finiteExecConn struct {
	net.Conn
	body io.ReadWriteCloser
	stop func() bool
}

func (c *finiteExecConn) Read(p []byte) (int, error)  { return c.body.Read(p) }
func (c *finiteExecConn) Write(p []byte) (int, error) { return c.body.Write(p) }
func (c *finiteExecConn) Close() error {
	c.stop()
	return c.body.Close()
}

// PortForwarder is the forwarder of a tied session. Where the session has Ends (that of the kubeconfig's identity), what
// ends it has the forwarder stop listening, and close its tunnel, before it goes on.
type PortForwarder struct {
	*portforward.PortForwarder
	ends *tie.Ends
	// stop is the caller's, and halt what the forwarder itself stops on, which shut closes.
	stop, ready <-chan struct{}
	halt        chan struct{}
	shutOnce    sync.Once
}

// ForwardPorts listens and forwards until the caller's stop, the loss of the tunnel, or the end of the session.
func (f *PortForwarder) ForwardPorts() error {
	done := make(chan struct{})
	if f.ends != nil {
		remove, ok := f.ends.Add(func() {
			f.shut()
			<-done
		})
		if !ok {
			return errSessionEnded
		}
		defer remove()
	}
	defer close(done) // before remove: an end that runs now waits for this
	go func() {
		select {
		case <-f.stop:
			f.shut()
		case <-done:
		}
	}()
	return f.PortForwarder.ForwardPorts()
}

// shut stops the forwarder. The listeners are closed here and now, where there are any: closing the tunnel may wait on
// the server, and nothing is accepted while it does.
func (f *PortForwarder) shut() {
	f.shutOnce.Do(func() {
		select {
		case <-f.ready:
			// The listeners are made before ready is closed, and do not change after.
			f.Close()
		default:
		}
		close(f.halt)
	})
}

// NewPortForwarder is the forwarder of a port-forward stream to target. The session is the context of the stream, and has to be tied (see
// above): the requests of the forwarder run under it, and so ends the dial of one that has not been answered when it ends.
func NewPortForwarder(session context.Context, config *rest.Config, target *url.URL, addresses, ports []string, stop <-chan struct{}, ready chan struct{}, out, errOut io.Writer) (*PortForwarder, error) {
	if err := requireTied(session); err != nil {
		return nil, err
	}
	f := &PortForwarder{ends: endsOf(session), stop: stop, ready: ready, halt: make(chan struct{})}
	var transport http.RoundTripper
	var upgrader spdy.Upgrader
	var err error
	if f.ends != nil {
		var owned *spdyUpgrade
		if owned, _, err = ownedUpgrade(session, config); err == nil {
			transport, upgrader = owned, spdy.NewUpgraderForStreaming(owned)
		}
	} else {
		transport, upgrader, err = spdy.RoundTripperFor(config)
	}
	if err != nil {
		return nil, err
	}
	client := &http.Client{Transport: sessionTransport{base: transport, ctx: session}, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	dialer := spdy.NewDialer(upgrader, client, http.MethodPost, target)
	if f.PortForwarder, err = portforward.NewOnAddresses(dialer, addresses, ports, f.halt, ready, out, errOut); err != nil {
		return nil, err
	}
	return f, nil
}

// sessionTransport runs every request under the session: SPDY's Dialer has no context argument.
type sessionTransport struct {
	base http.RoundTripper
	ctx  context.Context
}

// RoundTrip returns when the session ends, whatever the transport below waits on: client-go runs a kubeconfig's
// credential command without the request's context. What it sends once it comes back goes nowhere, as its context is
// over and nothing is dialed after the end (ownedDial).
func (t sessionTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	type answer struct {
		response *http.Response
		err      error
	}
	answered := make(chan answer, 1)
	go func() {
		response, err := t.base.RoundTrip(request.WithContext(t.ctx))
		answered <- answer{response, err}
	}()
	select {
	case a := <-answered:
		return a.response, a.err
	case <-t.ctx.Done():
		go func() {
			if a := <-answered; a.response != nil && a.response.Body != nil {
				_ = a.response.Body.Close()
			}
		}()
		return nil, errSessionEnded
	}
}
