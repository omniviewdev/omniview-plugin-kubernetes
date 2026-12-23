package resource

import (
	"context"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// nativeCRUDCall traces one native Kubernetes get/list/create/update/delete.
// Its span carries the kind class, the scope class and counts; never a kind, namespace or object name, a body, a selector or API error text.
type nativeCRUDCall struct {
	span       trace.Span
	verb       string
	resource   string
	namespace  string
	id         string
	startedAt  time.Time
	isMutation bool
	// dryRun is a write that was only tried: it is no write, and its failure is no failed write.
	dryRun bool
}

// tried marks the call as a dry run.
func (c *nativeCRUDCall) tried() {
	c.dryRun = true
	c.span.SetAttributes(attribute.Bool("dry_run", true))
}

// nativeCRUDVerb maps a mutation operation to a span verb from a closed set.
func nativeCRUDVerb(operation string) string {
	switch operation {
	case "create", "update", "delete":
		return operation
	default:
		return "mutate"
	}
}

func nativeScopeNamespace(scope []resourcev2.ScopeEntry) string {
	for _, entry := range scope {
		if entry.Dimension == "namespace" {
			return entry.Value
		}
	}
	return ""
}

// nativeCRUDSpanName is the name of the span of a verb: one constant per verb of the closed set.
func nativeCRUDSpanName(verb string) string {
	switch verb {
	case "get":
		return "kubernetes.resource.get"
	case "list":
		return "kubernetes.resource.list"
	case "create":
		return "kubernetes.resource.create"
	case "update":
		return "kubernetes.resource.update"
	case "delete":
		return "kubernetes.resource.delete"
	default:
		return "kubernetes.resource.mutate"
	}
}

func startNativeCRUD(ctx context.Context, verb, resourceType string, gvr schema.GroupVersionResource, namespaced bool, namespace, id string) (context.Context, *nativeCRUDCall) {
	ctx, span := diag.Tracer().Start(ctx, nativeCRUDSpanName(verb))
	span.SetAttributes(diag.KindClass(gvr.Group), diag.Scope(namespaced, namespace))
	return ctx, &nativeCRUDCall{
		span: span, verb: verb, resource: resourceType, namespace: namespace, id: id,
		startedAt: time.Now(), isMutation: verb == "create" || verb == "update" || verb == "delete" || verb == "mutate",
	}
}

// end closes the span with the classified outcome and writes the per-call log.
func (c *nativeCRUDCall) end(err error, extra ...attribute.KeyValue) {
	elapsed := time.Since(c.startedAt)
	c.span.SetAttributes(extra...)
	c.span.SetAttributes(attribute.Int64("duration_ms", elapsed.Milliseconds()))
	class := diag.EndSpan(c.span, err, false)
	// The object's namespace and name stay on the local Debug lines; the Error line is shipped.
	object := []any{"namespace", c.namespace, "resource_id", c.id}
	fields := []any{"operation", c.verb, "resource_type", c.resource, "duration_ms", elapsed.Milliseconds()}
	for _, kv := range extra {
		fields = append(fields, string(kv.Key), kv.Value.AsInterface())
	}
	fields = append(fields, class.LogFields()...)
	if c.dryRun {
		fields = append(fields, "dry_run", true)
	}
	log := zap.S().Named("native")
	switch {
	case class.Outcome == "failure" && c.dryRun:
		log.Debugw("native resource dry run failed", object...)
		log.Warnw("native resource dry run failed", fields...)
	case class.Outcome == "failure" && c.isMutation:
		log.Debugw("native resource mutation failed", object...)
		log.Errorw("native resource mutation failed", fields...)
	case class.Outcome == "failure":
		log.Debugw("native resource read failed", append(fields, object...)...)
	default:
		log.Debugw("native resource call", append(fields, object...)...)
	}
}
