package diag

import (
	"context"
	"errors"
	"io"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
)

var (
	connectionEvents, _  = sdkdiag.Default().Counter("omniview.plugin.self.connection.events", "{event}")
	informerSources, _   = sdkdiag.Default().Gauge("omniview.plugin.self.informer.sources", "{source}")
	sourceSync, _        = sdkdiag.Default().ExpHistogram("omniview.plugin.self.source.sync.duration", "ms")
	catalogRefreshes, _  = sdkdiag.Default().Counter("omniview.plugin.self.catalog.refreshes", "{refresh}")
	catalogReads, _      = sdkdiag.Default().ExpHistogram("omniview.plugin.self.catalog.read.duration", "ms")
	declarations, _      = sdkdiag.Default().Counter("omniview.plugin.self.relationships.declarations", "{call}")
	logsWatchRestarts, _ = sdkdiag.Default().Counter("omniview.plugin.self.logs.watch.restarts", "{restart}")
	watchEvents, _       = sdkdiag.Default().Counter("omniview.plugin.self.watch.events", "{event}")
	informerRelists, _   = sdkdiag.Default().Counter("omniview.plugin.self.informer.relists", "{relist}")
	watchErrors, _       = sdkdiag.Default().Counter("omniview.plugin.self.watch.errors", "{error}")
	sourceQueueDepth, _  = sdkdiag.Default().Gauge("omniview.plugin.self.source.queue.depth", "{event}")
	sourceEventsDrop, _  = sdkdiag.Default().Counter("omniview.plugin.self.source.events_dropped", "{event}")
)

func milliseconds(d time.Duration) float64 { return float64(d.Nanoseconds()) / 1e6 }

func safeAttr(key sdkdiag.Key, value string) sdkdiag.Attr {
	if !sdkdiag.ValidValue(value) {
		value = "other"
	}
	return attr(key, value)
}
func metricOutcome(value string) string {
	switch value {
	case "success", "failure", "canceled", "timeout":
		return value
	default:
		return "other"
	}
}

// connectionEvent counts one connection event: event is check, token_refresh or client_build, outcome one of the closed set of metricOutcome.
func connectionEvent(event, outcome string) {
	connectionEvents.Add(1, attr(sdkdiag.KeyEvent, event), safeAttr(sdkdiag.KeyOutcome, metricOutcome(outcome)))
}

// TokenRefresh counts one token refresh.
func TokenRefresh(outcome string) { connectionEvent("token_refresh", outcome) }

// ClientBuild counts one client build. Which step of the build ran stays on the span.
func ClientBuild(outcome string) { connectionEvent("client_build", outcome) }

func InformerSources(n int) { informerSources.Set(float64(n)) }
func SourceSync(d time.Duration, outcome string) {
	outcome = metricOutcome(outcome)
	sourceSync.Observe(milliseconds(d), safeAttr(sdkdiag.KeyOutcome, outcome))
	sourceSyncHealth(outcome)
}
func CatalogRefresh(outcome string) {
	catalogRefreshes.Add(1, safeAttr(sdkdiag.KeyOutcome, metricOutcome(outcome)))
}

// The two cache states and these eight outcomes fit the SDK's 16-series limit.
func catalogOutcome(err error) string {
	switch resourcev2.ErrorCode(err) {
	case "":
		return "success"
	case "CANCELLED":
		return "canceled"
	case "TIMEOUT":
		return "timeout"
	case "NOT_FOUND":
		return "not_found"
	case "RESET_REQUIRED":
		return "reset_required"
	case "UNAVAILABLE", "CONNECTION_NOT_STARTED", "CONNECTION_ERROR":
		return "unavailable"
	case "FORBIDDEN", "UNAUTHORIZED", "PERMISSION_DENIED":
		return "denied"
	default:
		return "failed"
	}
}

// CatalogRead measures ordinary observations, including transport revision checks.
func CatalogRead(duration time.Duration, cached bool, err error) {
	cache := "miss"
	if cached {
		cache = "hit"
	}
	catalogReads.Observe(milliseconds(duration), attr(sdkdiag.KeyCache, cache), attr(sdkdiag.KeyOutcome, catalogOutcome(err)))
}

// RelationshipDeclaration counts provider calls, not individual edges.
func RelationshipDeclaration(err error) {
	declarations.Add(1, attr(sdkdiag.KeyOutcome, catalogOutcome(err)))
}

func LogsWatchRestart(reason string) {
	switch reason {
	case "watch_create_failed", "watch_closed", "watch_closed_empty", "watch_error_event":
	default:
		reason = "other"
	}
	logsWatchRestarts.Add(1, safeAttr(sdkdiag.KeyReason, reason))
}

// WatchEvent counts one change a source took from its informer: kind is the handler that fired (add, update or delete). Informers do not surface bookmarks, so there is no bookmark event.
func WatchEvent(kind string) {
	switch kind {
	case "add":
		kind = "added"
	case "update":
		kind = "modified"
	case "delete":
		kind = "deleted"
	default:
		return
	}
	watchEvents.Add(1, attr(sdkdiag.KeyEvent, kind))
}

// SourceQueueDepth publishes how many events wait in a source's queue. Several sources share the gauge: it holds the last value any of them wrote.
func SourceQueueDepth(depth int) {
	sourceQueueDepth.Set(float64(depth), attr(sdkdiag.KeyQueue, "source_events"))
}

// The reasons an event leaves a source without reaching the host.
const (
	DropQueueOverflow  = "queue_overflow"
	DropUnexpectedType = "unexpected_object_type"
	DropUnexpectedTomb = "unexpected_tombstone_type"
)

// SourceEventDropped counts one event a source discarded. A reason outside the closed set is counted as "other".
func SourceEventDropped(reason string) {
	switch reason {
	case DropQueueOverflow, DropUnexpectedType, DropUnexpectedTomb:
	default:
		reason = "other"
	}
	sourceEventsDrop.Add(1, attr(sdkdiag.KeyReason, reason))
	if reason == DropQueueOverflow {
		telemetry.Health().Degrade(telemetry.HealthQueueOverflow, telemetry.HealthScopePlugin)
	}
}

// WatchError counts one watch an informer lost, by closed reason, and a relist when the loss forces one (the resource version expired or is too large).
func WatchError(err error) {
	reason := watchErrorReason(err)
	watchErrors.Add(1, attr(sdkdiag.KeyReasonClass, reason))
	if reason == "expired" || reason == "too_large" {
		informerRelists.Add(1, attr(sdkdiag.KeyReasonClass, reason))
	}
}

func watchErrorReason(err error) string {
	switch {
	case err == nil:
		return "other"
	case apierrors.IsResourceExpired(err) || apierrors.IsGone(err):
		return "expired"
	case apierrors.HasStatusCause(err, metav1.CauseTypeResourceVersionTooLarge):
		return "too_large"
	case errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF):
		return "eof"
	case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
		return "denied"
	case apierrors.IsServiceUnavailable(err) || apierrors.IsTimeout(err) || apierrors.IsServerTimeout(err) || apierrors.IsTooManyRequests(err):
		return "unavailable"
	case errors.Is(err, context.Canceled):
		return "canceled"
	}
	return "other"
}
