// Package checktrace instruments only the serial requests of a connection check.
package checktrace

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"go.opentelemetry.io/otel/trace"
	"k8s.io/client-go/util/flowcontrol"
)

type key struct{}

// Each operation owns its own attempt sequence, including client-go retries.
// No state lives on the shared transport or token bucket.
type operation struct {
	repeated bool
	bodyDone time.Time
}

func WithOperation(ctx context.Context) context.Context {
	if !trace.SpanFromContext(ctx).IsRecording() {
		return ctx
	}
	return context.WithValue(ctx, key{}, new(operation))
}

type Limiter struct{ flowcontrol.RateLimiter }

func (l Limiter) Wait(ctx context.Context) error {
	if ctx.Value(key{}) != nil {
		_, span := diag.Tracer().Start(ctx, "kubernetes.connection.limiter")
		defer span.End()
	}
	return l.RateLimiter.Wait(ctx)
}

func RoundTrip(base http.RoundTripper, req *http.Request) (*http.Response, error) {
	ctx := req.Context()
	op, _ := ctx.Value(key{}).(*operation)
	if op == nil {
		return base.RoundTrip(req)
	}
	name := "kubernetes.connection.request"
	// net/http populates Response on a redirect, not on a fresh retry.
	if op.repeated && req.Response == nil {
		name = "kubernetes.connection.retry"
	}
	op.repeated = true
	op.bodyDone = time.Time{}
	_, span := diag.Tracer().Start(ctx, name)
	resp, err := base.RoundTrip(req)
	span.End()
	if err == nil && resp.Body != nil {
		_, response := diag.Tracer().Start(ctx, "kubernetes.connection.response")
		resp.Body = &responseBody{ReadCloser: resp.Body, span: response, op: op}
	}
	return resp, err
}

type responseBody struct {
	io.ReadCloser
	span trace.Span
	op   *operation
}

func (b *responseBody) Close() error {
	err := b.ReadCloser.Close()
	b.op.bodyDone = time.Now()
	b.span.End(trace.WithTimestamp(b.op.bodyDone))
	return err
}

// StartDecode times explicit Result.Into calls without attaching response data.
func StartDecode(ctx context.Context) trace.Span {
	_, span := diag.Tracer().Start(ctx, "kubernetes.connection.decode")
	return span
}

// The generated Namespace.Get hides Result.Into. Measure the client-go tail
// from the bounded body close through the typed decode, including its buffered
// copy and status handling. A failed send has no body and no decode phase.
func FinishTypedRead(ctx context.Context) {
	op, _ := ctx.Value(key{}).(*operation)
	if op != nil && !op.bodyDone.IsZero() {
		// Capture both edges in wall time before creating the retrospective
		// span. Independent monotonic-to-wall projections can cross its parent.
		end := time.Now()
		_, span := diag.Tracer().Start(ctx, "kubernetes.connection.decode", trace.WithTimestamp(op.bodyDone))
		span.End(trace.WithTimestamp(end))
		op.bodyDone = time.Time{}
	}
}

func Pause(ctx context.Context, delay time.Duration, pause func(context.Context, time.Duration) error) error {
	if ctx.Value(key{}) != nil {
		_, span := diag.Tracer().Start(ctx, "kubernetes.connection.backoff")
		defer span.End()
	}
	return pause(ctx, delay)
}
