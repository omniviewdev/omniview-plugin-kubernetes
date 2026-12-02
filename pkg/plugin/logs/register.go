package logs

import (
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/logs"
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
	perResource := sourceResolvers{lend: lend, clock: clock}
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
	kind := &logKind{lend: lend, clock: clock, bound: bound}
	return logsv2.PluginOpts{Resources: resources, Kinds: map[string]logsv2.SourceKind{kindContainer: kind.sourceKind()}}
}

// handlers are the log handlers of the plugin. A Pod's handler also serves the Pods that the
// group resources below resolve to (the SDK streams a group's sources through it).
func handlers(borrow ClientBorrower) map[string]logs.Handler {
	return handlersWithin(borrow, replayCountBound, nil)
}

// handlersWithin are the log handlers with their count bounded by bound and the clock the count resolves a
// relative window by (nil: the time). The count and the stream of an opening share what they must through
// one openings.
func handlersWithin(borrow ClientBorrower, bound time.Duration, now func() time.Time) map[string]logs.Handler {
	shared := newOpenings(now)
	return map[string]logs.Handler{
		"k8s:/pods": {
			Plugin:   pluginid.ID,
			Resource: "k8s:/pods",
			Handler:  nativeHandlerWith(borrow, shared),
			// ReplayCount lets a reader that asks for replay markers know where each source's
			// replay ends. Handler is the stream as it always was.
			ReplayCount:   nativeReplayCountWith(borrow, bound, shared),
			SourceBuilder: PodSourceBuilder,
			TargetBuilder: logs.ActionTargetBuilder{
				Paths: []string{
					"$.spec.containers[*]",
					"$.spec.initContainers[*]",
					"$.spec.ephemeralContainers[*]",
				},
				Selectors:     map[string]string{"container": "$.name"},
				LabelSelector: "container",
			},
		},
	}
}

func resolvers(borrow ClientBorrower) map[string]logs.SourceResolver {
	return map[string]logs.SourceResolver{
		"k8s:apps/deployments":  nativeResolver(borrow, DeploymentSourceResolver),
		"k8s:apps/statefulsets": nativeResolver(borrow, StatefulSetSourceResolver),
		"k8s:apps/daemonsets":   nativeResolver(borrow, DaemonSetSourceResolver),
		"k8s:apps/replicasets":  nativeResolver(borrow, ReplicaSetSourceResolver),
		"k8s:batch/jobs":        nativeResolver(borrow, JobSourceResolver),
		"k8s:batch/cronjobs":    nativeResolver(borrow, CronJobSourceResolver),
	}
}
