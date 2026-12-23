package signals

import (
	"context"
	"slices"
	"strconv"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/unit"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/utils"
)

// maxSampleAge is the age beyond which a sample of the metrics API says nothing of now.
const maxSampleAge = 2 * time.Minute

type nativeSignal struct {
	id, display   string
	unit          unit.ID
	ofPod, ofNode string
}

var nativeSignals = [...]nativeSignal{
	{signalCPU, "CPU usage", unit.Cores, pluginmetric.PodCPU, pluginmetric.NodeCPU},
	{signalMemory, "Memory working set", unit.Bytes, pluginmetric.PodMemory, pluginmetric.NodeMemory},
}

// natives are the descriptors of the signals that the plugin reads itself.
func natives(connection string) []sdk.Descriptor {
	source := nativeSourceOf(connection)
	types := []string{resourcePods, resourceNodes, resourceDeployments, resourceStatefulSets, resourceDaemonSets, resourceReplicaSets, resourceJobs}
	targets := make([]sdk.Target, len(types))
	for i, t := range types {
		targets[i] = sdk.Target{Provider: resourceProvider, Type: t}
	}
	out := make([]sdk.Descriptor, len(nativeSignals))
	for i, signal := range nativeSignals {
		out[i] = sdk.Descriptor{
			ID: signal.id, Kind: sdk.KindNumeric, Unit: signal.unit, Display: signal.display,
			Applies: sdk.Applies{Targets: slices.Clone(targets)}, Source: source, MinInterval: 15 * time.Second,
		}
	}
	return out
}

func nativeSourceOf(connection string) sdk.Source {
	return sdk.Source{PluginID: pluginID, ConnectionID: connection, ProviderID: nativeProviderID, Native: true}
}

// reading is what is known of one signal of one subject: a value and when it was measured, or the status that says
// why there is none.
type reading struct {
	status   sdk.Status
	value    float64
	observed time.Time
	scope    sdk.IdentityScope
}

// podKey names what is read: a Pod, or a Node, which has no namespace.
type podKey struct{ resource, namespace, name, incarnation string }

// wanted is what is read of a subject: the Pods or the Node whose readings make its own, or the status that it has
// without any.
type wanted struct {
	status sdk.Status
	total  bool
	keys   []podKey
}

// read returns a reading for every subject of the request and every native signal.
func (p *provider) read(ctx context.Context, request sdk.QueryRequest) ([][len(nativeSignals)]reading, error) {
	wants, targets := p.resolve(ctx, request)
	read, err := p.sample(ctx, request, targets)
	if err != nil {
		return nil, err
	}
	// A sample is as old as it is now, as the metrics API's reader has it: what it holds is what it holds now, whatever
	// instant the read names.
	at := p.now()
	age := request.Window.Current.MaxSampleAge
	if age <= 0 || age > maxSampleAge {
		age = maxSampleAge
	}
	out := make([][len(nativeSignals)]reading, len(request.Subjects))
	for i, want := range wants {
		for s := range nativeSignals {
			out[i][s] = combine(want, read, s, at, age)
		}
	}
	return out, nil
}

// combine makes the reading of a subject of one signal. A total is a value only when every one of its pods has one,
// and it is as old as the oldest.
func combine(want wanted, read map[podKey][len(nativeSignals)]reading, signal int, at time.Time, age time.Duration) reading {
	if want.status != "" {
		return reading{status: want.status}
	}
	out := reading{status: sdk.StatusOK, scope: sdk.ScopeIncarnation}
	for _, key := range want.keys {
		one, ok := read[key]
		if !ok {
			return reading{status: sdk.StatusFailed}
		}
		r := one[signal]
		if r.status == sdk.StatusOK && !r.observed.IsZero() && at.Sub(r.observed) > age {
			r = reading{status: sdk.StatusMissing}
		}
		if r.status != sdk.StatusOK {
			if want.total && r.status != sdk.StatusDenied && r.status != sdk.StatusFailed {
				r.status = sdk.StatusMissing
			}
			return reading{status: r.status}
		}
		out.value += r.value
		if out.observed.IsZero() || !r.observed.IsZero() && r.observed.Before(out.observed) {
			out.observed = r.observed
		}
		if r.scope != sdk.ScopeIncarnation {
			out.scope = sdk.ScopeName
		}
	}
	if len(want.keys) == 0 {
		return reading{status: sdk.StatusMissing}
	}
	return out
}

// sample reads the metrics API for the targets, Pods and Nodes apart, at most MaxTargets at a time.
func (p *provider) sample(ctx context.Context, request sdk.QueryRequest, targets []target) (map[podKey][len(nativeSignals)]reading, error) {
	out := make(map[podKey][len(nativeSignals)]reading, len(targets))
	if len(targets) == 0 {
		return out, nil
	}
	route := request.Subjects[0].Subject.Route
	err := p.connections.WithConnection(ctx, route, func(ctx context.Context, connection types.Connection) error {
		pc := &types.PluginContext{Context: ctx, Connection: &connection}
		for _, batch := range batches(targets) {
			p.sampleBatch(pc, batch, out)
		}
		return nil
	})
	if err != nil && ctx.Err() == nil {
		return nil, sdk.Unavailable(err)
	}
	return out, nil
}

type target struct {
	key    podKey
	native sdkmetric.ResourceMetricTarget
}

// batches groups the targets into the queries that the reader takes: one resource, no name twice, at most
// MaxTargets.
func batches(targets []target) [][]target {
	type name struct{ resource, namespace, name string }
	var out [][]target
	var held []map[name]bool
	for _, t := range targets {
		n := name{t.key.resource, t.key.namespace, t.key.name}
		i := slices.IndexFunc(held, func(names map[name]bool) bool {
			if names[n] || len(names) >= pluginmetric.MaxTargets {
				return false
			}
			for other := range names {
				return other.resource == n.resource
			}
			return true
		})
		if i < 0 {
			i = len(out)
			out, held = append(out, nil), append(held, map[name]bool{})
		}
		out[i] = append(out[i], t)
		held[i][n] = true
	}
	return out
}

// sampleBatch reads one batch. What it cannot read stays without a reading, which is failed.
func (p *provider) sampleBatch(pc *types.PluginContext, batch []target, out map[podKey][len(nativeSignals)]reading) {
	node := batch[0].key.resource == resourceNodes
	query := sdkmetric.ResourceMetricsQuery{
		Source: pluginmetric.Source(pc.Connection.ID), Shape: "current",
		Targets: make([]sdkmetric.ResourceMetricTarget, len(batch)),
	}
	for _, signal := range nativeSignals {
		if node {
			query.MetricIDs = append(query.MetricIDs, signal.ofNode)
		} else {
			query.MetricIDs = append(query.MetricIDs, signal.ofPod)
		}
	}
	for i := range batch {
		query.Targets[i] = batch[i].native
		query.Targets[i].Token = strconv.Itoa(i)
	}
	response, err := p.reader.Query(pc, query)
	if err != nil || response == nil {
		return
	}
	for _, result := range response.Results {
		i, err := strconv.Atoi(result.ResourceToken)
		if err != nil || i < 0 || i >= len(batch) {
			continue
		}
		s := slices.Index(query.MetricIDs, result.MetricID)
		if s < 0 {
			continue
		}
		readings, ok := out[batch[i].key]
		if !ok {
			for unanswered := range readings {
				readings[unanswered].status = sdk.StatusFailed
			}
		}
		readings[s] = readingOf(result)
		out[batch[i].key] = readings
	}
}

func readingOf(result sdkmetric.ResourceMetricResult) reading {
	status := sdk.Status(result.Status)
	switch status {
	case sdk.StatusOK:
		if result.Value == nil {
			return reading{status: sdk.StatusMissing}
		}
		out := reading{status: status, value: *result.Value, scope: sdk.ScopeName}
		if result.IdentityScope == string(sdk.ScopeIncarnation) {
			out.scope = sdk.ScopeIncarnation
		}
		if result.ObservedAt != nil {
			out.observed = *result.ObservedAt
		}
		return out
	case sdk.StatusMissing, sdk.StatusUnsupported, sdk.StatusDenied, sdk.StatusAmbiguous, sdk.StatusInvalidContext:
		return reading{status: status}
	}
	return reading{status: sdk.StatusFailed}
}

// identity is the namespace and the name that a subject's reference gives, and whether the reader takes them.
func identity(connection string, subject sdk.QuerySubject, resource string) (namespace, name string, ok bool) {
	pc := &types.PluginContext{Connection: &types.Connection{ID: connection}}
	ref := subject.Subject.Reference
	name, namespace, err := utils.NativeResourceTarget(pc, nil, ref, &subject.Subject.Route, resource, resource != resourceNodes)
	if err != nil || len(validation.IsDNS1123Subdomain(name)) != 0 ||
		resource != resourceNodes && len(validation.IsDNS1123Label(namespace)) != 0 {
		return "", "", false
	}
	return namespace, name, true
}

// frames makes the numeric frame of each signal of the request, with a row for each subject.
func frames(request sdk.QueryRequest, readings [][len(nativeSignals)]reading) (sdk.QueryResponse, error) {
	response := sdk.QueryResponse{Frames: make([]sdk.Frame, 0, len(request.Signals))}
	for _, id := range request.Signals {
		s := slices.IndexFunc(nativeSignals[:], func(signal nativeSignal) bool { return signal.id == id })
		spec := sdk.NumericSpec{Source: nativeSourceOf(request.Connection), Signal: id, Rows: len(request.Subjects)}
		if s >= 0 {
			spec.Display, spec.Unit = nativeSignals[s].display, nativeSignals[s].unit
			spec.IdentityScope = sdk.ScopeIncarnation
			for _, r := range readings {
				if r[s].status == sdk.StatusOK && r[s].scope != sdk.ScopeIncarnation {
					spec.IdentityScope = sdk.ScopeName
				}
			}
		}
		builder := sdk.NewNumeric(spec)
		for i, subject := range request.Subjects {
			n, err := builder.AddSubject(subject.PluginID, subject.Subject)
			if err != nil {
				return sdk.QueryResponse{}, sdk.Invalid(err)
			}
			switch {
			case s < 0:
				builder.NoValue(n, sdk.StatusUnsupported, 0)
			case readings[i][s].status != sdk.StatusOK:
				builder.NoValue(n, readings[i][s].status, 0)
			default:
				var observed int64
				if !readings[i][s].observed.IsZero() {
					observed = readings[i][s].observed.UnixMicro()
				}
				builder.Value(n, readings[i][s].value, observed)
			}
		}
		frame, err := builder.Frame()
		if err != nil {
			return sdk.QueryResponse{}, err
		}
		response.Frames = append(response.Frames, frame)
	}
	return response, nil
}
