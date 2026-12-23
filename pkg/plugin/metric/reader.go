package metric

import (
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
)

// Reader is the reader of the metrics API that the finite registration serves. Whatever else reads through it shares its
// clients, its memory of failures and its limits.
type Reader struct{ native *nativeProvider }

// Query reads the current CPU usage and memory working set of Pods or of Nodes, as the finite registration does.
func (r *Reader) Query(pc *types.PluginContext, query sdkmetric.ResourceMetricsQuery) (*sdkmetric.ResourceMetricsResponse, error) {
	return r.native.query(pc, query)
}

// Source is the native source of a connection, which a query names.
func Source(connectionID string) sdkmetric.MetricSourceRef {
	return sdkmetric.MetricSourceRef{PluginID: "kubernetes", ConnectionID: connectionID, Native: true}
}

// The metrics that the reader answers.
const (
	PodCPU     = nativeCPU
	PodMemory  = nativeMemory
	NodeCPU    = nativeNodeCPU
	NodeMemory = nativeNodeMemory
	// MaxTargets is the most targets of one query.
	MaxTargets = nativeMaxTargets
)

// Definitions are what the plugin defines of its metrics, the queries that a Prometheus answers them by among them.
func Definitions() []sdkmetric.MetricDefinition {
	// The catalog holds nothing of a connection.
	catalog, err := metricOwnerCatalog(nil)
	if err != nil {
		return nil
	}
	return catalog.Definitions
}
