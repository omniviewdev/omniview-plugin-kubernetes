package diag

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

type readKey struct{}

type resourceRead struct {
	operation string
	kind      string
	attempt   atomic.Int64
}

// ResourceRead scopes the attempt counter to one client-go operation, not the
// lifetime of a source, a namespace fan-out or a paginated enumeration.
func ResourceRead(ctx context.Context, gvr schema.GroupVersionResource, operation string) context.Context {
	switch operation {
	case "get", "list", "watch":
		return context.WithValue(ctx, readKey{}, &resourceRead{operation: operation, kind: readKind(gvr)})
	default:
		return ctx
	}
}

func readKind(gvr schema.GroupVersionResource) string {
	switch gvr.Group {
	case "":
		switch gvr.Resource {
		case "pods", "services", "namespaces", "nodes":
			return gvr.Resource[:len(gvr.Resource)-1]
		}
	case "apps":
		switch gvr.Resource {
		case "deployments", "statefulsets", "daemonsets", "replicasets":
			return gvr.Resource[:len(gvr.Resource)-1]
		}
	case "batch":
		switch gvr.Resource {
		case "jobs", "cronjobs":
			return gvr.Resource[:len(gvr.Resource)-1]
		}
	}
	return "other"
}

// Stop at headers. In particular, a successful watch can own its body for hours.
func (r *resourceRead) roundTrip(base http.RoundTripper, req *http.Request) (*http.Response, error) {
	ctx, span := otel.Tracer(TracerName).Start(req.Context(), "kubernetes.resource.request", trace.WithSpanKind(trace.SpanKindClient))
	defer span.End()
	attempt := r.attempt.Add(1)
	resp, err := base.RoundTrip(req.WithContext(ctx))
	if !span.IsRecording() {
		return resp, err
	}
	span.SetAttributes(
		attribute.String("plugin_id", "kubernetes"),
		attribute.String("omniview.op.name", r.operation),
		attribute.String("omniview.resource.kind", r.kind),
		attribute.String("http.request.method", http.MethodGet),
		attribute.Int64("attempt", attempt),
	)
	status := 0
	if resp != nil {
		status = resp.StatusCode
		span.SetAttributes(attribute.Int("http.response.status_code", status))
	}
	if err == nil && status < 400 {
		span.SetAttributes(attribute.String("omniview.outcome", "success"))
	} else {
		class, code := readFailure(status, err)
		outcome := "error"
		if class == "canceled" {
			outcome = "canceled"
		} else {
			span.SetStatus(codes.Error, class)
		}
		span.SetAttributes(attribute.String("omniview.outcome", outcome), attribute.String("error.type", class), attribute.String("omniview.error.code", code))
	}
	return resp, err
}

func readFailure(status int, err error) (string, string) {
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled", "CANCELED"
	case errors.Is(err, context.DeadlineExceeded), status == 408, status == 504:
		return "timeout", "TIMEOUT"
	case status == 401:
		return "unauthorized", "UNAUTHORIZED"
	case status == 403:
		return "forbidden", "FORBIDDEN"
	case status == 404:
		return "not_found", "NOT_FOUND"
	case status == 409, status == 410:
		return "conflict", "CONFLICT"
	case status == 400, status == 422:
		return "invalid", "INVALID_REQUEST"
	case status == 500:
		return "internal", "INTERNAL"
	case err != nil, status == 429, status >= 500:
		return "unavailable", "UNAVAILABLE"
	default:
		return "unknown", "UNKNOWN"
	}
}
