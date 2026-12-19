package diag

import (
	"time"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var (
	tokenRefreshes, _    = sdkdiag.Default().Counter("omniview.plugin.self.auth.token_refreshes", "1")
	clientBuilds, _      = sdkdiag.Default().Counter("omniview.plugin.self.client.builds", "1")
	informerSources, _   = sdkdiag.Default().Gauge("omniview.plugin.self.informer.sources", "1")
	sourceSync, _        = sdkdiag.Default().Histogram("omniview.plugin.self.source.sync.duration", "s", []float64{0.1, 0.5, 1, 5, 10, 30, 60})
	catalogRefreshes, _  = sdkdiag.Default().Counter("omniview.plugin.self.catalog.refreshes", "1")
	catalogReads, _      = sdkdiag.Default().Histogram("omniview.plugin.self.catalog.read.duration", "s", []float64{0.00001, 0.0001, 0.001, 0.01, 0.1, 1, 5})
	declarations, _      = sdkdiag.Default().Counter("omniview.plugin.self.relationships.declarations", "1")
	logsWatchRestarts, _ = sdkdiag.Default().Counter("omniview.plugin.self.logs.watch.restarts", "1")
)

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
func TokenRefresh(outcome string) {
	tokenRefreshes.Add(1, safeAttr(sdkdiag.KeyOutcome, metricOutcome(outcome)))
}
func ClientBuild(operation, outcome string) {
	switch operation {
	case "detect", "rest_config", "clientset", "dynamic", "discovery", "complete":
	default:
		operation = "other"
	}
	clientBuilds.Add(1, safeAttr(sdkdiag.KeyOperation, operation), safeAttr(sdkdiag.KeyOutcome, metricOutcome(outcome)))
}
func InformerSources(n int) { informerSources.Set(float64(n)) }
func SourceSync(d time.Duration, outcome string) {
	sourceSync.Observe(d.Seconds(), safeAttr(sdkdiag.KeyOutcome, metricOutcome(outcome)))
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
	catalogReads.Observe(duration.Seconds(), attr(sdkdiag.KeyCache, cache), attr(sdkdiag.KeyOutcome, catalogOutcome(err)))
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
