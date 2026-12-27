package signals

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/metadata"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/unit"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/promql/recipe"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/signalstest"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/signalstest/minimal"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
)

const connection = "c"

var at = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

type sample struct {
	value    float64
	observed time.Time
}

// metricsAPI is the reader of the metrics API over samples by the name of a Pod or a Node: what is not held is
// missing, and it takes what the reader takes.
type metricsAPI struct {
	mu      sync.Mutex
	samples map[string]sample
	// says is the status of a name that has no sample of its own.
	says    map[string]string
	queries []int
	held    chan struct{}
	// during runs while a query is answered.
	during func()
}

func (m *metricsAPI) Query(pc *types.PluginContext, query sdkmetric.ResourceMetricsQuery) (*sdkmetric.ResourceMetricsResponse, error) {
	m.mu.Lock()
	held, during := m.held, m.during
	m.queries = append(m.queries, len(query.Targets))
	m.mu.Unlock()
	if during != nil {
		during()
	}
	if held != nil {
		select {
		case <-held:
		case <-pc.Context.Done():
			return nil, pc.Context.Err()
		}
	}
	names := map[string]bool{}
	response := &sdkmetric.ResourceMetricsResponse{Complete: true}
	for _, target := range query.Targets {
		address := target.Reference.Address
		name := fmt.Sprint(address.Type, address.Scope, address.ID)
		if names[name] || len(query.Targets) > pluginmetric.MaxTargets {
			return nil, errors.New("the reader takes no name twice")
		}
		names[name] = true
		for _, id := range query.MetricIDs {
			result := sdkmetric.ResourceMetricResult{ResourceToken: target.Token, MetricID: id, Status: "missing"}
			if s, ok := m.samples[address.ID]; ok {
				value, observed := s.value, s.observed
				result.Status, result.Value, result.ObservedAt, result.IdentityScope = "ok", &value, &observed, "name"
			} else if status := m.says[address.ID]; status != "" {
				result.Status = status
			}
			response.Results = append(response.Results, result)
		}
	}
	return response, nil
}

func (m *metricsAPI) hold() (release func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	held := make(chan struct{})
	m.held = held
	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.held = nil
		close(held)
	}
}

type object struct {
	resource    string
	meta        metav1.ObjectMeta
	node, phase string
}

// cluster is the metadata of a cluster's objects: it takes the selectors and the pages that a listing asks for.
type fakeCluster struct {
	mu      sync.Mutex
	objects []object
	// denied holds "resource/namespace".
	denied map[string]bool
	page   int
	pages  int
	// listing runs before a listing of a namespace is answered.
	listing func(ctx context.Context, namespace, resource string) error
	retire  context.CancelFunc
}

func (c *fakeCluster) Resource(resource schema.GroupVersionResource) metadata.Getter {
	return fakeResource{cluster: c, resource: resource.Resource}
}

func (c *fakeCluster) lease(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, metadata.Interface) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.mu.Lock()
	c.retire = cancel
	c.mu.Unlock()
	return use(ctx, c)
}

type fakeResource struct {
	metadata.ResourceInterface
	cluster             *fakeCluster
	resource, namespace string
}

func (r fakeResource) Namespace(namespace string) metadata.ResourceInterface {
	r.namespace = namespace
	return r
}

func (r fakeResource) Get(_ context.Context, name string, _ metav1.GetOptions, _ ...string) (*metav1.PartialObjectMetadata, error) {
	r.cluster.mu.Lock()
	defer r.cluster.mu.Unlock()
	for _, o := range r.cluster.objects {
		if o.resource == r.resource && o.meta.Namespace == r.namespace && o.meta.Name == name {
			return &metav1.PartialObjectMetadata{ObjectMeta: o.meta}, nil
		}
	}
	return nil, apierrors.NewNotFound(schema.GroupResource{Resource: r.resource}, name)
}

func (r fakeResource) List(ctx context.Context, options metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
	r.cluster.mu.Lock()
	listing := r.cluster.listing
	r.cluster.mu.Unlock()
	if listing != nil {
		if err := listing(ctx, r.namespace, r.resource); err != nil {
			return nil, err
		}
	}
	selector, err := fields.ParseSelector(options.FieldSelector)
	if err != nil {
		return nil, err
	}
	r.cluster.mu.Lock()
	defer r.cluster.mu.Unlock()
	if r.cluster.denied[r.resource+"/"+r.namespace] {
		return nil, apierrors.NewForbidden(schema.GroupResource{Resource: r.resource}, "", nil)
	}
	out := &metav1.PartialObjectMetadataList{}
	for _, o := range r.cluster.objects {
		if o.resource == r.resource && o.meta.Namespace == r.namespace &&
			selector.Matches(fields.Set{"spec.nodeName": o.node, "status.phase": o.phase}) {
			out.Items = append(out.Items, metav1.PartialObjectMetadata{ObjectMeta: o.meta})
		}
	}
	if r.cluster.page > 0 {
		start, _ := strconv.Atoi(options.Continue)
		end := min(start+r.cluster.page, len(out.Items))
		if end < len(out.Items) {
			out.Continue = strconv.Itoa(end)
		}
		out.Items = out.Items[start:end]
		r.cluster.pages++
	}
	return out, nil
}

type registry struct{}

func (registry) WithConnection(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, types.Connection) error) error {
	return use(ctx, types.Connection{ID: route.Connection})
}

func newProvider(metrics *metricsAPI, cluster *fakeCluster) *provider {
	logs, err := pluginlogs.NewSignals(nil)
	if err != nil {
		panic(err)
	}
	p := &provider{reader: metrics, logs: logs, now: func() time.Time { return at }, cluster: cluster.lease}
	p.BindConnectionContextProvider(registry{})
	return p
}

func subject(resource, namespace, name, uid string) sdk.QuerySubject {
	ref := &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "a", Type: resource, ID: name}}
	if namespace != "" {
		ref.Address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	}
	if uid != "" {
		ref.Incarnation = &uid
	}
	return sdk.QuerySubject{PluginID: "kubernetes", Subject: resourcev2.Subject{Route: resourcev2.AccessRoute{Connection: connection}, Reference: ref}}
}

func named(resource, namespace, name, uid string, owner ...string) object {
	meta := metav1.ObjectMeta{Name: name, Namespace: namespace, UID: k8stypes.UID(uid)}
	if len(owner) == 3 {
		yes := true
		meta.OwnerReferences = []metav1.OwnerReference{{Kind: owner[0], Name: owner[1], UID: k8stypes.UID(owner[2]), Controller: &yes}}
	}
	return object{resource: resource, meta: meta}
}

func pod(namespace, name string, owner ...string) object {
	out := named("pods", namespace, name, "uid-"+name, owner...)
	out.meta.Labels = map[string]string{"app": "web", "pod-template-hash": "1"}
	out.node, out.phase = "n1", "Running"
	return out
}

var ofWeb = []string{"ReplicaSet", "web-1", "set"}

// web is a Deployment with two pods, and a third that has its labels and another owner.
func web(more ...object) *fakeCluster {
	return &fakeCluster{objects: append([]object{
		named("deployments", "ns", "web", "dep"),
		named("replicasets", "ns", "web-1", "set", "Deployment", "web", "dep"),
		pod("ns", "web-1-a", ofWeb...),
		pod("ns", "web-1-b", ofWeb...),
		pod("ns", "stray", "ReplicaSet", "other-1", "other"),
	}, more...), denied: map[string]bool{}}
}

func fresh(value float64) sample { return sample{value, at.Add(-10 * time.Second)} }

func both() map[string]sample { return map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2)} }

type answer struct {
	status   sdk.Status
	value    float64
	observed time.Time
}

func current(subjects ...sdk.QuerySubject) sdk.QueryRequest {
	return sdk.QueryRequest{
		Connection: connection, Subjects: subjects, Signals: []string{signalCPU}, Deadline: 5 * time.Second,
		Window: sdk.ReadWindow{Current: &sdk.CurrentRead{At: at.UnixMicro()}},
	}
}

// read reads cpu.usage of the request's subjects.
func read(t *testing.T, p *provider, request sdk.QueryRequest) []answer {
	t.Helper()
	response, err := p.Query(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Frames) != 1 {
		t.Fatalf("frames: %d", len(response.Frames))
	}
	frame := response.Frames[0]
	if err := frame.Validate(nil); err != nil {
		t.Fatal(err)
	}
	// A numeric frame has one column of each of these types, and a row for each subject in the order given.
	var values, statuses, times *sdk.Field
	for i := range frame.Fields {
		field := &frame.Fields[i]
		switch {
		case field.Numbers != nil:
			values = field
		case field.Codes != nil:
			statuses = field
		case field.Times != nil:
			times = field
		}
	}
	if frame.Rows != len(request.Subjects) || values == nil || statuses == nil || times == nil {
		t.Fatalf("frame: %+v", frame)
	}
	out := make([]answer, frame.Rows)
	for i := range out {
		out[i] = answer{status: sdk.StatusFromCode(int(statuses.Codes[i])), value: values.Numbers[i]}
		if !times.IsNull(i) {
			out[i].observed = time.UnixMicro(times.Times[i])
		}
	}
	return out
}

func ask(t *testing.T, p *provider, subjects ...sdk.QuerySubject) []answer {
	t.Helper()
	return read(t, p, current(subjects...))
}

// want holds the statuses of the answers, and the value of those that are ok.
func want(t *testing.T, got []answer, expected ...any) {
	t.Helper()
	for i, e := range expected {
		switch e := e.(type) {
		case sdk.Status:
			if got[i].status != e || got[i].value != 0 {
				t.Errorf("subject %d: got %+v, want %s", i, got[i], e)
			}
		case int:
			if got[i].status != sdk.StatusOK || got[i].value != float64(e) {
				t.Errorf("subject %d: got %+v, want %d", i, got[i], e)
			}
		}
	}
}

func deployment() sdk.QuerySubject { return subject(resourceDeployments, "ns", "web", "dep") }

func TestTheProviderKeepsTheContract(t *testing.T) {
	metrics := &metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2), "n1": fresh(4)}}
	lines := minimal.NewLineSource()
	p := newProvider(metrics, web())
	happened := newEventsAPI()
	cluster := &logCluster{followed: lines, read: true, events: happened}
	p.logs = logsOf(t, cluster)
	p.kube = cluster.borrow(t)
	// A session that does not follow ends with its source; one that follows a Pod waits for the next of its name.
	stream := openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"))
	stream.Follow = false
	signalstest.Run(t, p, signalstest.Fixtures{
		Stream:     &signalstest.Stream{Request: stream, Source: lines},
		Events:     &signalstest.Events{Request: openEventsOf(webPodSubject()), Source: happened},
		Connection: connection,
		Subjects: []sdk.QuerySubject{
			subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"),
			subject(resourceNodes, "", "n1", ""),
			deployment(),
			subject(resourcePods, "ns", "gone", ""),
		},
		At: at.UnixMicro(),
		// The recipes are series, which another plugin evaluates: the provider answers a range of them as unsupported.
		Window: sdk.Window{From: at.Add(-time.Minute).UnixMicro(), To: at.UnixMicro(), Step: 15_000_000},
		Numbers: []signalstest.Number{
			{Signal: signalCPU, Subject: 0, Value: 1, ObservedAt: fresh(0).observed.UnixMicro()},
			{Signal: signalCPU, Subject: 1, Value: 4, ObservedAt: fresh(0).observed.UnixMicro()},
			{Signal: signalMemory, Subject: 2, Value: 3, ObservedAt: fresh(0).observed.UnixMicro()},
			{Signal: signalCPU, Subject: 3, Gap: true},
		},
		Hold: metrics.hold,
	})
}

func TestNoSampleIsMissingNotZero(t *testing.T) {
	p := newProvider(&metricsAPI{}, web())
	want(t, ask(t, p, subject(resourcePods, "ns", "a", ""), subject(resourceNodes, "", "n1", "")), sdk.StatusMissing, sdk.StatusMissing)
}

func TestASampleOlderThanTheAgeIsMissing(t *testing.T) {
	p := newProvider(&metricsAPI{samples: map[string]sample{
		"old":    {1, at.Add(-2*time.Minute - time.Second)},
		"edge":   {2, at.Add(-2 * time.Minute)},
		"recent": {3, at.Add(-time.Minute)},
	}}, web())
	subjects := []sdk.QuerySubject{
		subject(resourcePods, "ns", "old", ""), subject(resourcePods, "ns", "edge", ""), subject(resourcePods, "ns", "recent", ""),
	}
	want(t, ask(t, p, subjects...), sdk.StatusMissing, 2, 3)

	// A shorter age is kept to, and a longer one is not.
	request := current(subjects...)
	request.Window.Current.MaxSampleAge = 30 * time.Second
	want(t, read(t, p, request), sdk.StatusMissing, sdk.StatusMissing, sdk.StatusMissing)
	request.Window.Current.MaxSampleAge = time.Hour
	want(t, read(t, p, request), sdk.StatusMissing, 2, 3)
}

func TestAWorkloadIsTheSumOfItsPods(t *testing.T) {
	older := at.Add(-time.Minute)
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": {1, older}, "web-1-b": fresh(2)}}, web())
	got := ask(t, p, subject(resourceDeployments, "ns", "web", ""), subject(resourceReplicaSets, "ns", "web-1", "set"))
	want(t, got, 3, 3)
	if !got[0].observed.Equal(older) {
		t.Errorf("observed %s, want the oldest sample's %s", got[0].observed, older)
	}
}

func TestAWorkloadWithOnePodUnreadOrNoneIsMissing(t *testing.T) {
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "stray": fresh(9)}},
		web(named("statefulsets", "ns", "empty", "e")))
	want(t, ask(t, p, deployment(), subject(resourceDeployments, "ns", "absent", ""), subject(resourceStatefulSets, "ns", "empty", "")),
		sdk.StatusMissing, sdk.StatusMissing, sdk.StatusMissing)
}

func TestAPodThatHasEndedOrNoNodeHasIsNotOfTheTotal(t *testing.T) {
	failed, succeeded, waiting := pod("ns", "failed", ofWeb...), pod("ns", "succeeded", ofWeb...), pod("ns", "waiting", ofWeb...)
	failed.phase, succeeded.phase = "Failed", "Succeeded"
	waiting.node, waiting.phase = "", "Pending"
	p := newProvider(&metricsAPI{samples: both()}, web(failed, succeeded, waiting))
	want(t, ask(t, p, deployment()), 3)
}

func TestAForeignPodWithMatchingLabelsIsNotCounted(t *testing.T) {
	samples := both()
	samples["stray"] = fresh(9)
	for _, forbidden := range []bool{false, true} {
		cluster := web()
		cluster.denied["replicasets/ns"] = forbidden
		p := newProvider(&metricsAPI{samples: samples}, cluster)
		want(t, ask(t, p, deployment(), subject(resourceDeployments, "ns", "web", "")), 3, 3)
		// A Deployment of the name that has been replaced has none of them.
		want(t, ask(t, p, subject(resourceDeployments, "ns", "web", "old")), sdk.StatusMissing)
	}
}

func TestAForbiddenListIsDeniedForThoseSubjectsOnly(t *testing.T) {
	cluster := web()
	cluster.denied["pods/locked"] = true
	p := newProvider(&metricsAPI{samples: both()}, cluster)
	want(t, ask(t, p, subject(resourceStatefulSets, "locked", "db", "db-uid"), deployment(), subject(resourcePods, "ns", "web-1-a", "")),
		sdk.StatusDenied, 3, 1)
}

func TestAPodWhoseSampleIsRefusedDecidesItsTotal(t *testing.T) {
	for says, status := range map[string]sdk.Status{
		"denied": sdk.StatusDenied, "unsupported": sdk.StatusUnsupported, "failed": sdk.StatusFailed, "ambiguous": sdk.StatusMissing,
	} {
		p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(1)}, says: map[string]string{"web-1-b": says}}, web())
		want(t, ask(t, p, deployment()), status)
	}
}

func TestASumThatOverflowsFailsItsOwnRowOnly(t *testing.T) {
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(math.MaxFloat64), "web-1-b": fresh(math.MaxFloat64)}}, web())
	want(t, ask(t, p, deployment(), subject(resourcePods, "ns", "web-1-a", "")), sdk.StatusFailed)
}

func TestAPodReplacedWhileItIsReadDoesNotCount(t *testing.T) {
	cluster := web()
	metrics := &metricsAPI{samples: both()}
	metrics.during = func() {
		cluster.mu.Lock()
		defer cluster.mu.Unlock()
		for i := range cluster.objects {
			if cluster.objects[i].meta.Name == "web-1-a" {
				cluster.objects[i].meta.UID = "another"
			}
		}
	}
	want(t, ask(t, newProvider(metrics, cluster), deployment()), sdk.StatusMissing)
}

func TestARetiredConnectionAnswersNothing(t *testing.T) {
	cluster := web()
	metrics := &metricsAPI{samples: both()}
	metrics.during = func() {
		cluster.mu.Lock()
		defer cluster.mu.Unlock()
		cluster.retire()
	}
	response, err := newProvider(metrics, cluster).Query(context.Background(), current(deployment()))
	if err == nil || len(response.Frames) != 0 {
		t.Fatalf("response %+v, err %v", response, err)
	}
}

func TestANamespaceThatIsSlowToListFailsItsOwnRowsOnly(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := web()
		var mu sync.Mutex
		waiting := 0
		cluster.listing = func(ctx context.Context, namespace, _ string) error {
			if !strings.Contains(namespace, "slow") {
				return nil
			}
			mu.Lock()
			waiting++
			mu.Unlock()
			<-ctx.Done()
			return ctx.Err()
		}
		p := newProvider(&metricsAPI{samples: both()}, cluster)
		subjects := []sdk.QuerySubject{subject(resourcePods, "ns", "web-1-a", ""), deployment()}
		// Namespaces are listed in the order of their names: one slow one is before the Deployment's.
		slow := []string{"a-slow", "slow-1", "slow-2", "slow-3", "slow-4", "slow-5"}
		for _, namespace := range slow {
			subjects = append(subjects, subject(resourceStatefulSets, namespace, "db", "db-uid"))
		}
		done := make(chan []answer)
		go func() { done <- ask(t, p, subjects...) }()
		synctest.Wait()
		mu.Lock()
		inFlight := waiting
		mu.Unlock()
		got := <-done
		if inFlight != listsInFlight {
			t.Errorf("%d namespaces listed at a time, want %d", inFlight, listsInFlight)
		}
		want(t, got, 1, 3, sdk.StatusFailed, sdk.StatusFailed, sdk.StatusFailed, sdk.StatusFailed, sdk.StatusFailed, sdk.StatusFailed)
	})
}

// Where more namespaces are slow than are listed at a time, each read starts at another, so that none is left out of
// every one.
func TestEachReadStartsAtTheNextNamespace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := web()
		var mu sync.Mutex
		var listed []string
		cluster.listing = func(ctx context.Context, namespace, _ string) error {
			mu.Lock()
			listed = append(listed, namespace)
			mu.Unlock()
			<-ctx.Done()
			return ctx.Err()
		}
		p := newProvider(&metricsAPI{}, cluster)
		var subjects []sdk.QuerySubject
		for i := range listsInFlight + 2 {
			subjects = append(subjects, subject(resourceStatefulSets, "n"+strconv.Itoa(i), "db", "db-uid"))
		}
		var reads [][]string
		for range 2 {
			listed = nil
			ask(t, p, subjects...)
			slices.Sort(listed)
			reads = append(reads, listed)
		}
		if !slices.Equal(reads[0], []string{"n0", "n1", "n2", "n3"}) || !slices.Equal(reads[1], []string{"n1", "n2", "n3", "n4"}) {
			t.Errorf("listed %v", reads)
		}
	})
}

func TestTheReplicaSetsAreListedOnce(t *testing.T) {
	cluster := web()
	var mu sync.Mutex
	listed := map[string]int{}
	cluster.listing = func(_ context.Context, _, resource string) error {
		mu.Lock()
		defer mu.Unlock()
		listed[resource]++
		return nil
	}
	want(t, ask(t, newProvider(&metricsAPI{samples: both()}, cluster), deployment()), 3)
	if listed["replicasets"] != 1 || listed["pods"] != 2 {
		t.Errorf("listed %v", listed)
	}
}

// The read ends at the request's deadline with what it has, though nothing else ends it.
func TestTheRequestsDeadlineEndsTheRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		metrics := &metricsAPI{samples: both()}
		release := metrics.hold()
		defer release()
		request := current(subject(resourcePods, "ns", "web-1-a", ""), deployment())
		request.Deadline = time.Second
		started := time.Now()
		want(t, read(t, newProvider(metrics, web()), request), sdk.StatusFailed, sdk.StatusFailed)
		if waited := time.Since(started); waited != time.Second {
			t.Errorf("waited %s", waited)
		}
	})
}

func TestAPartOfAPodIsUnsupported(t *testing.T) {
	part := subject(resourcePods, "ns", "web-1-a", "")
	part.Subject.Part = &resourcev2.Part{Kind: "container", Name: "app"}
	want(t, ask(t, newProvider(&metricsAPI{samples: both()}, web()), part), sdk.StatusUnsupported)
}

func TestAListingIsReadInPagesAndBounded(t *testing.T) {
	cluster := web()
	cluster.page = 1
	p := newProvider(&metricsAPI{samples: both()}, cluster)
	want(t, ask(t, p, deployment()), 3)
	if cluster.pages < 6 {
		t.Errorf("pages: %d", cluster.pages)
	}

	cluster = web(named("statefulsets", "big", "db", "db-uid"))
	for i := range maxListed + 1 {
		cluster.objects = append(cluster.objects, pod("big", "p"+strconv.Itoa(i), "StatefulSet", "db", "db-uid"))
	}
	p = newProvider(&metricsAPI{samples: both()}, cluster)
	want(t, ask(t, p, subject(resourceStatefulSets, "big", "db", "db-uid"), deployment()), sdk.StatusFailed, 3)
}

func TestANamespaceOfManyPodsIsReadOnce(t *testing.T) {
	cluster := web(named("statefulsets", "many", "db", "db-uid"))
	samples := map[string]sample{}
	for i := range 3 * pluginmetric.MaxTargetsOfAFiniteQuery {
		name := "p" + strconv.Itoa(i)
		cluster.objects = append(cluster.objects, pod("many", name, "StatefulSet", "db", "db-uid"))
		samples[name] = fresh(1)
	}
	metrics := &metricsAPI{samples: samples}
	want(t, ask(t, newProvider(metrics, cluster), subject(resourceStatefulSets, "many", "db", "db-uid")), len(samples))
	if len(metrics.queries) != 1 {
		t.Errorf("queries: %v", metrics.queries)
	}
}

// The reader takes a name once, so two incarnations of one name are read apart.
func TestTwoIncarnationsOfOneNameAreReadApart(t *testing.T) {
	p := newProvider(&metricsAPI{samples: both()}, web())
	want(t, ask(t, p, subject(resourcePods, "ns", "web-1-a", "old"), subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")), 1, 1)
}

func TestAnotherPluginsSubjectIsUnsupported(t *testing.T) {
	p := newProvider(&metricsAPI{samples: both()}, web())
	other := subject(resourcePods, "ns", "web-1-a", "")
	other.PluginID = "other"
	want(t, ask(t, p, other), sdk.StatusUnsupported)
}

func TestEveryRecipeCompilesWithThePromqlCompiler(t *testing.T) {
	descriptors := recipes(connection)[:len(definitionIDs())]
	if len(descriptors) != len(definitionIDs()) {
		t.Fatalf("recipes: %d, want %d", len(descriptors), len(definitionIDs()))
	}
	for _, d := range descriptors {
		if !d.RecipeUsable() {
			t.Fatalf("%s: the recipe is not usable", d.ID)
		}
		compiled, err := recipe.Compile(*d.Recipe, []sdk.QuerySubject{subject(resourcePods, "ns", "web-1-a", "")})
		if err != nil {
			t.Fatalf("%s: %v", d.ID, err)
		}
		if len(compiled.Refused) != 0 || !strings.Contains(compiled.Query, `pod=~"web-1-a"`) || strings.Contains(compiled.Query, "{{") {
			t.Fatalf("%s: %q, refused %v", d.ID, compiled.Query, compiled.Refused)
		}
	}
}

func definitionIDs() []string {
	return []string{
		signalCPU, signalMemory, "memory.rss", "memory.cache", "network.receive", "network.transmit", "disk.read", "disk.write",
		"cpu.throttling", "restarts", "cpu.requests", "cpu.limits", "memory.requests", "memory.limits",
		"network.receive_packets", "network.transmit_packets", "network.receive_drops", "network.transmit_drops",
		"network.receive_errors", "network.transmit_errors", "memory.total_usage", "filesystem.usage", "processes", "threads",
	}
}

func TestTheCatalogFitsItsCaps(t *testing.T) {
	catalog, err := newProvider(&metricsAPI{}, web()).Describe(context.Background(), sdk.DescribeRequest{Connection: connection})
	if err != nil {
		t.Fatal(err)
	}
	if err := catalog.ValidatePublished(); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, d := range catalog.Descriptors {
		if d.Recipe != nil {
			ids = append(ids, d.ID)
		}
	}
	if want := append(definitionIDs(), workloadIDs()...); !slices.Equal(ids, want) {
		t.Fatalf("recipe signals: %v", ids)
	}
}

func workloadIDs() []string {
	return []string{
		"cpu.deployment_usage", "memory.deployment_working_set", "cpu.statefulset_usage", "memory.statefulset_working_set",
		"cpu.daemonset_usage", "memory.daemonset_working_set",
		"pods.deployment_count", "pods.statefulset_count", "pods.daemonset_count",
	}
}

// kube-state-metrics stops naming a Pod the moment it is gone, while the rate of the Pod that replaces it still has to
// fill: read at that moment alone, a rollout at constant load draws a hole. Its last word is held as long as the rate
// looks back, so the old Pod leaves as the new one arrives.
func TestAPodThatIsGoneLeavesTheSumAsSlowlyAsItsSuccessorArrives(t *testing.T) {
	for _, d := range recipes(connection) {
		if !strings.Contains(d.ID, "_usage") && !strings.Contains(d.ID, "_working_set") || strings.HasPrefix(d.ID, "memory.total") {
			continue
		}
		query := d.Recipe.Expression
		for _, metric := range []string{"kube_pod_owner{", "kube_replicaset_owner{"} {
			held := regexp.MustCompile(`last_over_time\(` + regexp.QuoteMeta(metric) + `[^}]*(\}\}[^}]*)*\}\[5m\]\)`)
			if asked, kept := strings.Count(query, metric), len(held.FindAllString(query, -1)); asked != kept {
				t.Fatalf("%s: %d of %d reads of %s hold its last word: %q", d.ID, kept, asked, metric, query)
			}
		}
	}
}

// Two clusters in one source that tells them apart by another label than "cluster" would add up: the number of Pods
// that are in a sum says so, counted as they are at each moment.
func TestTheRecipesCountThePodsOfAWorkload(t *testing.T) {
	byID := map[string]sdk.Descriptor{}
	for _, d := range recipes(connection) {
		byID[d.ID] = d
	}
	for id, resource := range map[string]string{
		"pods.deployment_count": resourceDeployments, "pods.statefulset_count": resourceStatefulSets, "pods.daemonset_count": resourceDaemonSets,
	} {
		d, held := byID[id]
		if !held || !d.RecipeUsable() || d.Unit != unit.Count {
			t.Fatalf("%s: not a usable count: %+v", id, d)
		}
		compiled, err := recipe.Compile(*d.Recipe, []sdk.QuerySubject{subject(resource, "shop", "web", "")})
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if query := compiled.Query; !strings.HasPrefix(query, "count by (cluster,namespace,owner_name) (") ||
			strings.Contains(query, "last_over_time") || strings.Contains(query, "container_") {
			t.Fatalf("%s: %q", id, query)
		}
	}
}

// The name of the cluster in the source is the person's to say, on the source's page: every recipe asks for it.
func TestEveryRecipeAsksForTheNameOfItsCluster(t *testing.T) {
	for _, d := range recipes(connection) {
		if !slices.Contains(d.Recipe.Params, sdk.RecipeParam{Name: "cluster"}) || !strings.Contains(d.Recipe.Expression, `cluster=~"{{cluster}}"`) {
			t.Fatalf("%s: %+v", d.ID, d.Recipe)
		}
	}
}

// The hour of a workload is summed by the source over the Pods it owned at each moment, those that are gone
// among them, so no Pod is named in what is asked.
func TestTheRecipesOfAWorkloadSumByWhoOwnedEachPod(t *testing.T) {
	byID := map[string]sdk.Descriptor{}
	for _, d := range recipes(connection) {
		byID[d.ID] = d
	}
	for _, c := range []struct{ id, resource, ownership string }{
		{"cpu.deployment_usage", resourceDeployments, `kube_replicaset_owner{cluster=~"",namespace=~"shop",owner_kind="Deployment",owner_name=~"web"}`},
		{"memory.statefulset_working_set", resourceStatefulSets, `kube_pod_owner{cluster=~"",namespace=~"shop",owner_kind="StatefulSet",owner_name=~"web"}`},
		{"cpu.daemonset_usage", resourceDaemonSets, `kube_pod_owner{cluster=~"",namespace=~"shop",owner_kind="DaemonSet",owner_name=~"web"}`},
	} {
		d, held := byID[c.id]
		if !held || !d.RecipeUsable() || d.Kind != sdk.KindSeries {
			t.Fatalf("%s: not a usable recipe: %+v", c.id, d)
		}
		of := subject(c.resource, "shop", "web", "")
		if !d.Applies.Covers(of.Subject) || d.Applies.Covers(subject(resourcePods, "shop", "web", "").Subject) {
			t.Fatalf("%s: applies to %+v", c.id, d.Applies)
		}
		compiled, err := recipe.Compile(*d.Recipe, []sdk.QuerySubject{of})
		if err != nil {
			t.Fatalf("%s: %v", c.id, err)
		}
		query := compiled.Query
		if len(compiled.Refused) != 0 || !strings.HasPrefix(query, "sum by (cluster,namespace,owner_name) (") ||
			!strings.Contains(query, c.ownership) || strings.Contains(query, `pod=~`) {
			t.Fatalf("%s: %q, refused %v", c.id, query, compiled.Refused)
		}
		// The Pods keep the label of their ReplicaSet until it is joined to the Deployment that owns it: without it the
		// join matches nothing and the hour is empty.
		if c.resource == resourceDeployments && !strings.Contains(query, `max by (cluster,namespace,pod,replicaset) (label_replace(last_over_time(kube_pod_owner{`) {
			t.Fatalf("%s: the ReplicaSet of a Pod is dropped before the join: %q", c.id, query)
		}
	}
}
