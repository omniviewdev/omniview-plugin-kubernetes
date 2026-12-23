package resourcers

import (
	"context"
	"errors"

	"github.com/omniview/kubernetes/pkg/diag"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
)

type nativeActionTelemetry struct {
	span                           trace.Span
	log                            *zap.SugaredLogger
	action, kind, stage, operation string
	connection, id, namespace      string
	preview                        bool
}

// nativeKindGroup is the API group of the kinds that take part in the native actions, by the kind name of their telemetry.
func nativeKindGroup(kind string) string {
	switch kind {
	case "cronjob":
		return "batch"
	case "deployment", "statefulset", "daemonset":
		return "apps"
	default:
		return ""
	}
}

// startActionSpan starts the span of one action. Its name is constant: the action, the kind class and the mode are attributes of declared values.
func startActionSpan(ctx context.Context, kind, action string, preview bool) (context.Context, trace.Span) {
	return diag.Tracer().Start(ctx, "kubernetes.action", trace.WithAttributes(
		diag.OpName(action), diag.KindClass(nativeKindGroup(kind)), diag.ActionMode(preview)))
}

func startNativeActionTelemetry(ctx context.Context, log *zap.SugaredLogger, kind string, input resource.ActionRequest) (context.Context, *nativeActionTelemetry) {
	return startActionTelemetry(ctx, log, kind, input, false)
}

// startPreviewTelemetry is startNativeActionTelemetry for the dry run of an action. Its
// span and its log line carry the mode "preview", so that a dry run is never taken for
// the run, and neither carries a value of the object or a message of the cluster.
func startPreviewTelemetry(ctx context.Context, log *zap.SugaredLogger, kind string, input resource.ActionRequest) (context.Context, *nativeActionTelemetry) {
	return startActionTelemetry(ctx, log, kind, input, true)
}

func startActionTelemetry(ctx context.Context, log *zap.SugaredLogger, kind string, input resource.ActionRequest, preview bool) (context.Context, *nativeActionTelemetry) {
	ctx, span := startActionSpan(ctx, kind, input.Action, preview)
	namespace, _ := nativeRequestNamespace(input.Reference.Address.Scope)
	return ctx, &nativeActionTelemetry{span: span, log: log, kind: kind, action: input.Action, connection: input.Route.Connection, id: input.Reference.Address.ID, namespace: namespace, stage: "validation", operation: "validate", preview: preview}
}

func (t *nativeActionTelemetry) finish(err error) {
	defer t.span.End()
	classification := diag.ClassifyError(err, t.stage == "validation")
	outcome, class, reason, status := classification.Outcome, classification.Class, classification.Reason, classification.StatusCode
	if err != nil {
		var unknown interface{ ActionOutcomeUnknown() bool }
		if errors.As(err, &unknown) && unknown.ActionOutcomeUnknown() {
			outcome = "unknown"
		}
		t.span.SetStatus(codes.Error, class)
	}
	resourceType := "k8s:/nodes"
	if t.kind == "cronjob" {
		resourceType = "k8s:batch/cronjobs"
	} else if t.kind == "pod" {
		resourceType = "k8s:/pods"
	}
	attrs := []attribute.KeyValue{attribute.String("plugin", "kubernetes"), attribute.String("stage", t.stage), attribute.String("operation", t.operation), attribute.String("outcome", outcome)}
	fields := []interface{}{"action", t.action, "mode", diag.ActionMode(t.preview).Value.AsString(), "plugin", "kubernetes", "resource_type", resourceType, "stage", t.stage, "operation", t.operation, "outcome", outcome}
	fields = append(fields, "connection", t.connection, "resource_id", t.id, "namespace", t.namespace)
	if err != nil {
		attrs = append(attrs, attribute.String("error.class", class))
		fields = append(fields, "error_class", class)
		if class == "kubernetes" {
			attrs = append(attrs, attribute.Int("k8s.status_code", status), attribute.String("k8s.reason", reason))
			fields = append(fields, "k8s_status_code", status, "k8s_reason", reason)
		}
	}
	t.span.SetAttributes(attrs...)
	if t.span.SpanContext().IsValid() {
		fields = append(fields, "trace_id", t.span.SpanContext().TraceID().String(), "span_id", t.span.SpanContext().SpanID().String())
	}
	t.log.Infow("Kubernetes action finished", fields...)
}
