package credentials

import (
	"context"
	"io"
	"net/http"
	"slices"
	"sync"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// Ended means this, for every kind of stream that runs under an identity (a port forward, a terminal, a log follow, an
// exec): not a byte more goes out under it, and only then does what ended it go on, which is the start that binds a
// credential, or the drop of one. So a stream stays registered until its teardown is over, however it came to end, and
// whoever ends the lifetime it is of waits for that teardown, also one that already runs. What a stream holds open is
// registered with the Ends of its session (tie.Session).
//
// streams are what is ended together: the sessions that were opened under one identity of a connection. For a holder, they are
// the responses whose bodies are still being read (a watch, a log follow), and the contexts of the streams that the plugin opened
// with Scope (an exec, attach or shell session: an upgraded connection is the property of its executor, which the transport does
// not get back), and they end when its credential is dropped. For the registry, they are the sessions that run as the file's
// identity (FileIdentitySession), and they end when the connection stops signing in that way.
//
// A holder's streams belong to one lifetime of the credential, from the first token that was installed until the drop. A token that
// replaces another (a rotation of the credential) is the same lifetime, so a stream that was opened under the one that was replaced
// goes on until it ends of itself: it is bounded by the stream, not by the rotation.
type streams struct {
	mu    sync.Mutex
	ended bool
	live  map[*stream]struct{}
	// over is closed once all that was live when the lifetime ended is over.
	over chan struct{}
}

// stream is one thing that the end of a lifetime ends.
type stream struct{ end func() }

func newStreams() *streams {
	return &streams{live: make(map[*stream]struct{}), over: make(chan struct{})}
}

// endAll ends the lifetimes side by side, and returns when all are over.
func endAll(lives []*streams) {
	var wg sync.WaitGroup
	for _, life := range lives {
		wg.Go(life.end)
	}
	wg.Wait()
}

// unfinished is the lifetimes that are not over yet.
func unfinished(lives []*streams) []*streams {
	return slices.DeleteFunc(lives, func(s *streams) bool {
		select {
		case <-s.over:
			return true
		default:
			return false
		}
	})
}

// add registers end, which the end of the lifetime calls, and returns what remove takes it back with. It returns nil when
// the lifetime has ended: the credential was dropped, and nothing may be opened under it.
func (s *streams) add(end func()) *stream {
	st := &stream{end: end}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return nil
	}
	s.live[st] = struct{}{}
	return st
}

// remove takes a stream that has ended of itself out of the lifetime.
func (s *streams) remove(st *stream) {
	s.mu.Lock()
	delete(s.live, st)
	s.mu.Unlock()
}

// end ends the lifetime, and everything that is registered with it, side by side, before it returns: a call that comes
// while another runs waits for it. It is safe to call more than once, and on nil.
func (s *streams) end() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.ended {
		s.mu.Unlock()
		<-s.over
		return
	}
	s.ended = true
	live := s.live
	s.live = nil
	s.mu.Unlock()
	var wg sync.WaitGroup
	for st := range live {
		wg.Go(st.end)
	}
	wg.Wait()
	close(s.over)
}

// track registers the body of a response, which the end of the lifetime closes: an HTTP/2 stream is reset and an HTTP/1
// connection is closed, and a Read that waits on it returns. It returns false, with the body closed, when the lifetime
// has ended.
func (s *streams) track(body io.ReadCloser) (io.ReadCloser, bool) {
	if body == nil || body == http.NoBody {
		return body, true
	}
	tracked := &trackedBody{ReadCloser: body, streams: s}
	tracked.stream = s.add(func() { _ = body.Close() })
	if tracked.stream == nil {
		_ = body.Close()
		return nil, false
	}
	return tracked, true
}

// trackedBody is a response body that leaves its lifetime when it is closed, or read to its end.
type trackedBody struct {
	io.ReadCloser
	streams *streams
	stream  *stream
}

func (b *trackedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		b.streams.remove(b.stream)
	}
	return n, err
}

func (b *trackedBody) Close() error {
	b.streams.remove(b.stream)
	return b.ReadCloser.Close()
}

// credential returns what a request needs of the holder: the Authorization header of the current token, the token it is of,
// and the lifetime that the request is registered with. It returns no token when the holder has none.
func (b *Bearer) credential() (header string, held *token, life *streams) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.held == nil {
		return "", nil, nil
	}
	return "Bearer " + string(b.held.secret), b.held, b.life
}

// Scope returns the context of a stream that the generation's clients open and that the transport does not hand back to be
// ended: an exec, attach or shell session is an upgraded connection that its executor owns, and ends when its context does.
// The context ends when parent ends, and when the credential that the stream is opened under is dropped (withdrawn, expired,
// revoked, or marked by the host as needing the user), before the drop returns. A rotation of the credential does not end it.
// The caller calls the function that it returns when the stream is over.
//
// While no credential is held there is nothing to open a stream under: the context has ended already, so that the stream is
// refused at once and nothing is sent. A credential that the host serves later is another lifetime, which a stream that was
// opened while none was held does not belong to.
func (b *Bearer) Scope(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, _, cancel := b.scope(parent)
	return ctx, cancel
}

// scope is Scope, with the Ends that the stream's connections are registered with.
func (b *Bearer) scope(parent context.Context) (context.Context, *tie.Ends, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	ends := &tie.Ends{}
	b.mu.RLock()
	life := b.life
	b.mu.RUnlock()
	if life == nil {
		cancel()
		return ctx, ends, cancel
	}
	st := life.add(func() {
		cancel()
		ends.Run()
	})
	if st == nil {
		cancel()
		return ctx, ends, cancel
	}
	// A stream that ends of itself is registered until what it holds is closed.
	context.AfterFunc(ctx, func() { ends.Drain(func() { life.remove(st) }) })
	return ctx, ends, cancel
}
