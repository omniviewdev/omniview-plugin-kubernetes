package resourcers

import (
	"context"
	"errors"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

type rolloutDiagnostic struct {
	span                                            trace.Span
	log                                             *zap.SugaredLogger
	action, stage, operation                        string
	connection, resourceType, resourceID, namespace string
	observationErr                                  error
	preview                                         bool

	kind string
	// replaced says that another rollout took the place of the one that is followed.
	replaced bool
	// told is the last progress, noContact since when no read succeeded, and silent that this was told.
	told      *resource.ActivityPresentation
	noContact time.Time
	silent    bool
	// again tells the observations when to read next after a failure, and tries counts the failures.
	again chan time.Duration
	tries int
	// read is the version of the workload whose Pods were read last.
	read string
	// waits is what the rollout waited for when it was read last, where it is known.
	waits string
}

func startRolloutDiagnostic(ctx context.Context, log *zap.SugaredLogger, kind, action string, preview bool, input resource.ActionRequest) (context.Context, *rolloutDiagnostic) {
	ctx, span := startActionSpan(ctx, kind, action, preview)
	namespace, _ := nativeRequestNamespace(input.Reference.Address.Scope)
	resourceType, title := "", ""
	switch kind {
	case "deployment":
		resourceType, title = "k8s:apps/deployments", "Deployment"
	case "statefulset":
		resourceType, title = "k8s:apps/statefulsets", "StatefulSet"
	case "daemonset":
		resourceType, title = "k8s:apps/daemonsets", "DaemonSet"
	}
	return ctx, &rolloutDiagnostic{span: span, log: log, action: action, preview: preview, stage: "validation", operation: "validate",
		connection: input.Route.Connection, resourceType: resourceType, resourceID: input.Reference.Address.ID, namespace: namespace, kind: title, again: make(chan time.Duration, 1)}
}

func (d *rolloutDiagnostic) observationLost(ctx context.Context, stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], cause error) error {
	if errors.Is(cause, errRolloutTargetChanged) {
		return d.endReplaced(ctx, stream)
	}
	if err := sendUnknownActionOutcome(ctx, stream, rolloutObservationLostMessage); err != nil {
		if context.Cause(ctx) == errRolloutObservationDeadline {
			// The SDK can send the terminal event after our observation context expires.
			message := rolloutObservationLostMessage
			if d.waits != "" && d.noContact.IsZero() {
				message = d.waits
			}
			return unknownNativeWriteOutcome(cause, message)
		}
		return err
	}
	d.observationErr = cause
	return nil
}

// endReplaced says that the rollout is over because a newer one took its place, which is no loss of contact.
func (d *rolloutDiagnostic) endReplaced(ctx context.Context, stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]) error {
	select {
	case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{
		Type:     sdkaction.EventCancelled,
		Activity: &resource.ActivityPresentation{Title: "Restart " + d.kind + " " + d.resourceID, Message: rolloutReplacedMessage},
	}:
		d.replaced = true
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// goesOn says whether a rollout is followed on after a read of it failed. The answer of a server that refuses the read
// for good ends it. One that nobody hears from is asked for rolloutContactWindow, and a second failure is told.
func (d *rolloutDiagnostic) goesOn(ctx context.Context, stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], err error) bool {
	if errors.Is(err, errRolloutTargetChanged) || errors.Is(err, errRolloutWatchClosed) || errors.Is(err, errRolloutUnexpected) ||
		apierrors.IsForbidden(err) || apierrors.IsNotFound(err) || ctx.Err() != nil {
		return false
	}
	first := d.noContact.IsZero()
	if first {
		d.noContact = time.Now()
	}
	if time.Since(d.noContact) >= rolloutContactWindow {
		return false
	}
	if !first && !d.silent && d.told != nil {
		said := *d.told
		said.Message = rolloutNoContactMessage
		select {
		case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventProgress, Activity: &said}:
			d.silent = true
		case <-ctx.Done():
			return false
		}
	}
	d.tries++
	select {
	case d.again <- min(time.Second<<min(d.tries-1, 4), rolloutSlowest*time.Second):
	default: // It is on its way already.
	}
	return true
}

// unchanged says that the Pods of a workload need no read: it is as it was when they were read, and not complete, so
// that they alone cannot end the rollout.
func (d *rolloutDiagnostic) unchanged(workload rolloutWorkload, complete bool) bool {
	return !complete && d.noContact.IsZero() && d.read != "" && d.read == workload.GetResourceVersion()
}

// heard ends a silence, and says whether it was told, so that the progress has to be told again.
func (d *rolloutDiagnostic) heard() bool {
	told := d.silent
	d.noContact, d.silent, d.tries = time.Time{}, false, 0
	return told
}

func (d *rolloutDiagnostic) finish(err error) {
	defer d.span.End()
	if d.replaced {
		err = context.Canceled
	}
	if d.observationErr != nil {
		err = d.observationErr
	}
	classification := diag.ClassifyError(err, d.stage == "validation")
	outcome, class, reason, status := classification.Outcome, classification.Class, classification.Reason, classification.StatusCode
	var unknown interface{ ActionOutcomeUnknown() bool }
	if d.observationErr != nil || (errors.As(err, &unknown) && unknown.ActionOutcomeUnknown()) {
		outcome = "unknown"
	}
	if err != nil {
		d.span.SetStatus(codes.Error, class)
	}
	attrs := []attribute.KeyValue{attribute.String("plugin", "kubernetes"),
		attribute.String("stage", d.stage), attribute.String("operation", d.operation), attribute.String("outcome", outcome)}
	fields := []interface{}{"plugin", "kubernetes", "resource_type", d.resourceType, "mode", diag.ActionMode(d.preview).Value.AsString(), "connection", d.connection, "resource_id", d.resourceID, "resource_namespace", d.namespace, "action", d.action, "stage", d.stage, "operation", d.operation, "outcome", outcome}
	if err != nil {
		attrs = append(attrs, attribute.String("error.class", class))
		fields = append(fields, "error_class", class)
		if class == "kubernetes" {
			attrs = append(attrs, attribute.Int("k8s.status_code", status), attribute.String("k8s.reason", reason))
			fields = append(fields, "k8s_status_code", status, "k8s_reason", reason)
		}
	}
	d.span.SetAttributes(attrs...)
	if d.span.SpanContext().IsValid() {
		fields = append(fields, "trace_id", d.span.SpanContext().TraceID().String(), "span_id", d.span.SpanContext().SpanID().String())
	}
	d.log.Infow("Workload action finished", fields...)
}
