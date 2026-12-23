package signals

import (
	"slices"
	"strings"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/unit"

	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
)

const (
	signalCPU    = "cpu.usage"
	signalMemory = "memory.working_set"

	recipeEvaluator = "promql"
	// The two sources of the plugin's signals: what it reads of the metrics API itself, and what it defines of
	// cAdvisor and kube-state-metrics for a Prometheus to evaluate.
	nativeProviderID = "metrics-server"
	recipeProviderID = "cadvisor"
)

// signalID is the id of a signal for the id of a metric definition: kubernetes.pod.network_receive_packets is
// network.receive_packets.
func signalID(metricID string) string {
	switch metricID {
	case pluginmetric.PodCPU:
		return signalCPU
	case pluginmetric.PodMemory:
		return signalMemory
	}
	return strings.Replace(strings.TrimPrefix(metricID, "kubernetes.pod."), "_", ".", 1)
}

// recipes are the descriptors of the signals that the plugin defines for another source to evaluate, one for each
// query that it defines of a Pod.
func recipes(connection string) []sdk.Descriptor {
	source := sdk.Source{PluginID: pluginID, ConnectionID: connection, ProviderID: recipeProviderID}
	definitions := pluginmetric.Definitions()
	out := make([]sdk.Descriptor, 0, len(definitions))
	for _, definition := range definitions {
		if definition.QueryLanguage != recipeEvaluator || !slices.Contains(definition.ResourceKeys, resourcePods) {
			continue
		}
		id, measure := signalID(definition.ID), unit.ID(definition.Unit)
		out = append(out, sdk.Descriptor{
			ID: id, Kind: sdk.KindSeries, Unit: measure, Display: definition.Name,
			Applies: sdk.Applies{Targets: []sdk.Target{{Provider: resourceProvider, Type: resourcePods}}},
			Source:  source, RangeReuse: definition.RangeReuse,
			Recipe: &sdk.Recipe{
				ID: id, Evaluator: recipeEvaluator, Expression: definition.Query, Unit: measure,
				Params: []sdk.RecipeParam{
					// The value of the cluster label is the person's to say: empty matches the series that have none.
					{Name: "cluster"},
					{Name: "namespace", Value: "subject.scope.namespace"},
					{Name: "pod", Value: "subject.id"},
				},
			},
		})
	}
	return out
}
