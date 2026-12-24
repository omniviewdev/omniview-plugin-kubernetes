package logs

// This file is the whole of what logs v2 (the capability log.v2) is to the plugin: the cluster code speaks the types of
// signals logs, and this turns them into those of logs v2 until the old app no longer asks for them.

import (
	"context"
	"errors"
	"io"
	"slices"
	"time"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"

	"github.com/omniview/kubernetes/pkg/utils"
)

// Register registers the log capability with the Kubernetes plugin: contract v2, the capability
// log.v2, and no other. A registration that cannot work is refused by the SDK, with the class
// INVALID_REQUEST.
func Register(plugin *sdk.Plugin, borrow ClientBorrower) error {
	return logsv2.RegisterPlugin(plugin, registration(lend(borrow), timeutil.RealClock{}, replayCountBound))
}

// registration is everything the plugin registers for logs v2: the resources, and the one kind of source
// that serves them. It reads the cluster through lend, and counts the replay of a container on clock,
// within bound.
//
// A resource is a Pod or a workload that controls pods, itself or through the objects it controls (a Deployment, a CronJob). Its dimensions are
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

// resolver is the SourceResolver of the logs of resource.
//
// The origin is checked against the connection of the call before any client is borrowed: its route
// must be that connection, a reference needs its route, and the data and the reference must name the
// same resource, of the kind of the resource.
func (r sourceResolvers) resolver(resource string) logsv2.SourceResolver {
	return func(ctx *types.PluginContext, req logsv2.ResolveRequest) (*logsv2.ResolveResult, error) {
		log, base := logsLogger(ctx), logsBaseContext(ctx)
		name, namespace, err := utils.NativeResourceTarget(ctx, req.Origin.ResourceData, req.Origin.Reference, req.Origin.Route, resource, true)
		if err != nil {
			return nil, safeLogError(base, log, "resolve_sources", err)
		}
		resolved, err := r.resolve(base, log, logRoute(ctx, req.Origin.Route),
			subject{resource: resource, name: name, namespace: namespace, data: req.Origin.ResourceData}, req.Watch)
		if err != nil {
			return nil, err
		}
		result := &logsv2.ResolveResult{Sources: make([]logsv2.LogSource, len(resolved.Sources))}
		for i, source := range resolved.Sources {
			result.Sources[i] = logsv2.LogSource(source)
		}
		if resolved.Events != nil {
			result.Events = eventsV2(base, resolved.Events)
		}
		return result, nil
	}
}

// eventsV2 passes the events on until they are over, which they are once ctx ends.
func eventsV2(ctx context.Context, in <-chan siglogs.SourceEvent) <-chan logsv2.SourceEvent {
	out := make(chan logsv2.SourceEvent)
	go func() {
		defer close(out)
		for event := range in {
			select {
			case out <- logsv2.SourceEvent{
				Type: logsv2.SourceEventType(event.Type), Source: logsv2.LogSource(event.Source), Reason: event.Reason,
			}:
			case <-ctx.Done():
				// Nobody reads any more: what is left is let go, so that the watch ends.
				for range in {
				}
				return
			}
		}
	}()
	return out
}

// sourceKind is the kind as the SDK registers it.
func (k *logKind) sourceKind() logsv2.SourceKind {
	return logsv2.SourceKind{Open: k.open, ReplayCount: k.replayCount}
}

// v2Request is what req asks of the log of a container, which it names and checks against the origin of the session
// and its route: its route is the connection of the call, a reference has its route, and the reference and the data
// name the same resource.
func v2Request(ctx *types.PluginContext, req logsv2.OpenRequest) (openRequest, error) {
	origin := req.Origin
	if !slices.Contains(logResources, origin.ResourceKey) {
		return openRequest{}, resourcev2.NewError("INVALID_REQUEST", "unsupported native log resource type")
	}
	name, namespace, err := utils.NativeResourceTarget(ctx, origin.ResourceData, origin.Reference, origin.Route, origin.ResourceKey, true)
	if err != nil {
		return openRequest{}, err
	}
	route := logRoute(ctx, origin.Route)
	target, err := sourceTarget(
		originKey{connection: route.Connection, resource: origin.ResourceKey, namespace: namespace, name: name},
		req.Source.ID, req.Source.Labels)
	if err != nil {
		return openRequest{}, err
	}
	return openRequest{
		target: target, route: route, follow: req.Follow, previous: req.Previous, tail: req.TailLines,
		since: req.SinceTime, resume: (*siglogs.Resume)(req.Resume), instance: req.Source.Instance,
	}, nil
}

func (k *logKind) open(ctx *types.PluginContext, req logsv2.OpenRequest) (io.ReadCloser, error) {
	log, base := logsLogger(ctx), logsBaseContext(ctx)
	asked, err := v2Request(ctx, req)
	if err != nil {
		return nil, safeLogError(base, log, "open", err)
	}
	reader, err := k.stream(base, log, asked)
	if err != nil {
		return nil, errorV2(err)
	}
	return readerV2{reader}, nil
}

func (k *logKind) replayCount(ctx *types.PluginContext, req logsv2.OpenRequest) (int64, error) {
	log, base := logsLogger(ctx), logsBaseContext(ctx)
	asked, err := v2Request(ctx, req)
	if err != nil {
		return 0, unresolved(base, log, req, err)
	}
	lines, err := k.countReplay(base, log, asked)
	return lines, errorV2(err)
}

// unresolved is what a count of a source that could not be named answers. One of a range is not counted whatever it
// names.
func unresolved(ctx context.Context, log logging.Logger, req logsv2.OpenRequest, err error) error {
	if req.SinceTime != nil && req.TailLines == 0 {
		return logsv2.ErrReplayUnknown
	}
	return safeLogError(ctx, log, "replay_count", err)
}

// readerV2 is a stream as logs v2 reads it.
type readerV2 struct{ io.ReadCloser }

func (r readerV2) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	if err != nil && err != io.EOF {
		err = errorV2(err)
	}
	return n, err
}

// errorV2 is err in the words that logs v2 understands.
func errorV2(err error) error {
	var ended siglogs.EndedError
	switch {
	case errors.As(err, &ended):
		return logsv2.EndedError{Reason: ended.Reason}
	case errors.Is(err, siglogs.ErrSourceNotReady):
		return logsv2.ErrSourceNotReady
	case errors.Is(err, siglogs.ErrReplayUnknown):
		return logsv2.ErrReplayUnknown
	}
	return err
}
