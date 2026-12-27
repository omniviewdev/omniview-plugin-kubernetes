package logs

import (
	"context"

	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
)

// lender lends the client of a connection for as long as its callback runs.
type lender func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error

// lend adapts the borrower that the resource provider gives the plugin.
func lend(borrow ClientBorrower) lender {
	return func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return borrow(ctx, route, func(ctx context.Context, client *kubernetes.Clientset) error { return use(ctx, client) })
	}
}

// sourceResolvers lists, and follows, the sources of the logs of a resource.
type sourceResolvers struct {
	lend  lender
	clock timeutil.Clock
	// catalogs is where the catalog of each session that follows is kept, for the kind to ask.
	catalogs *liveCatalogs
}

// resolve lists the sources of s, which is reached over route, and follows them where watch is true.
//
// The client is borrowed for the sources to be listed, and for as long as they are followed: the lease ends when the
// events do, after ctx, so that the connection it belongs to is not retired from under a watch.
//
// An error is classified, and carries no text of the cluster (safeLogError).
func (r sourceResolvers) resolve(
	ctx context.Context, log logging.Logger, route resourcev2.AccessRoute, s subject, watch bool,
) (*siglogs.ResolveResult, error) {
	type resolved struct {
		result *siglogs.ResolveResult
		err    error
	}
	ready := make(chan resolved, 1)
	key := originKey{connection: route.Connection, resource: s.resource, namespace: s.namespace, name: s.name}
	go func() {
		sent := false
		err := r.lend(ctx, route, func(nativeCtx context.Context, client kubernetes.Interface) error {
			eng := &engine{log: log, clock: r.clock}
			listed, err := eng.open(nativeCtx, client, s)
			if err != nil {
				return err
			}
			result := &siglogs.ResolveResult{Sources: listed.sources}
			listed.catalog.lastRead = func(source string) string { return r.catalogs.lastRead(route.Connection + "/" + source) }
			if !watch {
				ready <- resolved{result: result}
				sent = true
				return nil
			}
			events := make(chan siglogs.SourceEvent, 16)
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
			ready <- resolved{err: safeLogError(ctx, log, "resolve_sources", err)}
		}
	}()
	res := <-ready
	return res.result, res.err
}
