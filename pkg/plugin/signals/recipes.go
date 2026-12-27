package signals

import (
	"slices"
	"strings"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/unit"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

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
	out := make([]sdk.Descriptor, 0, len(definitions)+len(workloadKinds)*len(nativeSignals))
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
	return append(out, workloadRecipes(source, definitions)...)
}

// workloadKind is a workload whose CPU and memory a source sums by itself.
type workloadKind struct {
	// word is the kind in a signal's id, and kind as kube-state-metrics says it.
	word, kind, resource string
}

var workloadKinds = [...]workloadKind{
	{"deployment", "Deployment", resourceDeployments},
	{"statefulset", "StatefulSet", resourceStatefulSets},
	{"daemonset", "DaemonSet", resourceDaemonSets},
}

// workloadRecipes are the CPU and the memory of a workload, one series each, summed at the source over the Pods that
// it owned at each moment (those that are gone count for the time that they ran), and the number of Pods it owned then.
// Who owned a Pod is what kube-state-metrics says of it, never what its name looks like. A recipe is published once for
// its signal's id, so each kind has its own ids.
func workloadRecipes(source sdk.Source, definitions []sdkmetric.MetricDefinition) []sdk.Descriptor {
	const ofPod = `,pod=~"{{pod}}"`
	const scope = `cluster=~"{{cluster}}",namespace=~"{{namespace}}"`
	// kube-state-metrics stops naming a Pod the moment it is gone, while the rate of the Pod that replaces it still has
	// to fill: its last word is held as long as the rate looks back.
	held := func(selector string) string { return "last_over_time(" + selector + "[5m])" }
	now := func(selector string) string { return selector }
	out := make([]sdk.Descriptor, 0, len(workloadKinds)*(len(nativeSignals)+1))
	add := func(workload workloadKind, id, display, query string, measure unit.ID, rangeReuse bool) {
		out = append(out, sdk.Descriptor{
			ID: id, Kind: sdk.KindSeries, Unit: measure, Display: display,
			Applies: sdk.Applies{Targets: []sdk.Target{{Provider: resourceProvider, Type: workload.resource}}},
			Source:  source, RangeReuse: rangeReuse,
			Recipe: &sdk.Recipe{
				ID: id, Evaluator: recipeEvaluator, Expression: query, Unit: measure,
				Params: []sdk.RecipeParam{
					{Name: "cluster"},
					{Name: "namespace", Value: "subject.scope.namespace"},
					{Name: "owner_name", Value: "subject.id"},
				},
			},
		})
	}
	for _, workload := range workloadKinds {
		for _, signal := range nativeSignals {
			at := slices.IndexFunc(definitions, func(d sdkmetric.MetricDefinition) bool { return d.ID == signal.ofPod })
			if at < 0 {
				continue
			}
			definition := definitions[at]
			measured := "usage"
			if signal.id == signalMemory {
				measured = "working_set"
			}
			// What each Pod of the namespace uses, as the recipe of a Pod reads it, by who owns it.
			query := "sum by (cluster,namespace,owner_name) ((" + strings.ReplaceAll(definition.Query, ofPod, "") +
				") * on (cluster,namespace,pod) group_left (owner_name) " + ownedPods(workload.kind, scope, held) + ")"
			add(workload, strings.Split(signal.id, ".")[0]+"."+workload.word+"_"+measured, definition.Name+" of a "+workload.kind,
				query, unit.ID(definition.Unit), definition.RangeReuse)
		}
	}
	for _, workload := range workloadKinds {
		// Counted as they are at each moment: a Pod that is held for its rate would be counted beside its successor.
		query := "count by (cluster,namespace,owner_name) (" + ownedPods(workload.kind, scope, now) + ")"
		add(workload, "pods."+workload.word+"_count", "Pods of a "+workload.kind, query, unit.Count, true)
	}
	return out
}

// ownedPods is 1 for each Pod of the workload asked about, with the workload as its owner_name. A Deployment's Pods
// are those of the ReplicaSets that it owns. `read` says how an owner is read.
func ownedPods(kind, scope string, read func(selector string) string) string {
	const byPod = "max by (cluster,namespace,pod,owner_name) "
	if kind != "Deployment" {
		return byPod + "(" + read("kube_pod_owner{"+scope+`,owner_kind="`+kind+`",owner_name=~"{{owner_name}}"}`) + ")"
	}
	sets := "label_replace(max by (cluster,namespace,replicaset,owner_name) (" +
		read("kube_replicaset_owner{"+scope+`,owner_kind="Deployment",owner_name=~"{{owner_name}}"}`) +
		`), "deployment", "$1", "owner_name", "(.*)")`
	pods := "label_replace(" + read("kube_pod_owner{"+scope+`,owner_kind="ReplicaSet"}`) + `, "replicaset", "$1", "owner_name", "(.*)")`
	return byPod + `(label_replace(max by (cluster,namespace,pod,replicaset) (` + pods + ") * on (cluster,namespace,replicaset) group_left (deployment) " + sets +
		`, "owner_name", "$1", "deployment", "(.*)"))`
}
