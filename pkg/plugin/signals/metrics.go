package signals

import (
	"context"
	"errors"
	"maps"
	"math"
	"slices"
	"strconv"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/metadata"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/unit"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/utils"
)

// maxSampleAge is the age beyond which a sample of the metrics API says nothing of now.
const maxSampleAge = 2 * time.Minute

var errRetired = errors.New("the connection was retired while it was read")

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

type readings = [len(nativeSignals)]reading

func every(status sdk.Status) readings {
	var out readings
	for i := range out {
		out[i] = reading{status: status}
	}
	return out
}

// podKey names what is read: a Pod, or a Node, which has no namespace.
type podKey struct{ resource, namespace, name, incarnation string }

type target struct {
	key    podKey
	native sdkmetric.ResourceMetricTarget
}

// plain is a subject that is read itself.
type plain struct {
	subject int
	target  target
}

// asked is what a request asks: what is read itself, and the workloads of each namespace.
type asked struct {
	plain     []plain
	workloads map[string][]workload
}

// classify sorts the subjects of the request, and gives those that nothing is read of their status.
func classify(request sdk.QueryRequest, out []readings) asked {
	what := asked{workloads: map[string][]workload{}}
	for i, subject := range request.Subjects {
		ref := subject.Subject.Reference
		if ref == nil || subject.Subject.Part != nil || subject.PluginID != pluginID {
			out[i] = every(sdk.StatusUnsupported)
			continue
		}
		resource := ref.Address.Type
		if _, total := workloadResources[resource]; !total && resource != resourcePods && resource != resourceNodes {
			out[i] = every(sdk.StatusUnsupported)
			continue
		}
		namespace, name, ok := identity(request.Connection, subject, resource)
		if !ok {
			out[i] = every(sdk.StatusInvalidContext)
			continue
		}
		var incarnation string
		if ref.Incarnation != nil {
			incarnation = *ref.Incarnation
		}
		if resource == resourcePods || resource == resourceNodes {
			what.plain = append(what.plain, plain{i, target{
				key:    podKey{resource, namespace, name, incarnation},
				native: sdkmetric.ResourceMetricTarget{Reference: *ref, Route: subject.Subject.Route},
			}})
			continue
		}
		what.workloads[namespace] = append(what.workloads[namespace], workload{
			subject: i, resource: resource, name: name, incarnation: incarnation, authority: ref.Address.Authority,
		})
	}
	return what
}

// poll is one reading of a request, of one generation of its connection.
type poll struct {
	reader reader
	client metadata.Interface
	pc     *types.PluginContext
	route  resourcev2.AccessRoute
	now    func() time.Time
	age    time.Duration
	// out has the readings of each subject, which only the goroutine that reads it writes.
	out []readings
	// first is where the namespaces are started at, as the metrics API's reader starts its own at another each time.
	first uint64
}

// turn counts the reads of a connection.
func (p *provider) turn(connection string) uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.turns == nil {
		p.turns = map[string]uint64{}
	}
	turn := p.turns[connection]
	p.turns[connection] = turn + 1
	return turn
}

// read returns the readings of every subject of the request. What is not read in time is failed.
func (p *provider) read(ctx context.Context, request sdk.QueryRequest) ([]readings, error) {
	out := make([]readings, len(request.Subjects))
	for i := range out {
		out[i] = every(sdk.StatusFailed)
	}
	what := classify(request, out)
	if len(what.plain) == 0 && len(what.workloads) == 0 {
		return out, nil
	}
	age := request.Window.Current.MaxSampleAge
	if age <= 0 || age > maxSampleAge {
		age = maxSampleAge
	}
	route := request.Subjects[0].Subject.Route
	// The pods of the workloads and their samples are read under one lease of the connection, so that they are of one
	// generation of it: what a retired one answered is discarded.
	err := p.cluster(ctx, route, func(ctx context.Context, client metadata.Interface) error {
		return p.connections.WithConnection(ctx, route, func(ctx context.Context, connection types.Connection) error {
			run := &poll{
				reader: p.reader, client: client, pc: &types.PluginContext{Context: ctx, Connection: &connection},
				route: route, now: p.now, age: age, out: out, first: p.turn(request.Connection),
			}
			run.all(ctx, what)
			if errors.Is(ctx.Err(), context.Canceled) {
				return errRetired
			}
			return nil
		})
	})
	if errors.Is(err, errRetired) || err != nil && ctx.Err() == nil {
		return nil, sdk.Unavailable(err)
	}
	return out, nil
}

// all reads what is asked: what is read itself at once, and the workloads namespace by namespace, so that one that is
// slow to list keeps nothing else from being read.
func (r *poll) all(ctx context.Context, what asked) {
	var reads sync.WaitGroup
	defer reads.Wait()
	if len(what.plain) > 0 {
		reads.Go(func() { r.themselves(what.plain) })
	}
	turns := make(chan struct{}, listsInFlight)
	namespaces := slices.Sorted(maps.Keys(what.workloads))
	for i := range namespaces {
		namespace := namespaces[(r.first%uint64(len(namespaces))+uint64(i))%uint64(len(namespaces))]
		select {
		case turns <- struct{}{}:
		case <-ctx.Done():
			return
		}
		reads.Go(func() {
			defer func() { <-turns }()
			r.namespace(ctx, namespace, what.workloads[namespace])
		})
	}
}

func (r *poll) themselves(subjects []plain) {
	targets := make([]target, 0, len(subjects))
	seen := make(map[podKey]bool, len(subjects))
	for _, subject := range subjects {
		if !seen[subject.target.key] {
			seen[subject.target.key] = true
			targets = append(targets, subject.target)
		}
	}
	read := r.sample(targets)
	now := r.now()
	for _, subject := range subjects {
		r.out[subject.subject] = combine([]podKey{subject.target.key}, false, read, now, r.age)
	}
}

// namespace totals the workloads of one namespace. A pod that is replaced between the listing and the reading of the
// samples, which are told apart by name, would count for a workload that it is not of: a total goes out only when the
// same pods are still the workload's.
func (r *poll) namespace(ctx context.Context, namespace string, workloads []workload) {
	before := newLists(r.client, namespace)
	members := make([][]podKey, len(workloads))
	owners := make([]pluginlogs.Workload, len(workloads))
	var targets []target
	seen := map[podKey]bool{}
	for i, w := range workloads {
		var pods []podKey
		owner, err := before.owner(ctx, w)
		if err == nil {
			owners[i] = owner
			pods, err = before.members(ctx, owner)
		}
		if err != nil {
			r.out[w.subject] = every(statusOf(err))
			continue
		}
		members[i] = pods
		for _, key := range pods {
			if !seen[key] {
				seen[key] = true
				targets = append(targets, r.podTarget(key, w.authority))
			}
		}
		// Kept until the samples say what becomes of it: a workload of no pod has nothing.
		r.out[w.subject] = every(sdk.StatusMissing)
	}
	if len(targets) == 0 {
		return
	}
	read := r.sample(targets)
	now := r.now()
	var after *lists
	for i, w := range workloads {
		if len(members[i]) == 0 {
			continue
		}
		total := combine(members[i], true, read, now, r.age)
		if slices.ContainsFunc(total[:], func(one reading) bool { return one.status == sdk.StatusOK }) {
			if after == nil {
				after = newLists(r.client, namespace)
			}
			switch still, err := after.members(ctx, owners[i]); {
			case err != nil:
				total = every(statusOf(err))
			case !slices.Equal(still, members[i]):
				total = every(sdk.StatusMissing)
			}
		}
		r.out[w.subject] = total
	}
}

func (r *poll) podTarget(key podKey, authority string) target {
	return target{key: key, native: sdkmetric.ResourceMetricTarget{
		Reference: resourcev2.ResourceReference{
			Address: resourcev2.ResourceAddress{
				Provider: resourceProvider, Authority: authority, Type: resourcePods,
				Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: key.namespace}}, ID: key.name,
			},
			Incarnation: &key.incarnation,
		},
		Route: r.route,
	}}
}

// combine makes the readings of a subject of its pods. A total is a value only when every one of its pods has one, and
// it is as old as the oldest. A sample is as old as it is by the plugin's clock, as the metrics API's reader has it:
// a clock that is ahead of the cluster's by more than the age reads every sample as missing.
func combine(keys []podKey, total bool, read map[podKey]readings, now time.Time, age time.Duration) readings {
	var out readings
	for signal := range out {
		sum := reading{status: sdk.StatusOK, scope: sdk.ScopeIncarnation}
		for _, key := range keys {
			one, ok := read[key]
			if !ok {
				sum = reading{status: sdk.StatusFailed}
				break
			}
			r := one[signal]
			if r.status == sdk.StatusOK && !r.observed.IsZero() && now.Sub(r.observed) > age {
				r = reading{status: sdk.StatusMissing}
			}
			if r.status != sdk.StatusOK {
				switch r.status {
				case sdk.StatusDenied, sdk.StatusFailed, sdk.StatusUnsupported:
				default:
					if total {
						r.status = sdk.StatusMissing
					}
				}
				sum = reading{status: r.status}
				break
			}
			sum.value += r.value
			if sum.observed.IsZero() || !r.observed.IsZero() && r.observed.Before(sum.observed) {
				sum.observed = r.observed
			}
			if r.scope != sdk.ScopeIncarnation {
				sum.scope = sdk.ScopeName
			}
		}
		if math.IsInf(sum.value, 0) {
			sum = reading{status: sdk.StatusFailed}
		}
		out[signal] = sum
	}
	return out
}

// sample reads the metrics API for the targets. What it cannot read stays without a reading, which is failed.
func (r *poll) sample(targets []target) map[podKey]readings {
	out := make(map[podKey]readings, len(targets))
	for _, batch := range batches(targets) {
		r.sampleBatch(batch, out)
	}
	return out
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

func (r *poll) sampleBatch(batch []target, out map[podKey]readings) {
	node := batch[0].key.resource == resourceNodes
	query := sdkmetric.ResourceMetricsQuery{
		Source: pluginmetric.Source(r.pc.Connection.ID), Shape: "current",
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
	response, err := r.reader.Query(r.pc, query)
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
		one, ok := out[batch[i].key]
		if !ok {
			one = every(sdk.StatusFailed)
		}
		one[s] = readingOf(result)
		out[batch[i].key] = one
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
func frames(request sdk.QueryRequest, read []readings) (sdk.QueryResponse, error) {
	response := sdk.QueryResponse{Frames: make([]sdk.Frame, 0, len(request.Signals))}
	for _, id := range request.Signals {
		s := slices.IndexFunc(nativeSignals[:], func(signal nativeSignal) bool { return signal.id == id })
		spec := sdk.NumericSpec{Source: nativeSourceOf(request.Connection), Signal: id, Rows: len(request.Subjects)}
		if s >= 0 {
			spec.Display, spec.Unit = nativeSignals[s].display, nativeSignals[s].unit
			spec.IdentityScope = sdk.ScopeIncarnation
			for _, r := range read {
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
			case read[i][s].status != sdk.StatusOK:
				builder.NoValue(n, read[i][s].status, 0)
			default:
				var observed int64
				if !read[i][s].observed.IsZero() {
					observed = read[i][s].observed.UnixMicro()
				}
				builder.Value(n, read[i][s].value, observed)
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
