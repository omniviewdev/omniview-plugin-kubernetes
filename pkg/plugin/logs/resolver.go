package logs

import (
	"context"

	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"

	"github.com/omniview/kubernetes/pkg/utils"
)

// lender lends the client of a connection for as long as its callback runs.
type lender func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error

// lend adapts the borrower that the resource provider gives the plugin.
func lend(borrow ClientBorrower) lender {
	return func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return borrow(ctx, route, func(ctx context.Context, client *kubernetes.Clientset) error { return use(ctx, client) })
	}
}

// sourceResolvers makes the SourceResolver of each resource the plugin serves logs for.
type sourceResolvers struct {
	lend  lender
	clock timeutil.Clock
	// catalogs is where the catalog of each session that follows is kept, for the kind to ask.
	catalogs *liveCatalogs
}

// resolver is the SourceResolver of the logs of resource.
//
// The origin is checked against the connection of the call before any client is borrowed: its route
// must be that connection, a reference needs its route, and the data and the reference must name the
// same resource, of the kind of the resource. The client is borrowed for the sources to be listed, and
// for as long as they are followed: the lease ends when the events do, after the context of the call,
// so that the connection it belongs to is not retired from under a watch.
//
// An error is classified, and carries no text of the cluster (safeLogError).
func (r sourceResolvers) resolver(resource string) logsv2.SourceResolver {
	return func(ctx *types.PluginContext, req logsv2.ResolveRequest) (*logsv2.ResolveResult, error) {
		log, base := logsLogger(ctx), logsBaseContext(ctx)
		name, namespace, err := utils.NativeResourceTarget(ctx, req.Origin.ResourceData, req.Origin.Reference, req.Origin.Route, resource, true)
		if err != nil {
			return nil, safeLogError(base, log, "resolve_sources", err)
		}

		type resolved struct {
			result *logsv2.ResolveResult
			err    error
		}
		ready := make(chan resolved, 1)
		key := originKey{connection: logRoute(ctx, req.Origin.Route).Connection, resource: resource, namespace: namespace, name: name}
		go func() {
			sent := false
			err := r.lend(ctx.Context, logRoute(ctx, req.Origin.Route), func(nativeCtx context.Context, client kubernetes.Interface) error {
				eng := &engine{log: log, clock: r.clock}
				listed, err := eng.open(nativeCtx, client, subject{resource: resource, name: name, namespace: namespace, data: req.Origin.ResourceData})
				if err != nil {
					return err
				}
				result := &logsv2.ResolveResult{Sources: listed.sources}
				if !req.Watch {
					ready <- resolved{result: result}
					sent = true
					return nil
				}
				events := make(chan logsv2.SourceEvent, 16)
				result.Events = events
				// The catalog is known to the kind before the first source is opened, and until the events are over.
				defer r.catalogs.add(key, listed.catalog)()
				ready <- resolved{result: result}
				sent = true
				// Keep the lease until the events are over: they end with the context.
				listed.run(nativeCtx, events)
				return nil
			})
			if !sent {
				ready <- resolved{err: safeLogError(base, log, "resolve_sources", err)}
			}
		}()
		res := <-ready
		return res.result, res.err
	}
}
