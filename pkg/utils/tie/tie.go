// Package tie shares identity evidence between credential holders and transports.
// It marks streams tied to an identity and requests refused before dispatch.
package tie

import (
	"context"
	"errors"
	"net/http"
	"sync"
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
	// Ends is what the end of the identity, an era of the file's or a leased credential, runs before it goes on, beside
	// cancelling the context.
	Ends *Ends
}

// Ends holds what a stream of a session holds open (its connections, its listeners, a response body), each with what
// closes it. Cancelling the context says that the stream is to stop, and not that it has: whoever ends the identity calls
// Run, which closes all of it and returns once it is closed. A stream that ends of itself takes each back as it closes it,
// and Drain says when none is left. Its zero value is ready.
type Ends struct {
	mu    sync.Mutex
	ran   bool
	funcs map[*func()]struct{}
	// over is closed once a Run has run all there was; it is made by the first Run.
	over chan struct{}
	// drained is what Drain asked to be told of, once nothing is registered.
	drained func()
}

// Add registers end, which Run runs, and returns what takes it back once it has ended of itself. It returns false, with
// nothing registered, when Run has been called or all is drained: nothing may be opened then.
func (e *Ends) Add(end func()) (remove func(), ok bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ran {
		return func() {}, false
	}
	if e.funcs == nil {
		e.funcs = map[*func()]struct{}{}
	}
	e.funcs[&end] = struct{}{}
	return func() { e.remove(&end) }, true
}

func (e *Ends) remove(end *func()) {
	e.mu.Lock()
	delete(e.funcs, end)
	drained := e.drainedLocked()
	e.mu.Unlock()
	if drained != nil {
		drained()
	}
}

// drainedLocked is what Drain asked to be told, once nothing is registered and no Run runs.
func (e *Ends) drainedLocked() func() {
	if e.drained == nil || len(e.funcs) != 0 || e.over != nil {
		return nil
	}
	drained := e.drained
	e.drained, e.ran = nil, true
	return drained
}

// Drain calls drained once, when nothing is registered any more, at once where nothing is: what was registered has ended
// of itself. Nothing is taken after. A Run that comes first tells nothing.
func (e *Ends) Drain(drained func()) {
	e.mu.Lock()
	e.drained = drained
	now := e.drainedLocked()
	e.mu.Unlock()
	if now != nil {
		now()
	}
}

// Run runs what is registered, side by side, and returns when all of it has. A Run that comes while another runs waits
// for it.
func (e *Ends) Run() {
	e.mu.Lock()
	e.ran = true
	if over := e.over; over != nil {
		e.mu.Unlock()
		<-over
		return
	}
	over := make(chan struct{})
	e.over = over
	funcs := e.funcs
	e.funcs = nil
	e.mu.Unlock()
	var wg sync.WaitGroup
	for end := range funcs {
		wg.Go(*end)
	}
	wg.Wait()
	close(over)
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

type refusedRequestError struct{ error }

func (e refusedRequestError) Unwrap() error { return e.error }

// RequestRefused lets a package that cannot import this one ask for the evidence.
func (refusedRequestError) RequestRefused() bool { return true }

// RefuseRequest closes a request body and marks its error. Call it only when
// the request was refused without passing it on to the next transport.
func RefuseRequest(req *http.Request, err error) error {
	if req.Body != nil {
		_ = req.Body.Close()
	}
	return refusedRequestError{err}
}

// RequestRefused reports explicit refusal evidence, not an HTTP status code.
func RequestRefused(err error) bool {
	var refused refusedRequestError
	return errors.As(err, &refused)
}

type cutRequestError struct{ error }

func (e cutRequestError) Unwrap() error { return e.error }

// CutRequest is the error of a request that was on its way when the identity it ran under ended: it may have reached the
// server. err says why, so that it does not read as a cancel of whoever asked.
func CutRequest(err error) error { return cutRequestError{err} }

// RequestCut reports whether err comes from a request that CutRequest describes.
func RequestCut(err error) bool {
	var cut cutRequestError
	return errors.As(err, &cut)
}

// IsUpgrade reports whether req asks for an upgraded connection (an exec, attach or port-forward stream). client-go adds the Upgrade header of
// SPDY below the wrappers of a configuration, so what is seen here is the header that names the streaming protocols (both SPDY and WebSocket
// set one before the request goes down) as well as the Upgrade header itself.
func IsUpgrade(req *http.Request) bool {
	h := req.Header
	return h.Get("Upgrade") != "" || len(h[httpstream.HeaderProtocolVersion]) > 0 || len(h[wsstream.WebSocketProtocolHeader]) > 0
}
