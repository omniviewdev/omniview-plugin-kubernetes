package metric

import (
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
)

// Reader is the reader of the metrics API that the finite registration serves. Whatever else reads through it shares its
// clients, its memory of failures and its limits.
type Reader struct{ native *nativeProvider }

// Query reads the current CPU usage and memory working set of Pods or of Nodes, as the finite registration does, of
// at most MaxTargets of them: a namespace is read once however many of its Pods are asked. A metrics API that the
// cluster does not serve makes its targets unsupported.
func (r *Reader) Query(pc *types.PluginContext, query sdkmetric.ResourceMetricsQuery) (*sdkmetric.ResourceMetricsResponse, error) {
	return r.native.scan(pc, query, nativeRead{maxTargets: MaxTargets, unserved: "unsupported"})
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
	// MaxTargets is the most targets of one query of the reader.
	MaxTargets = 10_000
	// MaxTargetsOfAFiniteQuery is the most of one query of the finite registration.
	MaxTargetsOfAFiniteQuery = nativeMaxTargets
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
