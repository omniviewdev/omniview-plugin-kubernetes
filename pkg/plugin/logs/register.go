package logs

import (
	"slices"
	"time"

	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// Register registers the log capability with the Kubernetes plugin: contract v2, the capability
// log.v2, and no other. A registration that cannot work is refused by the SDK, with the class
// INVALID_REQUEST.
func Register(plugin *sdk.Plugin, borrow ClientBorrower) error {
	return logsv2.RegisterPlugin(plugin, registration(lend(borrow), timeutil.RealClock{}, replayCountBound))
}

// registration is everything the plugin registers for logs: the resources, and the one kind of source
// that serves them. It reads the cluster through lend, and counts the replay of a container on clock,
// within bound.
//
// A resource is a Pod or a workload that controls pods (a CronJob is not served). Its dimensions are
// the pod, the container and the node, in the order the viewer groups and filters by; it supports
// since, previous and tail; its limit ceiling is the SDK's.
func registration(lend lender, clock timeutil.Clock, bound time.Duration) logsv2.PluginOpts {
	catalogs := &liveCatalogs{}
	perResource := sourceResolvers{lend: lend, clock: clock, catalogs: catalogs}
	dimensions := []logsv2.SourceDimension{
		{Key: dimPod, Label: "Pod"}, {Key: dimContainer, Label: "Container"}, {Key: dimNode, Label: "Node"},
	}
	options := []logsv2.LogOption{
		{Kind: logsv2.OptionSince, Label: "Since"}, {Kind: logsv2.OptionPrevious, Label: "Previous container"}, {Kind: logsv2.OptionTail, Label: "Tail"},
	}
	resources := make(map[string]logsv2.LogResource, len(logResources))
	for _, key := range logResources {
		resources[key] = logsv2.LogResource{
			Resolve:    perResource.resolver(key),
			Dimensions: slices.Clone(dimensions),
			Options:    slices.Clone(options),
		}
	}
	kind := &logKind{lend: lend, clock: clock, bound: bound, catalogs: catalogs}
	return logsv2.PluginOpts{Resources: resources, Kinds: map[string]logsv2.SourceKind{kindContainer: kind.sourceKind()}}
}
