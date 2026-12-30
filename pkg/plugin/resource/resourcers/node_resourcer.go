package resourcers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/retry"
)

// NodeResourcer wraps KubernetesResourcerBase for CRUD and adds node-specific
// actions: cordon, uncordon, drain, add-taint, remove-taint, get-conditions.
type NodeResourcer struct {
	// Embed base for all CRUD operations (uses MetaAccessor which corev1.Node satisfies).
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewNodeResourcer creates a NodeResourcer for core::v1::Node.
func NewNodeResourcer(logger *zap.SugaredLogger, opts ...Option) *NodeResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		corev1.SchemeGroupVersion.WithResource("nodes"),
		opts...,
	)
	return &NodeResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("NodeResourcer"),
	}
}

// ====================== ACTION INTERFACE ====================== //

func (n *NodeResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "cordon",
			Keywords:     []string{"unschedulable"},
			Label:        "Cordon Node",
			Description:  "Mark the node as unschedulable",
			Icon:         "shield",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			ReversedBy:   "uncordon",
			Group:        "scheduling",
			Order:        10,
			Presentation: &sdkaction.Presentation{Primary: true},
			Availability: specFlagAvailability("kubernetes.object.v1/v1", "unschedulable", sdkaction.ConditionNotEquals, "The node is already cordoned."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		{
			ID:           "uncordon",
			Keywords:     []string{"schedulable"},
			Label:        "Uncordon Node",
			Description:  "Mark the node as schedulable",
			Icon:         "shield-check",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "scheduling",
			Order:        20,
			Presentation: &sdkaction.Presentation{Primary: true},
			Availability: specFlagAvailability("kubernetes.object.v1/v1", "unschedulable", sdkaction.ConditionEquals, "The node is already schedulable."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		{
			ID:           "drain",
			Keywords:     []string{"evict"},
			Label:        "Drain Node",
			Description:  "Cordon the node and evict eligible pods",
			Icon:         "arrow-down-to-line",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectDestructive,
			ReversedBy:   "uncordon",
			Group:        "maintenance",
			Order:        10,
			Cancellation: sdkaction.CancellationStop,
			Streaming:    true,
			FormState:    drainStateAction,
			// Its own timeout ends it before, and says what is left.
			DeadlineSeconds: sdkaction.MaxDeadlineSeconds,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Drain node {name}?",
				Message: "Cordons the node and evicts its pods: workloads can stop. With Delete emptyDir data on, the data in the pods' emptyDir volumes is lost. Force ignores disruption budgets. An evicted pod without an owner does not come back.",
				Label:   "Drain Node",
			},
			ParamsSchema: &sdkaction.Schema{
				// A person is not asked again after this form, so what the run does stands in it.
				Description: "Evicts the node's Pods; workloads can stop.",
				Properties: map[string]sdkaction.SchemaProperty{
					"gracePeriodSeconds": {Type: sdkaction.SchemaInteger, Title: "Grace period (s)", Minimum: sdkaction.Number("-1"), Maximum: sdkaction.Number("9223372036854775807"), Description: "Seconds that a pod has to stop. Default: each pod's own."},
					"ignoreDaemonSets":   {Type: sdkaction.SchemaBoolean, Title: "Ignore DaemonSets", Default: json.RawMessage(`true`), Description: "Skips DaemonSet pods."},
					"deleteEmptyDirData": {Type: sdkaction.SchemaBoolean, Title: "Delete emptyDir data", Default: json.RawMessage(`false`), Description: "The Pods' local data is lost. If off, a pod with emptyDir stops the drain."},
					"force":              {Type: sdkaction.SchemaBoolean, Title: "Force", Default: json.RawMessage(`false`), Description: "Deletes pods that fail eviction at once, also against disruption budgets. When a deletion is refused, the other pods still go."},
					"evictUnowned":       {Type: sdkaction.SchemaBoolean, Title: evictUnownedTitle, Default: json.RawMessage(`false`), Description: "Nothing starts them again elsewhere. If off, such a pod stops the drain before anything is changed."},
					"timeoutSeconds":     {Type: sdkaction.SchemaInteger, Title: "Timeout (s)", Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number(strconv.Itoa(drainLongest)), Default: json.RawMessage(strconv.Itoa(drainTimeout)), Description: "How long to wait for disruption budgets and for pods to stop."},
				},
				AdditionalProperties: new(false),
			},
		},
		drainStateDescriptor(),
		{
			ID:          "add-taint",
			Label:       "Add Taint",
			Description: "Add a taint to the node",
			Icon:        "plus",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectDestructive,
			Group:       "scheduling",
			Order:       30,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Add taint to node {name}?",
				Message: "This changes where workloads can run. A NoExecute taint can evict pods that do not tolerate it.",
				Label:   "Add Taint",
			},
			ParamsSchema: &sdkaction.Schema{
				Description: "NoExecute evicts Pods that do not tolerate it.",
				Properties: map[string]sdkaction.SchemaProperty{
					"key":    {Type: sdkaction.SchemaString, MinLength: new(uint64(1))},
					"value":  {Type: sdkaction.SchemaString},
					"effect": {Type: sdkaction.SchemaString, Enum: []string{"NoSchedule", "PreferNoSchedule", "NoExecute"}},
				},
				Required:             []string{"key", "effect"},
				AdditionalProperties: new(false),
			},
		},
		{
			ID:          "remove-taint",
			Label:       "Remove Taint",
			Description: "Remove a taint from the node",
			Icon:        "minus",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectDestructive,
			Group:       "scheduling",
			Order:       40,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Remove taint from node {name}?",
				Message: "This can allow new workloads to run on the node. If no effect is supplied, all taints with the selected key are removed.",
				Label:   "Remove Taint",
			},
			ParamsSchema: &sdkaction.Schema{
				Description: "With no effect, every taint with the key goes.",
				Properties: map[string]sdkaction.SchemaProperty{
					"key":    {Type: sdkaction.SchemaString, MinLength: new(uint64(1))},
					"effect": {Type: sdkaction.SchemaString, Enum: []string{"NoSchedule", "PreferNoSchedule", "NoExecute"}},
				},
				Required:             []string{"key"},
				AdditionalProperties: new(false),
			},
		},
		{
			ID:           "get-conditions",
			Label:        "Get Conditions",
			Description:  "Get node status conditions",
			Icon:         "activity",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        10,
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			OutputSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"success": {Type: sdkaction.SchemaBoolean},
					"data": {
						Type: sdkaction.SchemaObject,
						Properties: map[string]sdkaction.SchemaProperty{
							"conditions": {
								Type: sdkaction.SchemaArray,
								Items: &sdkaction.SchemaProperty{
									Type: sdkaction.SchemaObject,
									Properties: map[string]sdkaction.SchemaProperty{
										"type":               {Type: sdkaction.SchemaString},
										"status":             {Type: sdkaction.SchemaString},
										"reason":             {Type: sdkaction.SchemaString},
										"message":            {Type: sdkaction.SchemaString},
										"lastHeartbeatTime":  {Type: sdkaction.SchemaString},
										"lastTransitionTime": {Type: sdkaction.SchemaString},
									},
									Required:             []string{"type", "status", "reason", "message", "lastHeartbeatTime", "lastTransitionTime"},
									AdditionalProperties: new(false),
								},
							},
						},
						Required:             []string{"conditions"},
						AdditionalProperties: new(false),
					},
				},
				Required:             []string{"success", "data"},
				AdditionalProperties: new(false),
			},
		},
		nodeShellStartDescriptor(),
	}, nil
}

func (n *NodeResourcer) ExecuteAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	var telemetry *nativeActionTelemetry
	switch input.Action {
	case "cordon", "uncordon", "add-taint", "remove-taint", "get-conditions":
		ctx, telemetry = startNativeActionTelemetry(ctx, n.log, "node", input)
		defer func() { telemetry.finish(resultErr) }()
	}
	if _, err := nativeRequestNamespace(input.Reference.Address.Scope); err != nil {
		return resource.Value{}, err
	}
	switch input.Action {
	case "cordon":
		return n.executeCordon(ctx, client, input, true, telemetry)
	case "uncordon":
		return n.executeCordon(ctx, client, input, false, telemetry)
	case "drain":
		return resource.Value{}, resource.NewError("UNSUPPORTED", "Drain requires streaming execution")
	case drainStateAction:
		return drainState(ctx, client, input)
	case "add-taint", "remove-taint":
		change := n.executeAddTaint
		if input.Action == "remove-taint" {
			var asked []corev1.Taint
			change = func(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest, telemetry *nativeActionTelemetry) (resource.Value, error) {
				return n.executeRemoveTaint(ctx, client, input, telemetry, &asked)
			}
		}
		// A write replaces the whole list of taints, so it is held to the version that was read. Where another writer came between, the
		// node is read again, and what to do is decided from its list then.
		resultErr = retry.RetryOnConflict(retry.DefaultRetry, func() (err error) {
			result, err = change(ctx, client, input, telemetry)
			return err
		})
		return result, resultErr
	case "get-conditions":
		return n.executeGetConditions(ctx, client, input, telemetry)
	case nodeShellStartAction:
		return startNodeShell(ctx, input)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// PreviewAction answers a dry run of cordon and uncordon: the patch the write sends,
// sent with a server-side dry run. It is served for exactly the actions whose
// descriptor declares a preview, and never calls ExecuteAction. Drain and the taint
// actions are not one patch, and declare none.
func (n *NodeResourcer) PreviewAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (preview sdkaction.Preview, resultErr error) {
	ctx, telemetry := startPreviewTelemetry(ctx, n.log, "node", input)
	defer func() { telemetry.finish(resultErr) }()
	if _, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope); scopeErr != nil {
		return sdkaction.Preview{}, scopeErr
	}
	var patch nativePatch
	switch input.Action {
	case "cordon":
		patch = cordonPatch(input, true)
	case "uncordon":
		patch = cordonPatch(input, false)
	default:
		return sdkaction.Preview{}, resource.NewError("UNSUPPORTED", "This action does not answer a dry run")
	}
	telemetry.stage, telemetry.operation = "patching", "dry_run_node"
	return previewPatch(ctx, client.KubeClient.CoreV1().Nodes(), n.GroupVersionResource(),
		input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch)
}

func (n *NodeResourcer) StreamAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) error {
	if input.Action != "drain" {
		return resource.NewError("UNSUPPORTED", "Only drain supports streaming execution")
	}
	return n.executeDrain(ctx, client, input, stream)
}

// ====================== ACTION IMPLEMENTATIONS ====================== //

// executeCordon patches spec.unschedulable on the node.
func (n *NodeResourcer) executeCordon(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	unschedulable bool,
	telemetry *nativeActionTelemetry,
) (resource.Value, error) {
	telemetry.stage, telemetry.operation = "patching", "patch_node"
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.CoreV1().RESTClient())
	_, err := client.KubeClient.CoreV1().Nodes().Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType,
		cordonPatch(input, unschedulable).write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to patch node %s: %w", input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	verb := "cordoned"
	if !unschedulable {
		verb = "uncordoned"
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Node %s %s", input.Reference.Address.ID, verb),
	})
}

// executeDrain waits for selected pod incarnations to disappear; receipts report dispatch, not removal.
func (n *NodeResourcer) executeDrain(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation],
) (resultErr error) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.node.drain")
	defer span.End()
	stage, operation := "validation", "validate"
	failedPodName, failedPodNamespace := "", ""
	total, drained, skipped := 0, 0, 0
	selectionKnown, cordonKnown, cordoned := false, false, false
	var observationErr error
	defer func() {
		diagnosticErr := resultErr
		if observationErr != nil {
			diagnosticErr = observationErr
		}
		result := diag.ClassifyError(diagnosticErr, stage == "validation")
		outcome, classification, reason, status := result.Outcome, result.Class, result.Reason, result.StatusCode
		if observationErr != nil {
			outcome = "unknown"
		}
		if diagnosticErr != nil {
			span.SetStatus(codes.Error, classification)
		}
		attrs := []attribute.KeyValue{
			attribute.String("action", "drain"), attribute.String("plugin", "kubernetes"),
			attribute.String("resource.type", "k8s:/nodes"), attribute.String("stage", stage),
			attribute.String("operation", operation), attribute.String("outcome", outcome),
			attribute.Bool("selection.known", selectionKnown), attribute.Int("pods.selected", total),
			attribute.Int("pods.skipped", skipped), attribute.Int("pods.removed", drained),
			attribute.Bool("cordon.known", cordonKnown),
		}
		fields := []interface{}{"action", "drain", "plugin", "kubernetes", "connection", input.Route.Connection,
			"resource_type", "k8s:/nodes", "resource_id", input.Reference.Address.ID, "stage", stage,
			"operation", operation, "outcome", outcome, "selection_known", selectionKnown,
			"selected", total, "skipped", skipped, "removed", drained, "cordon_known", cordonKnown}
		if cordonKnown {
			attrs = append(attrs, attribute.Bool("cordon.succeeded", cordoned))
			fields = append(fields, "cordon_succeeded", cordoned)
		}
		if diagnosticErr != nil {
			attrs = append(attrs, attribute.String("error.class", classification))
			fields = append(fields, "error_class", classification)
			if failedPodName != "" {
				fields = append(fields, "pod_name", failedPodName, "pod_namespace", failedPodNamespace)
			}
			if classification == "kubernetes" {
				attrs = append(attrs, attribute.Int("k8s.status_code", status), attribute.String("k8s.reason", reason))
				fields = append(fields, "k8s_status_code", status, "k8s_reason", reason)
			}
		}
		span.SetAttributes(attrs...)
		if span.SpanContext().IsValid() {
			fields = append(fields, "trace_id", span.SpanContext().TraceID().String(), "span_id", span.SpanContext().SpanID().String())
		}
		n.log.Infow("Node drain finished", fields...)
	}()
	if _, err := nativeRequestNamespace(input.Reference.Address.Scope); err != nil {
		return err
	}
	params, err := nativeActionParams(input.Input)
	if err != nil {
		return err
	}
	for key := range params {
		switch key {
		case "gracePeriodSeconds", "ignoreDaemonSets", "deleteEmptyDirData", "force", "evictUnowned", "timeoutSeconds":
		default:
			return fmt.Errorf("unknown drain parameter %q", key)
		}
	}
	gracePeriod := int64(-1) // Each Pod's own, as kubectl does it.
	if value, ok := params["gracePeriodSeconds"]; ok {
		gracePeriod, err = nativeActionInteger(value, -1, math.MaxInt64)
		if err != nil {
			return fmt.Errorf("gracePeriodSeconds: %w", err)
		}
	}
	timeout := int64(drainTimeout)
	if value, ok := params["timeoutSeconds"]; ok {
		timeout, err = nativeActionInteger(value, 1, drainLongest)
		if err != nil {
			return fmt.Errorf("timeoutSeconds: %w", err)
		}
	}
	boolParam := func(key string, fallback bool) (bool, error) {
		value, ok := params[key]
		if !ok {
			return fallback, nil
		}
		boolean, valid := value.(bool)
		if !valid {
			return false, fmt.Errorf("%s must be a boolean", key)
		}
		return boolean, nil
	}
	ignoreDaemonSets, err := boolParam("ignoreDaemonSets", true)
	if err != nil {
		return err
	}
	deleteEmptyDirData, err := boolParam("deleteEmptyDirData", false)
	if err != nil {
		return err
	}
	force, err := boolParam("force", false)
	if err != nil {
		return err
	}
	evictUnowned, err := boolParam("evictUnowned", false)
	if err != nil {
		return err
	}
	var nativeGracePeriod *int64
	if gracePeriod != -1 {
		nativeGracePeriod = &gracePeriod
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{Type: sdkaction.EventReady}:
	case <-ctx.Done():
		return ctx.Err()
	}
	receipts := drainReceipts{stream: stream}
	defer receipts.finish()
	limit := limit.Clock{}.For(time.Duration(timeout) * time.Second)
	run := newDrainRun(input.Reference.Address, limit.Until())
	// A request that got under way before the timeout may still be answered.
	api, leave := context.WithTimeout(ctx, limit.Left()+drainLastAnswer)
	defer leave()
	// quiet is until when nothing is reported after a send that stalled: each one costs the evictions its time.
	var quiet time.Time
	stage, operation = "cordoning", "emit_progress"
	saidStage := ""
	eventOf := func(eventType sdkaction.EventType, stage, message string, last bool) (nodeDrainEvent, error) {
		saidStage = stage
		data, err := nativeActionEventValue(map[string]interface{}{
			"stage": stage, "message": message, "drained": drained, "selected": total, "skipped": skipped,
		})
		if err != nil {
			return nodeDrainEvent{}, err
		}
		progress := &resource.ActivityProgress{Kind: "indeterminate"}
		if total > 0 {
			// A count that stands still hides why. Without one a host shows the message.
			if !run.held() {
				progress = &resource.ActivityProgress{Kind: "units", Current: fmt.Sprint(drained), Total: fmt.Sprint(total), Unit: "pods"}
			}
		}
		var metrics []resource.ActivityMetric
		if selectionKnown {
			metrics = []resource.ActivityMetric{
				{ID: "drained", Label: "Removed", Value: fmt.Sprint(drained), Unit: "pods"},
				{ID: "remaining", Label: "Remaining", Value: fmt.Sprint(total - drained), Unit: "pods"},
				{ID: "skipped", Label: "Skipped", Value: fmt.Sprint(skipped), Unit: "pods"},
			}
		}
		return nodeDrainEvent{Type: eventType, Data: data, Activity: &resource.ActivityPresentation{
			Title: "Drain Node " + input.Reference.Address.ID, Message: message, Progress: progress, Metrics: metrics, Run: run.due(last),
		}}, nil
	}
	emit := func(eventType sdkaction.EventType, stage, message string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if eventType == sdkaction.EventProgress && time.Now().Before(quiet) {
			run.changed = true // It is told later.
			return nil
		}
		event, err := eventOf(eventType, stage, message, eventType != sdkaction.EventProgress)
		if err != nil {
			return err
		}
		if eventType == sdkaction.EventProgress {
			// Even an enqueued receipt can stall the next progress send. Drop
			// progress on timeout without blocking mutations or losing coverage.
			if !offerDrainEvent(ctx, stream, event) {
				quiet, run.changed = time.Now().Add(drainEvery), true
			}
			return ctx.Err()
		}
		select {
		case stream <- event:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	// The error that ends a drain says nothing of its Pods, so the last state of them goes before it.
	endsRun := func(state resource.ActivityState, reason, says string) {
		run.ends(state, reason)
		if event, err := eventOf(sdkaction.EventProgress, saidStage, says, true); err == nil {
			offerDrainEvent(context.Background(), stream, event)
		}
	}
	queue := &drainQueue{node: input.Reference.Address.ID}
	lastSee := func() {}
	// changed is set once the node is cordoned, or may be: no end of this run after it says that nothing changed.
	changed := false
	defer func() {
		if changed {
			resultErr = writeoutcome.Unknown(resultErr)
		}
		word, says := "", ""
		switch {
		case resultErr == nil:
			return
		case resource.ActionStopRequested(ctx):
			word, says = "Stopped", "Stopped."
		case ctx.Err() != nil:
			return // Nobody is there any more.
		case errors.Is(resultErr, errDrainTimeout):
			word, says = "Timeout", "Timed out after "+durationSays(time.Duration(timeout)*time.Second)+"."
		default:
			word, says = drainEndWord(resultErr), queue.whyEnded(resultErr)
		}
		state, end := resource.ActivityFailed, sdkaction.EventError
		if word == "Stopped" {
			state, end = resource.ActivitySkipped, sdkaction.EventCancelled
		}
		var refusal *resource.ResourceOperationError
		switch refused := errors.As(resultErr, &refusal); {
		case !selectionKnown && refused && !changed:
			receipts.finish()
			run.ends(state, "Refused")
			if event, err := eventOf(end, saidStage, refusal.Message, true); err == nil {
				proven := *refusal
				proven.Err = resource.WriteRefused(resultErr)
				event.Data, event.Error = nil, &proven
				offerDrainEvent(context.WithoutCancel(ctx), stream, event)
			}
			return
		case !selectionKnown && cordonKnown:
			// The node is cordoned: what stopped the drain is told as a part of it done, whatever it was, and a stop as a stop.
			reason := word
			if refusal != nil && operation == "select_pods" && end == sdkaction.EventError {
				says, reason = refusal.Message, "Refused"
			} else {
				says = drainEarlySays(resultErr, word, queue.node, false, true)
			}
			receipts.finish()
			run.ends(state, reason)
			if event, err := eventOf(end, saidStage, says, true); err == nil {
				event.Data = nil
				if end == sdkaction.EventError {
					event.Error = &resource.ResourceOperationError{Code: "PARTIAL_RESULT", Message: says}
				}
				offerDrainEvent(context.WithoutCancel(ctx), stream, event)
			}
			return
		case !selectionKnown && operation == "patch_node" && changed && end == sdkaction.EventError:
			// The answer to the cordon was lost. The last event says so: the error alone has no such sentence.
			says = drainEarlySays(resultErr, word, queue.node, true, false)
			receipts.finish()
			run.ends(state, word)
			if event, err := eventOf(sdkaction.EventUnknown, saidStage, says, true); err == nil {
				event.Data, event.Error = nil, &resource.ResourceOperationError{Code: "PARTIAL_RESULT", Message: says}
				offerDrainEvent(context.WithoutCancel(ctx), stream, event)
			}
			return
		case !selectionKnown: // The error has the code and the proof that nothing was written, and a host shows the last message.
			endsRun(state, word, drainEarlySays(resultErr, word, queue.node, operation == "patch_node", cordonKnown))
			return
		}
		receipts.finish()
		if queue.open() || queue.count(podUnknown) != 0 {
			lastSee() // An eviction whose answer nobody waited for may be done.
		}
		run.ends(state, word)
		if unanswered := queue.unanswered(); unanswered != "" && says != unanswered {
			says += " " + unanswered
		}
		says += " " + queue.says(!drainNodeEnded(resultErr))
		event, err := eventOf(end, saidStage, says, true)
		if err != nil {
			return
		}
		event.Data = nil // An end that is no success has none.
		if end == sdkaction.EventError {
			event.Error = &resource.ResourceOperationError{Code: "PARTIAL_RESULT", Message: says}
		}
		// The relay outlives the context that a person stopped.
		offerDrainEvent(context.WithoutCancel(ctx), stream, event)
	}()
	nodes := client.KubeClient.CoreV1().Nodes()
	list := func(ctx context.Context) ([]corev1.Pod, error) {
		found, err := client.KubeClient.CoreV1().Pods("").List(ctx, metav1.ListOptions{
			FieldSelector: fields.OneTermEqualSelector("spec.nodeName", input.Reference.Address.ID).String(),
		})
		if err != nil {
			return nil, fmt.Errorf("failed to list pods on node %s: %w", input.Reference.Address.ID, err)
		}
		return found.Items, nil
	}
	// choose answers the Pods that have to go, and refuses the drain when one of them may not.
	choose := func(pods []corev1.Pod) (chosen []*corev1.Pod, passed int, refusal string, err error) {
		var unowned, scratch []string
		for i := range pods {
			pod := &pods[i]
			if drainPasses(pod, ignoreDaemonSets) {
				passed++
				continue
			}
			if !deleteEmptyDirData && keepsLocalData(pod) {
				scratch = append(scratch, pod.Namespace+"/"+pod.Name)
			}
			if pod.UID == "" {
				failedPodName, failedPodNamespace = pod.Name, pod.Namespace
				return nil, passed, "", fmt.Errorf("pod %s/%s has no UID", pod.Namespace, pod.Name)
			}
			if !evictUnowned && metav1.GetControllerOf(pod) == nil {
				unowned = append(unowned, pod.Namespace+"/"+pod.Name)
			}
			chosen = append(chosen, pod)
		}
		if len(unowned) != 0 {
			refusal = unownedSay(unowned) + " \"" + evictUnownedTitle + "\" evicts such Pods."
		}
		// Every Pod that keeps data is named, and before the others: that data is what a person cannot get back.
		if len(scratch) != 0 {
			refusal = scratchSay(scratch)
		}
		return chosen, passed, refusal, nil
	}
	run.begin(drainCordon)
	if err := emit(sdkaction.EventProgress, "cordoning", "Cordoning node"); err != nil {
		return err
	}
	// What would refuse the drain is looked for before anything is changed, and again on the cordoned node.
	stage, operation = "selecting", "list_pods"
	pods, err := list(ctx)
	if err != nil {
		return err
	}
	operation = "select_pods"
	if _, _, refusal, err := choose(pods); err != nil {
		return err
	} else if refusal != "" {
		return resource.NewError("CONFLICT", refusal+" Nothing was changed.")
	}
	stage, operation = "cordoning", "patch_node"
	node, err := nodes.Patch(ctx, input.Reference.Address.ID,
		k8stypes.StrategicMergePatchType, nativeActionPatch(input, `{"spec":{"unschedulable":true}}`), metav1.PatchOptions{})
	changed = err == nil || !writeoutcome.Refused(err)
	if err != nil {
		// The first write of the drain: a refusal of it, and no later one, proves that nothing was written.
		return fmt.Errorf("failed to cordon node %s: %w", input.Reference.Address.ID, writeoutcome.Mark(err, err))
	}
	cordonKnown, cordoned = true, node.Spec.Unschedulable
	// stands says whether the node is still the one that was cordoned. The evictions ask it side by side.
	stands := func() (operation string, err error) {
		if err := ctx.Err(); err != nil {
			return "get_node", err
		}
		current, err := nodes.Get(api, node.Name, metav1.GetOptions{})
		switch {
		case apierrors.IsNotFound(err):
			return "get_node", fmt.Errorf("%w: %w", errDrainNodeGone, err)
		case err != nil:
			return "get_node", drainUnread{fmt.Errorf("failed to check drained node: %w", err)}
		case current.UID != node.UID:
			return "check_node_incarnation", errDrainNodeReplaced
		case !current.Spec.Unschedulable:
			return "check_node_cordon", errDrainUncordoned
		}
		return "get_node", nil
	}
	checkNode := func() (err error) { operation, err = stands(); return err }
	stage, operation = "selecting", "emit_progress"
	run.begin(drainEvict)
	if err := emit(sdkaction.EventProgress, "selecting", "Selecting pods on cordoned node"); err != nil {
		return err
	}
	operation = "list_pods"
	if pods, err = list(ctx); err != nil {
		return err
	}
	operation = "select_pods"
	selected, passed, refusal, err := choose(pods)
	if err != nil {
		return err
	}
	if refusal != "" {
		return resource.NewError("CONFLICT", refusal+" No Pod was evicted. Node "+node.Name+" stays cordoned.")
	}
	total, skipped = len(selected), passed
	selectionKnown = true
	run.selects(selected)
	queue.takes(selected)
	// dispatch runs side by side with others, so it changes nothing here.
	dispatch := func(pod *corev1.Pod) (out drainAnswer) {
		if err := ctx.Err(); err != nil {
			return drainAnswer{err: err}
		}
		preconditions := &metav1.Preconditions{UID: &pod.UID}
		eviction := &policyv1.Eviction{
			ObjectMeta:    metav1.ObjectMeta{Name: pod.Name, Namespace: pod.Namespace},
			DeleteOptions: &metav1.DeleteOptions{GracePeriodSeconds: nativeGracePeriod, Preconditions: preconditions},
		}
		out.operation = "evict_pod"
		evictErr := evictDrainPod(api, client.KubeClient, eviction)
		out.disposition = drainMutationDisposition(evictErr)
		if evictErr == nil || apierrors.IsNotFound(evictErr) {
			return out
		}
		if !force {
			out.err = fmt.Errorf("failed to evict pod %s/%s: %w", pod.Namespace, pod.Name, evictErr)
			return out
		}
		if out.operation, out.err = stands(); out.err != nil {
			return out
		}
		if out.err = ctx.Err(); out.err != nil {
			return out
		}
		if limit.Over() {
			out.err = errDrainTimeout
			return out
		}
		out.operation = "delete_pod"
		zero := int64(0)
		deleteErr := forceDeleteDrainPod(api, client.KubeClient, pod, metav1.DeleteOptions{
			GracePeriodSeconds: &zero, Preconditions: preconditions,
		})
		// Report one receipt for the selected incarnation. Accepted force deletion
		// supersedes ambiguous eviction; NotFound and rejection prove no new effect.
		if forced := drainMutationDisposition(deleteErr); forced != "" {
			out.disposition = forced
		}
		if deleteErr != nil && !apierrors.IsNotFound(deleteErr) {
			out.err = fmt.Errorf("failed to force-delete pod %s/%s: %w", pod.Namespace, pod.Name, deleteErr)
		}
		return out
	}
	// settle keeps what became of one eviction. An error ends the round; what stands against this Pod alone stays with it.
	settle := func(it *queuedPod, answer drainAnswer) error {
		pod, err := it.pod, answer.err
		receipts.report(pod, answer.disposition)
		if err == nil {
			it.accepted(run, answer.disposition != "")
			return nil
		}
		it.err, it.operation = err, answer.operation
		if answer.disposition == sdkaction.DispositionUncertain {
			it.state = podUnknown
			run.refused(pod, err, true)
			return nil
		}
		unread := drainUnread{}
		switch again := drainAgain(err); {
		case ctx.Err() != nil:
			return ctx.Err()
		case drainNodeEnded(err), errors.Is(err, errDrainTimeout):
			operation = answer.operation
			return err
		case errors.As(err, &unread):
			return err
		case !force && apierrors.IsConflict(err) && !it.conflicted: // Its UID is another one, as a look will tell.
			it.conflicted, it.next = true, time.Now()
		case !force && again != 0:
			it.next = time.Now().Add(again)
			run.waitsFor(pod, err)
		default:
			it.state = podRefused
			run.refused(pod, err, false)
		}
		return nil
	}
	see := func(pods []corev1.Pod) {
		removed, ended := queue.sees(pods, run)
		drained, total, skipped = drained+removed, total-ended, skipped+ended
	}
	lastSee = func() {
		look, leave := context.WithTimeout(context.WithoutCancel(ctx), drainLastLook)
		defer leave()
		if pods, err := list(look); err == nil {
			see(pods)
		}
	}
	// lost ends a drain that cannot see any more what became of its Pods.
	lost := func(err error) error {
		for _, it := range queue.pods {
			if it.state == podStops {
				if failedPodName == "" {
					failedPodName, failedPodNamespace = it.pod.Name, it.pod.Namespace
				}
				run.set(it.pod, resource.ActivityUnknown, "", "")
			}
		}
		receipts.finish()
		endsRun(resource.ActivityUnknown, "", "Nobody knows what became of "+podsSay(queue.count(podStops))+". Node "+node.Name+" stays cordoned.")
		if sendErr := sendUnknownActionOutcome(ctx, stream, "The node was cordoned, but pod removal could not be confirmed."); sendErr != nil {
			return sendErr
		}
		observationErr = err
		return nil
	}
	stage = "evicting"
	evicting, first, saidDrained, saidWaiting := true, true, drained, 0
	// round looks at the node and all of its Pods at once, and asks for those whose turn it is, some side by side.
	round := func() error {
		if err := checkNode(); err != nil {
			return err
		}
		if !first {
			operation = "list_pods"
			pods, err := list(api)
			if err != nil {
				return drainUnread{err}
			}
			see(pods)
		}
		first = false
		for at, together := range slices.Collect(slices.Chunk(queue.due(time.Now()), drainTogether)) {
			if at != 0 {
				if err := checkNode(); err != nil {
					return err
				}
			}
			fresh := false
			for _, it := range together {
				if !it.tried {
					it.tried, fresh = true, true
					run.set(it.pod, resource.ActivityRunning, "", "")
				}
			}
			if fresh {
				operation = "emit_progress"
				if err := emit(sdkaction.EventProgress, "evicting", run.holdsSay()); err != nil {
					return err
				}
			}
			if limit.Over() {
				break
			}
			answers := make([]drainAnswer, len(together))
			var all sync.WaitGroup
			for i, it := range together {
				all.Go(func() { answers[i] = dispatch(it.pod) })
			}
			all.Wait()
			var ended error
			for i, it := range together {
				if err := settle(it, answers[i]); ended == nil {
					ended = err
				}
			}
			if ended != nil {
				return ended
			}
		}
		if evicting && queue.count(podWaits) == 0 {
			evicting = false
			receipts.finish()
			if queue.count(podStops) != 0 {
				run.begin(drainWait)
				if it := queue.failure(); it != nil {
					run.fails(drainEvict, drainEndWord(it.err))
				}
				stage, operation = "observing", "emit_progress"
				if err := emit(sdkaction.EventProgress, "waiting", "Waiting for selected pods to terminate"); err != nil {
					return err
				}
				saidDrained = drained
			}
		}
		return nil
	}
	saidAway := false
	for {
		err := round()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		unread := drainUnread{}
		away, over := errors.As(err, &unread), limit.Over()
		stops := queue.count(podStops) != 0
		switch {
		case away && !stops && queue.count(podWaits) == 0:
			queue.looksNoMore() // Only evictions without an answer are left, and nobody can look.
		case away && stops && (over || !unread.again()):
			return lost(unread)
		case away && !unread.again(), err != nil && !away:
			return err
		}
		if waiting := queue.count(podWaits); drained != saidDrained || waiting != saidWaiting || away != saidAway || run.waits() {
			saidDrained, saidWaiting, saidAway = drained, waiting, away
			phase, says := "waiting", "Waiting for selected pods to terminate"
			if waiting != 0 {
				phase, says = "evicting", run.holdsSay()
			}
			if away {
				says = "The API server does not answer. It is asked again."
			}
			operation = "emit_progress"
			if err := emit(sdkaction.EventProgress, phase, says); err != nil {
				return err
			}
		}
		if !queue.open() {
			break
		}
		if limit.Over() {
			operation = "timeout"
			return errDrainTimeout
		}
		now := time.Now()
		next := queue.next(now)
		if away {
			next = now.Add(drainEvery)
		}
		if run.changed { // What came too soon after the last report.
			tell := run.told.Add(drainRunEvery)
			if quiet.After(tell) {
				tell = quiet
			}
			if tell.Before(next) {
				next = tell
			}
		}
		pause := time.NewTimer(min(next.Sub(now), limit.Left()))
		select {
		case <-ctx.Done():
			pause.Stop()
			return ctx.Err()
		case <-pause.C:
		}
	}
	if it := queue.failure(); it != nil {
		stage, operation = "evicting", it.operation
		failedPodName, failedPodNamespace = it.pod.Name, it.pod.Namespace
		return it.err
	}
	run.done()
	stage, operation = "complete", "emit_complete"
	return emit(sdkaction.EventComplete, "complete", fmt.Sprintf("Node %s drained: %s removed", node.Name, podsSay(drained)))
}

// Use the typed client's REST transport without replaying Pod mutations. A
// retry could hide an ambiguous first response behind a definitive rejection.
func evictDrainPod(ctx context.Context, kube kubernetes.Interface, eviction *policyv1.Eviction) error {
	policy := kube.PolicyV1()
	if client, ok := policy.RESTClient().(*rest.RESTClient); ok && client != nil {
		return client.Post().MaxRetries(0).
			AbsPath("/api/v1").Namespace(eviction.Namespace).Resource("pods").Name(eviction.Name).SubResource("eviction").
			Body(eviction).Do(ctx).Error()
	}
	return policy.Evictions(eviction.Namespace).Evict(ctx, eviction)
}

func forceDeleteDrainPod(ctx context.Context, kube kubernetes.Interface, pod *corev1.Pod, options metav1.DeleteOptions) error {
	core := kube.CoreV1()
	if client, ok := core.RESTClient().(*rest.RESTClient); ok && client != nil {
		return client.Delete().MaxRetries(0).UseProtobufAsDefault().
			Namespace(pod.Namespace).Resource("pods").Name(pod.Name).
			Body(&options).Do(ctx).Error()
	}
	return core.Pods(pod.Namespace).Delete(ctx, pod.Name, options)
}

func drainMutationDisposition(err error) string {
	if err == nil {
		return sdkaction.DispositionAccepted
	}
	// What was proven not made, and an object that is not there, are no new effect.
	if writeoutcome.Refused(err) || apierrors.IsNotFound(err) {
		return ""
	}
	return sdkaction.DispositionUncertain
}

const drainRelayWait = time.Second

type nodeDrainEvent = sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]

type drainReceipts struct {
	stream     chan<- nodeDrainEvent
	sequence   uint32
	incomplete bool
	finished   bool
}

func (r *drainReceipts) report(pod *corev1.Pod, disposition string) {
	if r.incomplete || disposition == "" {
		return
	}
	r.send(sdkaction.AffectedFrame{Resources: []sdkaction.AffectedResource{{
		Type: "k8s:/pods", Scope: []sdkaction.AffectedScope{{Dimension: "namespace", Value: pod.Namespace}},
		ID: pod.Name, Incarnation: string(pod.UID), Disposition: disposition,
	}}})
}

func (r *drainReceipts) finish() {
	if r.incomplete || r.finished {
		return
	}
	r.send(sdkaction.AffectedFrame{Final: true, Resources: []sdkaction.AffectedResource{}})
}

func (r *drainReceipts) send(frame sdkaction.AffectedFrame) {
	frame.Sequence = r.sequence + 1
	event := nodeDrainEvent{Type: sdkaction.EventAffected, Affected: &frame}
	// The relay can still be alive after the mutation context is cancelled.
	if !offerDrainEvent(context.Background(), r.stream, event) {
		// Keep the delivered prefix; never claim completeness after loss.
		r.incomplete = true
		return
	}
	r.sequence = frame.Sequence
	r.finished = frame.Final
}

func offerDrainEvent(ctx context.Context, stream chan<- nodeDrainEvent, event nodeDrainEvent) bool {
	select {
	case stream <- event:
		return true
	default:
	}
	timer := time.NewTimer(drainRelayWait)
	defer timer.Stop()
	select {
	case stream <- event:
		return true
	case <-ctx.Done():
		return false
	case <-timer.C:
		return false
	}
}

// isDaemonSetPod checks if a pod is managed by a DaemonSet.
func isDaemonSetPod(pod *corev1.Pod) bool {
	for _, ref := range pod.OwnerReferences {
		if ref.Kind == "DaemonSet" {
			return true
		}
	}
	return false
}

// executeAddTaint appends a taint to the node's spec.taints.
func (n *NodeResourcer) executeAddTaint(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	telemetry *nativeActionTelemetry,
) (resource.Value, error) {
	params, paramsErr := nativeActionParams(input.Input)
	if paramsErr != nil {
		return resource.Value{}, paramsErr
	}
	key, _ := params["key"].(string)
	value, _ := params["value"].(string)
	effect, _ := params["effect"].(string)

	if key == "" {
		return resource.Value{}, fmt.Errorf("taint key is required")
	}
	if effect == "" {
		return resource.Value{}, fmt.Errorf("taint effect is required (NoSchedule, PreferNoSchedule, NoExecute)")
	}

	// Get the current node to read existing taints.
	telemetry.stage, telemetry.operation = "fetching", "get_node"
	node, err := client.KubeClient.CoreV1().Nodes().Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	if err == nil {
		if err := nativeActionObjectMatches(input, node); err != nil {
			return resource.Value{}, err
		}
	}
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get node %s: %w", input.Reference.Address.ID, err)
	}

	// Check for duplicate.
	for _, t := range node.Spec.Taints {
		if t.Key == key && string(t.Effect) == effect {
			// The API holds one taint of a key and an effect, whatever its value.
			if t.Value != value {
				return resource.Value{}, resource.WriteRefused(resource.NewError("CONFLICT", fmt.Sprintf(
					"Node %s already has the taint %s. Nothing was changed. To change its value, remove that taint first, then add the new one.",
					input.Reference.Address.ID, t.ToString())))
			}
			return resource.ValueFromNative(map[string]interface{}{
				"success": true,
				"message": fmt.Sprintf("Taint %s:%s already exists on node %s", key, effect, input.Reference.Address.ID),
			})
		}
	}

	newTaint := corev1.Taint{
		Key:    key,
		Value:  value,
		Effect: corev1.TaintEffect(effect),
	}
	node.Spec.Taints = append(node.Spec.Taints, newTaint)

	taintsJSON, err := json.Marshal(node.Spec.Taints)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to marshal taints: %w", err)
	}

	patch := fmt.Sprintf(`{"spec":{"taints":%s}}`, taintsJSON)
	telemetry.stage, telemetry.operation = "patching", "patch_node"
	input.ExpectedRevision = &node.ResourceVersion
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.CoreV1().RESTClient())
	_, err = client.KubeClient.CoreV1().Nodes().Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType,
		newNativePatch(input, patch).write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to add taint to node %s: %w", input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Taint %s=%s:%s added to node %s", key, value, effect, input.Reference.Address.ID),
	})
}

// executeRemoveTaint removes a taint matching key+effect from the node. asked are the ones that the first try found: a later try removes no other.
func (n *NodeResourcer) executeRemoveTaint(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	telemetry *nativeActionTelemetry,
	asked *[]corev1.Taint,
) (resource.Value, error) {
	params, paramsErr := nativeActionParams(input.Input)
	if paramsErr != nil {
		return resource.Value{}, paramsErr
	}
	key, _ := params["key"].(string)
	effect, _ := params["effect"].(string)

	if key == "" {
		return resource.Value{}, fmt.Errorf("taint key is required")
	}

	telemetry.stage, telemetry.operation = "fetching", "get_node"
	node, err := client.KubeClient.CoreV1().Nodes().Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	if err == nil {
		if err := nativeActionObjectMatches(input, node); err != nil {
			return resource.Value{}, err
		}
	}
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get node %s: %w", input.Reference.Address.ID, err)
	}

	filtered := make([]corev1.Taint, 0, len(node.Spec.Taints))
	var matching []corev1.Taint
	for _, t := range node.Spec.Taints {
		if t.Key == key && (effect == "" || string(t.Effect) == effect) {
			matching = append(matching, t)
			continue
		}
		filtered = append(filtered, t)
	}

	wanted := corev1.Taint{Key: key, Effect: corev1.TaintEffect(effect)}
	first := *asked == nil
	if first {
		*asked = matching
	}
	switch {
	case len(matching) == 0 && first:
		return resource.Value{}, resource.WriteRefused(resource.NewError("CONFLICT", fmt.Sprintf(
			"Node %s has no taint %s. Nothing was changed.", input.Reference.Address.ID, wanted.ToString())))
	case len(matching) == 0:
		return resource.ValueFromNative(map[string]interface{}{
			"success": true,
			"message": fmt.Sprintf("Taint %s is gone from node %s already", wanted.ToString(), input.Reference.Address.ID),
		})
	}
	var now []string
	another := false
	for _, t := range matching {
		now = append(now, t.ToString())
		another = another || !slices.ContainsFunc(*asked, func(a corev1.Taint) bool { return a.ToString() == t.ToString() })
	}
	if another {
		return resource.Value{}, resource.WriteRefused(resource.NewError("CONFLICT", fmt.Sprintf(
			"Another writer changed the taints of node %s meanwhile: it has %s now. Nothing was changed.", input.Reference.Address.ID, strings.Join(now, ", "))))
	}

	taintsJSON, err := json.Marshal(filtered)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to marshal taints: %w", err)
	}

	// Use MergePatch (not strategic merge) so that the full taints array is replaced.
	patch := fmt.Sprintf(`{"spec":{"taints":%s}}`, taintsJSON)
	telemetry.stage, telemetry.operation = "patching", "patch_node"
	input.ExpectedRevision = &node.ResourceVersion
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.CoreV1().RESTClient())
	_, err = client.KubeClient.CoreV1().Nodes().Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.MergePatchType,
		newNativePatch(input, patch).write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to remove taint from node %s: %w", input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Taint %s removed from node %s", wanted.ToString(), input.Reference.Address.ID),
	})
}

// executeGetConditions returns the node's status conditions in a structured format.
func (n *NodeResourcer) executeGetConditions(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	telemetry *nativeActionTelemetry,
) (resource.Value, error) {
	telemetry.stage, telemetry.operation = "fetching", "get_node"
	node, err := client.KubeClient.CoreV1().Nodes().Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	if err == nil {
		if err := nativeActionObjectMatches(input, node); err != nil {
			return resource.Value{}, err
		}
	}
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get node %s: %w", input.Reference.Address.ID, err)
	}

	conditions := make([]interface{}, 0, len(node.Status.Conditions))
	for _, c := range node.Status.Conditions {
		conditions = append(conditions, map[string]interface{}{
			"type":               string(c.Type),
			"status":             string(c.Status),
			"reason":             c.Reason,
			"message":            c.Message,
			"lastHeartbeatTime":  c.LastHeartbeatTime.Format(time.RFC3339),
			"lastTransitionTime": c.LastTransitionTime.Format(time.RFC3339),
		})
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"conditions": conditions,
		},
	})
}

// nativeActionParams decodes canonical values without losing integer intent.
func nativeActionParams(value resource.Value) (map[string]any, error) {
	native, err := resource.NativeFromValue(value)
	if err != nil {
		return nil, err
	}
	if native == nil {
		return nil, nil
	}
	params, ok := native.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("action input must be an object")
	}
	return params, nil
}

func nativeActionInteger(value any, minimum, maximum int64) (int64, error) {
	var number int64
	switch v := value.(type) {
	case int64:
		number = v
	case uint64:
		if v > uint64(maximum) {
			return 0, fmt.Errorf("integer exceeds native range")
		}
		number = int64(v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v || v < float64(minimum) || v >= 9223372036854775808.0 {
			return 0, fmt.Errorf("expected an integer in native range")
		}
		number = int64(v)
	default:
		return 0, fmt.Errorf("expected an integer")
	}
	if number < minimum || number > maximum {
		return 0, fmt.Errorf("integer exceeds native range")
	}
	return number, nil
}

// nativeActionEventValue encodes internally constructed event payloads.
func nativeActionEventValue(payload any) (*resource.Value, error) {
	value, err := resource.ValueFromNative(payload)
	if err != nil {
		return nil, err
	}
	return &value, nil
}

// sendUnknownActionOutcome ends observation of accepted native work, without implying it failed.
func sendUnknownActionOutcome(ctx context.Context, stream chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], message string) error {
	// Observation can end at the same time as cancellation. Leave cancellation
	// and deadlines to the SDK rather than treating them as a lost watch.
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case stream <- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]{
		Type:  sdkaction.EventUnknown,
		Error: &resource.ResourceOperationError{Code: "PARTIAL_RESULT", Message: message},
	}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// nativeActionPatch pins native mutations to the requested incarnation.
func nativeActionPatch(request resource.ActionRequest, patch string) []byte {
	return pinnedPatch(request.Reference.Incarnation, "", patch)
}

func nativeActionObjectMatches(request resource.ActionRequest, object metav1.Object) error {
	if request.Reference.Incarnation != nil && string(object.GetUID()) != *request.Reference.Incarnation {
		return resource.NewError("CONFLICT", "resource incarnation changed")
	}
	return nil
}
