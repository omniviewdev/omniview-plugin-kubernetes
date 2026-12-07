package resource

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/cache"
)

// namespacesGVR is the collection the namespace scope dimension lists. A list of Namespaces holds the same source of it, so the watch shares that one.
var namespacesGVR = schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}

var (
	// scopeWatchSyncTimeout bounds the wait for the first list of the namespaces; the same bound a source gives its informers.
	scopeWatchSyncTimeout = 30 * time.Second
	// acquireScopeHealth subscribes the watch to the probe of its connection; a test replaces it.
	acquireScopeHealth = resourcers.AcquireInformerHealth
)

var _ resourcev2.ScopeValuesWatcher = (*kubernetesProvider)(nil)

// scopeValuesHandler tells of the changes of the set of namespace names: one that appears and one that goes. The namespaces the source holds when the handler joins are told of as
// initial, and the one signal after the sync stands for them; an update never changes the set of names.
func scopeValuesHandler(changed func()) cache.ResourceEventHandler {
	return cache.ResourceEventHandlerDetailedFuncs{
		AddFunc: func(_ any, isInitial bool) {
			if !isInitial {
				changed()
			}
		},
		DeleteFunc: func(any) { changed() },
	}
}

func (p *kubernetesProvider) ScopeValues(ctx context.Context, route resourcev2.AccessRoute, dimension string) (values []string, err error) {
	if dimension != "namespace" {
		return nil, resourcev2.NewError("UNSUPPORTED", "Kubernetes does not declare this scope dimension")
	}
	err = p.WithClient(ctx, route, func(ctx context.Context, client *clients.ClientSet) error {
		values, err = p.connections.GetNamespaces(ctx, client)
		return err
	})
	return values, err
}

// WatchScopeValues tells the host to read the namespaces again whenever one is created or deleted.
// The source of the namespaces is the one a list of them holds when it is open, and the watch closes only its own interest in it. It ends, and releases the source, when the
// connection is torn down or its API server is found unreachable; the host opens it again.
func (p *kubernetesProvider) WatchScopeValues(ctx context.Context, route resourcev2.AccessRoute, dimension string, changed func()) error {
	if dimension != "namespace" {
		return resourcev2.NewError("UNSUPPORTED", "Kubernetes does not declare this scope dimension")
	}
	return p.WithClient(ctx, route, func(ctx context.Context, client *clients.ClientSet) error {
		lifetime := client.InformerShutdown()
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		go func() {
			select {
			case <-ctx.Done():
			case <-lifetime:
				cancel()
			}
		}()
		// An informer that cannot list is retried by its reflector for ever and says nothing, so the list is asked once first, and a refusal ends the watch classified as ScopeValues does.
		// A source that has synced has proved it can list; a source that retires between this check and the acquire is a new informer, and a refusal then ends in the sync timeout.
		if !client.InformerSynced("", namespacesGVR) {
			if _, err := client.DynamicClient.Resource(namespacesGVR).List(ctx, metav1.ListOptions{Limit: 1}); err != nil {
				if ctx.Err() != nil {
					return nil
				}
				return fmt.Errorf("failed to list namespaces: %w", err)
			}
		}
		lease, err := client.AcquireInformer(ctx, "", namespacesGVR, scopeValuesHandler(changed))
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		defer func() {
			if err := lease.Close(); err != nil {
				p.logger.Warnw("failed to retire scope values watch source", diag.ClassifyError(err, false).LogFields()...)
			}
		}()
		syncCtx, stopSync := context.WithTimeout(ctx, scopeWatchSyncTimeout)
		defer stopSync()
		if !cache.WaitForCacheSync(syncCtx.Done(), lease.HasSynced) {
			if ctx.Err() != nil {
				return nil
			}
			return resourcev2.NewError("UNAVAILABLE", "informer cache sync timed out")
		}
		unhealthy, releaseHealth, err := acquireScopeHealth(ctx, client, lease.Informer)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		defer releaseHealth()
		// A subscription to a monitor that already found the API server unreachable is not a live watch.
		select {
		case <-unhealthy:
			return resourcev2.NewError("UNAVAILABLE", "Kubernetes API is unreachable")
		default:
		}
		changed()
		select {
		case <-ctx.Done():
			return nil
		case <-unhealthy:
			return resourcev2.NewError("UNAVAILABLE", "Kubernetes API is unreachable")
		}
	})
}

func (p *kubernetesProvider) WatchConnections(ctx context.Context, stream chan<- []types.Connection) error {
	updates, err := p.connections.WatchConnections(ctx)
	if err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case connections, ok := <-updates:
			if !ok {
				return ctx.Err()
			}
			if err := p.ApplyConnections(ctx, connections); err != nil {
				return err
			}
			current, err := p.ListConnections(ctx)
			if err != nil {
				return err
			}
			select {
			case stream <- current:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

func (p *kubernetesProvider) GetActions(ctx context.Context, route resourcev2.AccessRoute, token string) (actions []resourcev2.ActionDescriptor, err error) {
	err = p.WithClient(ctx, route, func(ctx context.Context, client *clients.ClientSet) error {
		snapshot, snapshotErr := p.snapshot(route)
		if snapshotErr != nil {
			return snapshotErr
		}
		found := false
		for _, descriptor := range snapshot.catalog.Types {
			if descriptor.Type == token {
				found = true
				break
			}
		}
		if !found {
			return resourcev2.NewError("NOT_FOUND", "Resource type is not present in this connection catalog")
		}
		if token == editorQueryType {
			actions = editorQueryRegistration().Actions
			return nil
		}
		if binding, ok := snapshot.bindings[token]; ok {
			actions = binding.Actions
			return nil
		}
		for _, descriptor := range p.helmTypes {
			if descriptor.Type == token {
				actions, err = p.helmAncillary.GetActions(ctx, client, token)
				return err
			}
		}
		return resourcev2.NewError("UNSUPPORTED", "Resource type does not provide actions")
	})
	return actions, err
}

func (p *kubernetesProvider) StreamAction(ctx context.Context, request resourcev2.ActionRequest, stream chan<- resourcev2.ActionEvent) (resultErr error) {
	operation, delegated := "admit", false
	name := ""
	switch {
	case request.Action == "drain" && request.Reference.Address.Type == "k8s:/nodes":
		name = "kubernetes.node.drain.preflight"
	case request.Action == "restart" && (request.Reference.Address.Type == "k8s:apps/deployments" ||
		request.Reference.Address.Type == "k8s:apps/statefulsets" || request.Reference.Address.Type == "k8s:apps/daemonsets"):
		name = "kubernetes.rollout.preflight"
	}
	if name != "" {
		var span trace.Span
		ctx, span = otel.Tracer("omniview.plugin.kubernetes").Start(ctx, name)
		defer span.End()
		defer func() {
			if delegated || resultErr == nil {
				return
			}
			classification, reason, status := "other", "", 0
			switch {
			case errors.Is(resultErr, context.Canceled):
				classification = "canceled"
			case errors.Is(resultErr, context.DeadlineExceeded):
				classification = "deadline_exceeded"
			default:
				var apiStatus apierrors.APIStatus
				if errors.As(resultErr, &apiStatus) {
					classification = "kubernetes"
					s := apiStatus.Status()
					status = int(s.Code)
					switch s.Reason {
					case metav1.StatusReasonUnauthorized, metav1.StatusReasonForbidden, metav1.StatusReasonNotFound,
						metav1.StatusReasonAlreadyExists, metav1.StatusReasonConflict, metav1.StatusReasonInvalid,
						metav1.StatusReasonTooManyRequests, metav1.StatusReasonTimeout, metav1.StatusReasonServerTimeout,
						metav1.StatusReasonServiceUnavailable, metav1.StatusReasonInternalError, metav1.StatusReasonBadRequest,
						metav1.StatusReasonMethodNotAllowed, metav1.StatusReasonGone, metav1.StatusReasonExpired:
						reason = string(s.Reason)
					default:
						reason = "Other"
					}
				} else if operation == "admit" {
					classification = "validation"
				}
			}
			outcome := "failure"
			if classification == "canceled" || classification == "deadline_exceeded" {
				outcome = "canceled"
			}
			attrs := []attribute.KeyValue{attribute.String("action", request.Action), attribute.String("plugin", "kubernetes"),
				attribute.String("connection", request.Route.Connection), attribute.String("resource.type", request.Reference.Address.Type),
				attribute.String("resource.id", request.Reference.Address.ID), attribute.String("stage", "preflight"),
				attribute.String("operation", operation), attribute.String("outcome", outcome), attribute.String("error.class", classification)}
			fields := []interface{}{"action", request.Action, "plugin", "kubernetes", "connection", request.Route.Connection,
				"resource_type", request.Reference.Address.Type, "resource_id", request.Reference.Address.ID, "stage", "preflight",
				"operation", operation, "outcome", outcome, "error_class", classification}
			if request.Action == "drain" {
				fields = append(fields, "cordon_known", false, "selection_known", false)
			}
			if classification == "kubernetes" {
				attrs = append(attrs, attribute.Int("k8s.status_code", status), attribute.String("k8s.reason", reason))
				fields = append(fields, "k8s_status_code", status, "k8s_reason", reason)
			}
			span.SetAttributes(attrs...)
			span.SetStatus(codes.Error, classification)
			if span.SpanContext().IsValid() {
				fields = append(fields, "trace_id", span.SpanContext().TraceID().String(), "span_id", span.SpanContext().SpanID().String())
			}
			message := "Kubernetes action preflight failed"
			if request.Action == "drain" {
				message = "Node drain preflight failed"
			}
			p.logger.Infow(message, fields...)
		}()
	}
	if _, err := resourcev2.AdmitStreamingAction(ctx, p, request); err != nil {
		return err
	}
	operation = "lookup_helper"
	helper, ok := p.helpers[request.Reference.Address.Type].(nativeStreamingActionHelper)
	if !ok {
		return resourcev2.NewError("UNSUPPORTED", "Resource type does not provide streaming actions")
	}
	operation = "lookup_catalog"
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return err
	}
	binding, ok := snapshot.bindings[request.Reference.Address.Type]
	if !ok {
		return resourcev2.NewError("NOT_FOUND", "Resource type is not present in this connection catalog")
	}
	operation = "acquire_client"
	return p.WithClient(ctx, request.Route, func(ctx context.Context, client *clients.ClientSet) error {
		operation = "get_resource"
		if request.Action == "drain" {
			operation = "get_node"
		}
		if _, err := NativeGet(ctx, nil, client.DynamicClient, binding.GVR, binding.API.Namespaced, resourcev2.GetRequest{Route: request.Route, Reference: request.Reference, Representation: binding.Descriptor.DefaultRepresentation}, binding.Descriptor.Representations[0]); err != nil {
			return err
		}
		delegated = true
		return helper.StreamAction(ctx, client, request, stream)
	})
}

type nativeStreamingActionHelper interface {
	StreamAction(context.Context, *clients.ClientSet, resourcev2.ActionRequest, chan<- resourcev2.ActionEvent) error
}

func (p *kubernetesProvider) Features(ctx context.Context) (resourcev2.FeatureSet, error) {
	features, err := p.Controller.Features(ctx)
	if err != nil {
		return resourcev2.FeatureSet{}, err
	}
	for _, feature := range []resourcev2.Feature{
		resourcev2.FeatureConnectionBrowser,
		resourcev2.FeatureScopeValues,
		resourcev2.FeatureScopeValuesWatch,
		resourcev2.FeaturePresentation,
		resourcev2.FeatureSchemaResolver,
		resourcev2.FeatureSchemaDocuments,
		resourcev2.FeatureRelationships,
		resourcev2.FeatureHealth,
		resourcev2.FeatureActionCatalog,
		resourcev2.FeatureStreamingActions,
	} {
		if !features.Has(feature) {
			features.Traits = append(features.Traits, feature)
		}
	}
	return features, resourcev2.ValidateFeatures(features)
}
