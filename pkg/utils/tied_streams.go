package utils

import (
	"context"
	"io"
	"net/http"
	"net/url"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/transport/spdy"
	"k8s.io/streaming/pkg/httpstream"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// An upgraded stream (a terminal, a port forward) belongs to its executor and ends only with the context that it was given, which the
// transport does not get back. So it exists only through the two constructors below, which ask for a context that is tied to the identity
// the connection signs in with (FileIdentitySession for the kubeconfig file's identity, ClientSet.StreamContext for a credential that the
// host leases), and the guard test of this package fails on any other use of the client-go packages that open one.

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

// NewTerminalExecutor is the executor of an exec or attach stream to target: a WebSocket one, which falls back to SPDY where the cluster does
// not upgrade it. The session is the context of the stream, and has to be tied (see above): the executor streams under it and under no
// other context.
func NewTerminalExecutor(session context.Context, config *rest.Config, target *url.URL) (remotecommand.Executor, error) {
	if err := requireTied(session); err != nil {
		return nil, err
	}
	spdyExecutor, err := remotecommand.NewSPDYExecutor(config, http.MethodPost, target)
	if err != nil {
		return nil, err
	}
	websocketExecutor, err := remotecommand.NewWebSocketExecutor(config, http.MethodGet, target.String())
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
	return e.Executor.StreamWithContext(e.session, options)
}

// StreamWithContext streams under ctx, which has to be tied too: it is the session or one that derives from it.
func (e *tiedExecutor) StreamWithContext(ctx context.Context, options remotecommand.StreamOptions) error {
	if err := requireTied(ctx); err != nil {
		return err
	}
	return e.Executor.StreamWithContext(ctx, options)
}

// NewPortForwarder is the forwarder of a port-forward stream to target. The session is the context of the stream, and has to be tied (see
// above): the requests of the forwarder run under it, and so ends the dial of one that has not been answered when it ends.
func NewPortForwarder(session context.Context, config *rest.Config, target *url.URL, addresses, ports []string, stop <-chan struct{}, ready chan struct{}, out, errOut io.Writer) (*portforward.PortForwarder, error) {
	if err := requireTied(session); err != nil {
		return nil, err
	}
	transport, upgrader, err := spdy.RoundTripperFor(config)
	if err != nil {
		return nil, err
	}
	dialer := spdy.NewDialer(upgrader, &http.Client{Transport: sessionTransport{base: transport, ctx: session}}, http.MethodPost, target)
	return portforward.NewOnAddresses(dialer, addresses, ports, stop, ready, out, errOut)
}

// sessionTransport runs every request under the session: SPDY's Dialer has no context argument.
type sessionTransport struct {
	base http.RoundTripper
	ctx  context.Context
}

func (t sessionTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return t.base.RoundTrip(request.WithContext(t.ctx))
}
