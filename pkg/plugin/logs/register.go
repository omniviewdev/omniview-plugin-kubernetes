package logs

// This file is what signals logs is served with: the resolvers and the kind of the cluster code, for a subject of
// signals rather than the origin of logs v2 (v2adapter.go).

import (
	"context"
	"io"
	"maps"
	"slices"
	"time"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"

	"github.com/omniview/kubernetes/pkg/utils"
)

// The labels that a source of signals has beside those of logs v2.
const (
	dimNamespace = "namespace"
	dimWorkload  = "workload"
)

// pluginID is the plugin whose resources have logs.
const pluginID = "kubernetes"

// Resources are the types of resource that have logs.
func Resources() []string { return slices.Clone(logResources) }

// SignalsOptions is what signals logs serves: the resources of logs v2, and the one kind of source. It reads the
// cluster with the clients that borrow lends.
func SignalsOptions(borrow ClientBorrower) siglogs.ProviderOptions {
	return signalsOptions(lend(borrow), timeutil.RealClock{}, replayCountBound)
}

func signalsOptions(lend lender, clock timeutil.Clock, bound time.Duration) siglogs.ProviderOptions {
	lend = ofSession(lend)
	catalogs := &liveCatalogs{}
	resolvers := sourceResolvers{lend: lend, clock: clock, catalogs: catalogs}
	kind := &logKind{lend: lend, clock: clock, bound: bound, catalogs: catalogs}
	dimensions := []siglogs.Dimension{
		{Key: dimPod, Label: "Pod"}, {Key: dimContainer, Label: "Container"}, {Key: dimNode, Label: "Node"},
		{Key: dimNamespace, Label: "Namespace"}, {Key: dimWorkload, Label: "Workload"},
	}
	options := []signals.LogOption{
		{Kind: signals.LogOptionSince, Label: "Since"},
		{Kind: signals.LogOptionPrevious, Label: "Previous container"},
		{Kind: signals.LogOptionTail, Label: "Tail"},
	}
	resources := make(map[string]siglogs.Resource, len(logResources))
	for _, key := range logResources {
		resources[key] = siglogs.Resource{
			Resolve: resolvers.signalsResolver(key), Dimensions: slices.Clone(dimensions), Options: slices.Clone(options),
		}
	}
	return siglogs.ProviderOptions{
		Resources: resources,
		Kinds:     map[string]siglogs.Kind{kindContainer: {Open: kind.signalsOpen, ReplayCount: kind.signalsReplayCount}},
	}
}

// named is the resource that a subject of signals names: its route, and its namespace and name. The host sends no
// resource object: what else is needed of it is read of the cluster.
func named(origin signals.QuerySubject) (originKey, resourcev2.AccessRoute, error) {
	ref, route := origin.Subject.Reference, origin.Subject.Route
	if origin.PluginID != pluginID || ref == nil || origin.Subject.Part != nil || !slices.Contains(logResources, ref.Address.Type) {
		return originKey{}, route, resourcev2.NewError("UNSUPPORTED", "unsupported native log resource")
	}
	pc := &types.PluginContext{Connection: &types.Connection{ID: route.Connection}}
	name, namespace, err := utils.NativeResourceTarget(pc, nil, ref, &route, ref.Address.Type, true)
	if err != nil {
		return originKey{}, route, err
	}
	return originKey{connection: route.Connection, resource: ref.Address.Type, namespace: namespace, name: name}, route, nil
}

// labelled is the source with the labels of the resource that it is read for, on labels of its own: the catalog keeps
// the ones it has told.
func labelled(source siglogs.LogSource, origin originKey) siglogs.LogSource {
	if source.Labels == nil {
		return source
	}
	source.Labels = maps.Clone(source.Labels)
	source.Labels[dimNamespace] = origin.namespace
	if origin.resource != resourcePods {
		source.Labels[dimWorkload] = origin.name
	}
	return source
}

func (r sourceResolvers) signalsResolver(resource string) siglogs.Resolver {
	return func(ctx context.Context, req siglogs.ResolveRequest) (*siglogs.ResolveResult, error) {
		log := logging.Default()
		origin, route, err := named(req.Origin)
		if err == nil && origin.resource != resource {
			err = resourcev2.NewError("INVALID_REQUEST", "the resource is not of the type that is resolved")
		}
		if err != nil {
			return nil, providerError(safeLogError(ctx, log, "resolve_sources", err))
		}
		s := subject{resource: resource, name: origin.name, namespace: origin.namespace, data: nil, incarnation: ""}
		if incarnation := req.Origin.Subject.Reference.Incarnation; incarnation != nil {
			s.incarnation = *incarnation
		}
		result, err := r.resolve(ctx, log, route, s, req.Watch)
		if err != nil {
			return nil, providerError(err)
		}
		for i := range result.Sources {
			result.Sources[i] = labelled(result.Sources[i], origin)
		}
		if result.Events != nil {
			result.Events = labelledEvents(ctx, result.Events, origin)
		}
		return result, nil
	}
}

// labelledEvents passes the events on, each source with its labels, until they are over, which they are once ctx ends.
func labelledEvents(ctx context.Context, in <-chan siglogs.SourceEvent, origin originKey) <-chan siglogs.SourceEvent {
	out := make(chan siglogs.SourceEvent)
	go func() {
		defer close(out)
		for event := range in {
			event.Source = labelled(event.Source, origin)
			select {
			case out <- event:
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

// signalsRequest is what req asks of the log of a container, which it names and checks against the resource of its
// session.
func signalsRequest(ctx context.Context, req siglogs.OpenRequest) (openRequest, error) {
	origin, route, err := named(req.Origin)
	if err != nil {
		return openRequest{}, err
	}
	target, err := sourceTarget(origin, req.Source.ID, req.Source.Labels)
	if err != nil {
		return openRequest{}, err
	}
	asked := openRequest{
		target: target, route: route, follow: req.Follow, previous: req.Previous, tail: req.TailLines,
		since: req.SinceTime, resume: req.Resume, instance: req.Source.Instance,
	}
	if read := readingOf(ctx); read != nil {
		s := subject{resource: origin.resource, namespace: origin.namespace, name: origin.name}
		if incarnation := req.Origin.Subject.Reference.Incarnation; incarnation != nil {
			s.incarnation = *incarnation
		}
		var known bool
		if asked.pod, known = read.pod(podSourceOf(s, req.Source.ID)); !known {
			return openRequest{}, errAnotherIncarnation // the catalog no longer has the source
		}
	}
	return asked, nil
}

func (k *logKind) signalsOpen(ctx context.Context, req siglogs.OpenRequest) (io.ReadCloser, error) {
	log := logging.Default()
	asked, err := signalsRequest(ctx, req)
	if err != nil {
		return nil, providerError(safeLogError(ctx, log, "open", err))
	}
	reader, err := k.stream(ctx, log, asked)
	if err != nil {
		if read := readingOf(ctx); read != nil && Denied(err) {
			read.refused.Store(true)
		}
		return nil, refusedSource(err)
	}
	return reader, nil
}

func (k *logKind) signalsReplayCount(ctx context.Context, req siglogs.OpenRequest) (int64, error) {
	log := logging.Default()
	asked, err := signalsRequest(ctx, req)
	if err != nil {
		return 0, providerError(safeLogError(ctx, log, "replay_count", err))
	}
	lines, err := k.countReplay(ctx, log, asked)
	return lines, refusedSource(err)
}

// reasonDenied is what a source whose log is refused ends with.
const reasonDenied = "Access to the logs was denied"

// Denied says whether err is a refusal of access: the caller is not signed in, or may not read.
func Denied(err error) bool {
	switch resourcev2.ErrorCode(err) {
	case "FORBIDDEN", "UNAUTHORIZED":
		return true
	}
	return false
}

// refusedSource is what a source fails with: one whose log is refused ends and says so.
func refusedSource(err error) error {
	if Denied(err) {
		return siglogs.EndedError{Reason: reasonDenied}
	}
	return providerError(err)
}

// providerError is err as a kind of failure that signals logs tells apart. A failure that cannot pass fails its source
// at once; signals has no kind for a refusal of access, which is told as one that is not served. What the cluster code
// says of the end of a source is its own already.
func providerError(err error) error {
	switch resourcev2.ErrorCode(err) {
	case "NOT_FOUND":
		return signals.NotFound(err)
	case "INVALID_REQUEST":
		return signals.Invalid(err)
	case "UNSUPPORTED", "FORBIDDEN", "UNAUTHORIZED":
		return signals.Unsupported(err)
	case "UNAVAILABLE":
		return signals.Unavailable(err)
	}
	return err
}
