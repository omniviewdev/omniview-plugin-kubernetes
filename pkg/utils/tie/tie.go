// Package tie is how a stream says that it is tied to the identity its connection signs in with: the context of the stream is marked, and
// whatever opens or carries the stream asks for the mark. It is a leaf package, so that the registry of credentials and the clients of
// the plugin can both use it.
package tie

import (
	"context"
	"net/http"
	"sync/atomic"

	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/wsstream"
)

type key struct{}

// Session says what ends a tied context: the identity that a stream runs under is the connection's, in an era of it, or the credential
// that a holder follows. A context of this kind is made by whatever ends it (the registry, for the file's identity, and the holder of a
// leased credential), and what accepts it asks that it is the one that ends the streams of its own identity.
type Session struct {
	// Connection is the connection the stream is of.
	Connection string
	// Era is the era of the connection's file identity that ends it, and 0 for a stream that a leased credential ends.
	Era uint64
	// Holder is what ends a stream of a leased credential: the holder of it. It is nil for a stream of the file's identity.
	Holder any
}

// Mark returns ctx marked as the context of a stream that ends with what s names. The context that is marked has to end with it: the
// registry and the holder cancel it, whatever its parent is.
func Mark(ctx context.Context, s Session) context.Context {
	return context.WithValue(ctx, key{}, s)
}

// From returns what ctx is marked with, and false for a context that is not marked.
func From(ctx context.Context) (Session, bool) {
	s, ok := ctx.Value(key{}).(Session)
	return s, ok
}

// In reports whether ctx is, or derives from, a marked context of the connection, and of any connection when connectionID is empty.
func In(ctx context.Context, connectionID string) bool {
	s, ok := From(ctx)
	return ok && (connectionID == "" || s.Connection == connectionID)
}

// Era is one stretch of the identity a connection signs in with: the clients that were built in it may be used while it is the current one.
// A restart that signs in the same way is not another era, and neither is a rotation of a credential. Its zero value is no era.
type Era struct {
	n    uint64
	live *atomic.Uint64
}

// NewEra is the era numbered n, which holds while live holds n.
func NewEra(n uint64, live *atomic.Uint64) Era { return Era{n: n, live: live} }

// Number is the number of the era.
func (e Era) Number() uint64 { return e.n }

// None reports whether e is the zero value: nothing is tied.
func (e Era) None() bool { return e.live == nil }

// Current reports whether the era still holds: one atomic read, and nothing allocated.
func (e Era) Current() bool { return e.live != nil && e.live.Load() == e.n }

// IsUpgrade reports whether req asks for an upgraded connection (an exec, attach or port-forward stream). client-go adds the Upgrade header of
// SPDY below the wrappers of a configuration, so what is seen here is the header that names the streaming protocols (both SPDY and WebSocket
// set one before the request goes down) as well as the Upgrade header itself.
func IsUpgrade(req *http.Request) bool {
	h := req.Header
	return h.Get("Upgrade") != "" || len(h[httpstream.HeaderProtocolVersion]) > 0 || len(h[wsstream.WebSocketProtocolHeader]) > 0
}
