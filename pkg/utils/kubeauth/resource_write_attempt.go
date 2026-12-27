package kubeauth

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptrace"
	"sync"
	"sync/atomic"

	"github.com/omniview/kubernetes/pkg/internal/checktrace"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/utils/tie"
)

type resourceWriteAttemptKey struct{}

// ResourceWriteAttempt tracks dispatch of a single generated client-go write.
// Read it only after the synchronous write returns.
type ResourceWriteAttempt struct {
	transport    *resourceResponseTransport
	possiblySent bool
}

// TrackResourceWrite scopes observation to one write through the given HTTP
// client. Pass the resulting context only to that write, and only when the
// caller knows client-go uses this exact client. Other transports cannot prove
// that client-go rejected a request before making its HTTP call.
func TrackResourceWrite(ctx context.Context, client *http.Client) (context.Context, *ResourceWriteAttempt) {
	if client == nil {
		return ctx, nil
	}
	transport, ok := client.Transport.(*resourceResponseTransport)
	if !ok || transport == nil {
		return ctx, nil
	}
	attempt := &ResourceWriteAttempt{transport: transport}
	return context.WithValue(ctx, resourceWriteAttemptKey{}, attempt), attempt
}

// NotSent reports positive pre-dispatch evidence for a tracked write. A nil
// attempt is untracked and cannot establish that the write was not sent.
func (a *ResourceWriteAttempt) NotSent() bool {
	return a != nil && !a.possiblySent
}

func (t *resourceResponseTransport) roundTripWriteObserved(req *http.Request) (*http.Response, error) {
	base := t.WrappedRoundTripper()
	attempt, _ := req.Context().Value(resourceWriteAttemptKey{}).(*ResourceWriteAttempt)
	if attempt != nil && attempt.transport != t {
		attempt = nil
	}
	return roundTripSeen(base, req, attempt, t.isReviewCreate(req))
}

// seenTransport has the run of an action know of the writes that go out through a client without the budgets of
// resourceResponseTransport.
type seenTransport struct{ base http.RoundTripper }

func (t *seenTransport) WrappedRoundTripper() http.RoundTripper { return t.base }

func (t *seenTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return roundTripSeen(t.base, req, nil, false)
}

// roundTripSeen sends a request. A write is told to the run of its context before it is handed out, and taken back only
// where nothing left. attempt is told the same, if somebody tracks this one request.
func roundTripSeen(base http.RoundTripper, req *http.Request, attempt *ResourceWriteAttempt, review bool) (*http.Response, error) {
	harmless, err := review, error(nil)
	if !harmless {
		if harmless, err = writeoutcome.Harmless(req); err != nil {
			return nil, tie.RefuseRequest(req, err)
		}
	}
	reads := req.Method == http.MethodGet || req.Method == http.MethodHead
	if harmless && (reads || attempt == nil) {
		if reads {
			return checktrace.RoundTrip(base, req)
		}
		return base.RoundTrip(req)
	}
	if err := req.Context().Err(); err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}
	back := func() {}
	if !harmless {
		if back, err = writeoutcome.Sending(req.Context()); err != nil {
			return nil, tie.RefuseRequest(req, err)
		}
	}
	observation := &writeConnectionObservation{}
	trace := &httptrace.ClientTrace{
		GotConn:          func(httptrace.GotConnInfo) { observation.connected.Store(true) },
		WroteHeaders:     func() { observation.connected.Store(true) },
		WroteRequest:     func(httptrace.WroteRequestInfo) { observation.connected.Store(true) },
		DNSDone:          func(info httptrace.DNSDoneInfo) { observation.noteFailure(info.Err) },
		ConnectDone:      func(_, _ string, err error) { observation.noteFailure(err) },
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) { observation.noteFailure(err) },
	}
	response, err := base.RoundTrip(req.WithContext(httptrace.WithClientTrace(req.Context(), trace)))
	if response == nil && (tie.RequestRefused(err) || observation.failedBeforeConnection(err)) {
		back()
	} else if attempt != nil {
		attempt.possiblySent = true
	}
	return response, err
}

type writeConnectionObservation struct {
	connected atomic.Bool
	mu        sync.Mutex
	failures  []error
}

func (o *writeConnectionObservation) noteFailure(err error) {
	if err != nil {
		o.mu.Lock()
		o.failures = append(o.failures, err)
		o.mu.Unlock()
	}
}

func (o *writeConnectionObservation) failedBeforeConnection(err error) bool {
	if err == nil || o.connected.Load() {
		return false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	// A missing connection event is not enough: a custom transport may not
	// report any trace events. Require the actual DNS, dial or handshake error.
	for _, failure := range o.failures {
		if errors.Is(err, failure) {
			return !o.connected.Load()
		}
	}
	return false
}
