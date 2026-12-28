// Package diag holds the small, fixed set of in-plugin measurements this
// plugin reports to the host through plugin-sdk diagnostics. Every attribute
// value comes from a closed vocabulary defined here; never add cluster names,
// namespaces, resource names, paths, queries or error text.
package diag

import (
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

var (
	// apiDuration also carries the call count (its _count), by operation and outcome. It is an exponential histogram in milliseconds.
	apiDuration, _  = sdkdiag.Default().ExpHistogram("omniview.plugin.self.api.duration", "ms")
	watchStreams, _ = sdkdiag.Default().Gauge("omniview.plugin.self.watch.streams", "{stream}")
	forwards, _     = sdkdiag.Default().Counter("omniview.plugin.self.portforward.sessions", "{session}")

	watchMu     sync.Mutex
	openWatches int64
)

// addWatches adjusts the open-watch count and publishes it under one lock so
// concurrent opens and closes cannot leave a stale value in the gauge.
func addWatches(n int64) {
	watchMu.Lock()
	defer watchMu.Unlock()
	openWatches += n
	watchStreams.Set(float64(openWatches), attr(sdkdiag.KeyState, "open"))
}

func attr(key sdkdiag.Key, value string) sdkdiag.Attr { return sdkdiag.Attr{Key: key, Value: value} }

// Transport times Kubernetes API calls by operation class and outcome class
// and tracks open watch streams. It never inspects URLs beyond the method and
// the watch flag, and records nothing about what was requested.
func Transport(base http.RoundTripper) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return &transport{base: base}
}

type transport struct{ base http.RoundTripper }

// WrappedRoundTripper lets client-go utilities (for example
// utilnet.CloseIdleConnectionsFor) reach the underlying transport.
func (t *transport) WrappedRoundTripper() http.RoundTripper { return t.base }

// CloseIdleConnections closes idle connections on the wrapped transport.
func (t *transport) CloseIdleConnections() {
	if c, ok := t.base.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

func operation(req *http.Request) string {
	if req.Method == http.MethodGet && req.URL != nil {
		if watch := req.URL.Query().Get("watch"); watch == "true" || watch == "1" {
			return "watch"
		}
	}
	switch req.Method {
	case http.MethodGet, http.MethodHead:
		return "read"
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		return "write"
	case http.MethodDelete:
		return "delete"
	}
	return "other"
}

// durationOperation folds the operation classes into the three that fit the SDK's 16 series per metric with the five outcomes: any method that is neither a read nor a delete changes state, so "other" counts as a write.
func durationOperation(op string) string {
	if op == "other" {
		return "write"
	}
	return op
}

func outcome(status int, err error) string {
	switch {
	case err != nil:
		return "failed"
	case status == http.StatusTooManyRequests:
		return "throttled"
	case status >= 500:
		return "server_error"
	case status >= 400:
		return "client_error"
	}
	return "ok"
}

func (t *transport) RoundTrip(req *http.Request) (*http.Response, error) {
	op := operation(req)
	start := time.Now()
	var resp *http.Response
	var err error
	if read, _ := req.Context().Value(readKey{}).(*resourceRead); read != nil && req.Method == http.MethodGet {
		resp, err = read.roundTrip(t.base, req)
	} else {
		resp, err = t.base.RoundTrip(req)
	}
	status := 0
	if resp != nil {
		status = resp.StatusCode
	}
	if op != "watch" { // a watch lasts as long as it is open, which says nothing about latency
		apiDuration.Observe(float64(time.Since(start).Nanoseconds())/1e6, attr(sdkdiag.KeyOperation, durationOperation(op)), attr(sdkdiag.KeyOutcome, outcome(status, err)))
	}
	if op == "watch" && err == nil && resp != nil && resp.Body != nil {
		addWatches(1)
		resp.Body = &watchBody{ReadCloser: resp.Body}
	}
	return resp, err
}

type watchBody struct {
	io.ReadCloser
	closed atomic.Bool
}

func (b *watchBody) Close() error {
	if b.closed.CompareAndSwap(false, true) {
		addWatches(-1)
	}
	return b.ReadCloser.Close()
}

// ConnectionChecked records the result of a connection check as a connection event, and moves the plugin's health when the connection stops or starts answering. The state it resolved to stays on the span; the metric keeps the closed outcome set. The ID never leaves this package.
func ConnectionChecked(id string, code types.ConnectionStatusCode) {
	connectionHealth(id, types.ConnectionStatusCode(strings.ToUpper(string(code))))
	switch strings.ToLower(string(code)) {
	case "connected":
		connectionEvent("check", "success")
	case "timeout":
		connectionEvent("check", "timeout")
	case "unauthorized", "forbidden", "not_found", "error", "unavailable", "failed":
		connectionEvent("check", "failure")
	default:
		connectionEvent("check", "other")
	}
}

// PortForward records a port-forward session transition: started, failed or ended.
func PortForward(state string) { forwards.Add(1, attr(sdkdiag.KeyState, state)) }
