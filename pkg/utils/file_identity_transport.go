package utils

import (
	"context"
	"io"
	"net/http"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// errIdentityChanged is what an operation that runs on clients built from the kubeconfig file gets for the request that would be its
// next one, once the connection may no longer run as the file's identity.
var errIdentityChanged = resourcev2.NewError("UNAVAILABLE", "The identity this connection signs in with changed while the operation ran, so it stopped.")

// tieToIdentity is the wrapper of the clients that KubeClientsFromContext builds from the kubeconfig file, for a connection whose identity
// is in the era given. Whoever has such a client has it tied to the identity of the connection, because the tie is in what every request
// goes through and not in the code that opens a session:
//
//   - Every request asks whether the era still holds, which is one atomic read and allocates nothing, and is not sent unless it does. An
//     operation of several requests (a paginated list, a sweep of namespaces, a poll) therefore stops with errIdentityChanged at the first
//     request after the identity changed, and a request that was already sent completes on the identity it was sent with. A restart that
//     signs in as the file again is no change of identity, and neither is a rotation: the era goes on.
//   - The response of a request that streams (a watch or a log follow) ends when the connection stops signing in as the file: it is read
//     in a session of the connection.
//   - An upgrade (an exec, attach or port-forward stream) is an upgraded connection that its executor owns, which the transport does not get
//     back, so it ends only with the context it was given: it is refused unless that context is a session of the connection, which is where
//     such a context comes from (FileIdentitySession, through NewTerminalExecutor and NewPortForwarder).
func tieToIdentity(connectionID string, era tie.Era) func(http.RoundTripper) http.RoundTripper {
	return func(base http.RoundTripper) http.RoundTripper {
		return &identityTransport{base: base, connectionID: connectionID, era: era}
	}
}

type identityTransport struct {
	base         http.RoundTripper
	connectionID string
	era          tie.Era
}

// WrappedRoundTripper lets client-go (utilnet.CloseIdleConnectionsFor) reach the transport that owns the connections.
func (t *identityTransport) WrappedRoundTripper() http.RoundTripper {
	if t.base == nil {
		return http.DefaultTransport
	}
	return t.base
}

func (t *identityTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if !t.era.Current() {
		return nil, refuse(req, errIdentityChanged)
	}
	if tie.IsUpgrade(req) {
		if !t.sessionOf(req.Context()) {
			return nil, refuse(req, errUntiedStream)
		}
		return t.WrappedRoundTripper().RoundTrip(req)
	}
	if !streams(req) || t.sessionOf(req.Context()) {
		return t.WrappedRoundTripper().RoundTrip(req)
	}
	ctx, end, err := FileIdentitySession(req.Context(), t.connectionID)
	if err != nil {
		return nil, refuse(req, errIdentityChanged)
	}
	response, err := t.WrappedRoundTripper().RoundTrip(req.WithContext(ctx))
	if err != nil {
		end()
		return nil, err
	}
	if response.Body == nil || response.Body == http.NoBody {
		end()
		return response, nil
	}
	body := response.Body
	if ends := endsOf(ctx); ends != nil {
		// What is read in the session is closed when the start that ends it goes on.
		remove, ok := ends.Add(func() { _ = body.Close() })
		if !ok {
			_ = body.Close()
			end()
			return nil, errIdentityChanged
		}
		response.Body = &sessionBody{ReadCloser: body, end: func() {
			remove()
			end()
		}}
		return response, nil
	}
	response.Body = &sessionBody{ReadCloser: body, end: end}
	return response, nil
}

// sessionOf reports whether ctx is a session of this connection in the era of these clients, which is what ends a stream of them: a context
// that is of another connection, or of an era that has ended, is not.
func (t *identityTransport) sessionOf(ctx context.Context) bool {
	s, ok := tie.From(ctx)
	return ok && s.Holder == nil && s.Connection == t.connectionID && s.Era == t.era.Number()
}

// streams reports whether req may be answered with a response that goes on until it is ended: a watch, or a log follow. It does not parse the
// query, which would allocate for every request; a request that merely mentions the parameter is registered too, which costs nothing but
// the registration.
func streams(req *http.Request) bool {
	query := req.URL.RawQuery
	return strings.Contains(query, "watch=") || strings.Contains(query, "follow=")
}

// refuse closes the body of a request that is not sent, as a round tripper must, and returns err.
func refuse(req *http.Request, err error) error {
	if req.Body != nil {
		_ = req.Body.Close()
	}
	return err
}

// sessionBody is a response body that leaves its session when it is closed or read to its end.
type sessionBody struct {
	io.ReadCloser
	end context.CancelFunc
}

func (b *sessionBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		b.end()
	}
	return n, err
}

func (b *sessionBody) Close() error {
	err := b.ReadCloser.Close()
	b.end()
	return err
}
