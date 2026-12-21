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
	switch req.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return checktrace.RoundTrip(base, req)
	}
	attempt, _ := req.Context().Value(resourceWriteAttemptKey{}).(*ResourceWriteAttempt)
	if attempt == nil || attempt.transport != t {
		return base.RoundTrip(req)
	}
	if err := req.Context().Err(); err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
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
	if response != nil || (!tie.RequestRefused(err) && !observation.failedBeforeConnection(err)) {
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
