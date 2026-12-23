package signals

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/promql/recipe"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/signalstest"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
)

const connection = "c"

var at = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

type sample struct {
	value    float64
	observed time.Time
}

// metricsAPI is the reader of the metrics API over samples by the name of a Pod or a Node: what is not held is
// missing.
type metricsAPI struct {
	mu      sync.Mutex
	samples map[string]sample
	held    chan struct{}
}

func (m *metricsAPI) Query(pc *types.PluginContext, query sdkmetric.ResourceMetricsQuery) (*sdkmetric.ResourceMetricsResponse, error) {
	m.mu.Lock()
	held := m.held
	m.mu.Unlock()
	if held != nil {
		select {
		case <-held:
		case <-pc.Context.Done():
			return nil, pc.Context.Err()
		}
	}
	if err := sdkmetric.ValidateResourceMetricsQuery(query); err != nil {
		return nil, err
	}
	response := &sdkmetric.ResourceMetricsResponse{Complete: true}
	for _, target := range query.Targets {
		for _, id := range query.MetricIDs {
			result := sdkmetric.ResourceMetricResult{ResourceToken: target.Token, MetricID: id, Status: "missing"}
			if s, ok := m.samples[target.Reference.Address.ID]; ok {
				value, observed := s.value, s.observed
				result.Status, result.Value, result.ObservedAt, result.IdentityScope = "ok", &value, &observed, "name"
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

type registry struct{}

func (registry) WithConnection(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, types.Connection) error) error {
	return use(ctx, types.Connection{ID: route.Connection})
}

func newProvider(metrics *metricsAPI, client kubernetes.Interface) *provider {
	p := &provider{reader: metrics, now: func() time.Time { return at }, cluster: func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return use(ctx, client)
	}}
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

func controlled(kind, name string, uid k8stypes.UID) []metav1.OwnerReference {
	yes := true
	return []metav1.OwnerReference{{Kind: kind, Name: name, UID: uid, Controller: &yes}}
}

func pod(name, hash string, owner []metav1.OwnerReference) *corev1.Pod {
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: name, Namespace: "ns", UID: k8stypes.UID("uid-" + name), OwnerReferences: owner,
		Labels: map[string]string{"app": "web", "pod-template-hash": hash},
	}}
}

// web is a Deployment with two pods, and a third that has its labels and another owner.
func web() []runtime.Object {
	set := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "web-1", Namespace: "ns", UID: "set", OwnerReferences: controlled("Deployment", "web", "dep"),
	}}
	return []runtime.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns", UID: "dep"}},
		set,
		pod("web-1-a", "1", controlled("ReplicaSet", "web-1", "set")),
		pod("web-1-b", "1", controlled("ReplicaSet", "web-1", "set")),
		pod("stray", "1", controlled("ReplicaSet", "other-1", "other")),
	}
}

func fresh(value float64) sample { return sample{value, at.Add(-10 * time.Second)} }

type answer struct {
	status   sdk.Status
	value    float64
	observed time.Time
}

// ask reads cpu.usage of the subjects as of at.
func ask(t *testing.T, p *provider, subjects ...sdk.QuerySubject) []answer {
	t.Helper()
	response, err := p.Query(context.Background(), sdk.QueryRequest{
		Connection: connection, Subjects: subjects, Signals: []string{signalCPU}, Deadline: 5 * time.Second,
		Window: sdk.ReadWindow{Current: &sdk.CurrentRead{At: at.UnixMicro()}},
	})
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
	if frame.Rows != len(subjects) || values == nil || statuses == nil || times == nil {
		t.Fatalf("frame: %+v", frame)
	}
	out := make([]answer, len(subjects))
	for i := range out {
		out[i] = answer{status: sdk.StatusFromCode(int(statuses.Codes[i])), value: values.Numbers[i]}
		if !times.IsNull(i) {
			out[i].observed = time.UnixMicro(times.Times[i])
		}
	}
	return out
}

func TestTheProviderKeepsTheContract(t *testing.T) {
	metrics := &metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2), "n1": fresh(4)}}
	signalstest.Run(t, newProvider(metrics, fake.NewClientset(web()...)), signalstest.Fixtures{
		Connection: connection,
		Subjects: []sdk.QuerySubject{
			subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"),
			subject(resourceNodes, "", "n1", ""),
			subject(resourceDeployments, "ns", "web", "dep"),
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
	p := newProvider(&metricsAPI{}, fake.NewClientset())
	got := ask(t, p, subject(resourcePods, "ns", "a", ""), subject(resourceNodes, "", "n1", ""))
	for _, a := range got {
		if a.status != sdk.StatusMissing || a.value != 0 {
			t.Fatalf("got %+v, want missing", a)
		}
	}
}

func TestASampleOlderThanTwoMinutesIsMissing(t *testing.T) {
	p := newProvider(&metricsAPI{samples: map[string]sample{
		"old":  {1, at.Add(-2*time.Minute - time.Second)},
		"edge": {2, at.Add(-2 * time.Minute)},
	}}, fake.NewClientset())
	got := ask(t, p, subject(resourcePods, "ns", "old", ""), subject(resourcePods, "ns", "edge", ""))
	if got[0].status != sdk.StatusMissing || got[1].status != sdk.StatusOK || got[1].value != 2 {
		t.Fatalf("got %+v", got)
	}
}

func TestAWorkloadIsTheSumOfItsPods(t *testing.T) {
	older := at.Add(-time.Minute)
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": {1, older}, "web-1-b": fresh(2)}}, fake.NewClientset(web()...))
	got := ask(t, p, subject(resourceDeployments, "ns", "web", ""), subject(resourceReplicaSets, "ns", "web-1", "set"))
	for _, a := range got {
		if a.status != sdk.StatusOK || a.value != 3 || !a.observed.Equal(older) {
			t.Fatalf("got %+v, want 3 as of the oldest sample", a)
		}
	}
}

func TestAWorkloadWithOnePodUnreadIsMissing(t *testing.T) {
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "stray": fresh(9)}}, fake.NewClientset(web()...))
	got := ask(t, p, subject(resourceDeployments, "ns", "web", "dep"), subject(resourceDeployments, "ns", "absent", ""))
	for _, a := range got {
		if a.status != sdk.StatusMissing || a.value != 0 {
			t.Fatalf("got %+v, want missing", a)
		}
	}
}

func TestAPodThatHasEndedIsNotOfTheTotal(t *testing.T) {
	ended := pod("web-1-done", "1", controlled("ReplicaSet", "web-1", "set"))
	ended.Status.Phase = corev1.PodFailed
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2)}},
		fake.NewClientset(append(web(), ended)...))
	if got := ask(t, p, subject(resourceDeployments, "ns", "web", "dep")); got[0].status != sdk.StatusOK || got[0].value != 3 {
		t.Fatalf("got %+v", got)
	}
}

func TestAForeignPodWithMatchingLabelsIsNotCounted(t *testing.T) {
	samples := map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2), "stray": fresh(9)}
	for _, forbidden := range []bool{false, true} {
		client := fake.NewClientset(web()...)
		if forbidden {
			deny(client, "replicasets", "ns")
		}
		got := ask(t, newProvider(&metricsAPI{samples: samples}, client), subject(resourceDeployments, "ns", "web", "dep"))
		if got[0].status != sdk.StatusOK || got[0].value != 3 {
			t.Fatalf("replica sets forbidden %v: got %+v, want 3", forbidden, got)
		}
	}
}

func deny(client *fake.Clientset, resource, namespace string) {
	client.PrependReactor("list", resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		if action.GetNamespace() != namespace {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(corev1.Resource(resource), "", nil)
	})
}

func TestAForbiddenListIsDeniedForThoseSubjectsOnly(t *testing.T) {
	client := fake.NewClientset(web()...)
	deny(client, "pods", "locked")
	p := newProvider(&metricsAPI{samples: map[string]sample{"web-1-a": fresh(1), "web-1-b": fresh(2)}}, client)
	got := ask(t, p,
		subject(resourceStatefulSets, "locked", "db", "db-uid"),
		subject(resourceDeployments, "ns", "web", "dep"),
		subject(resourcePods, "ns", "web-1-a", ""),
	)
	if got[0].status != sdk.StatusDenied || got[1].status != sdk.StatusOK || got[2].status != sdk.StatusOK {
		t.Fatalf("got %+v", got)
	}
}

func TestEveryRecipeCompilesWithThePromqlCompiler(t *testing.T) {
	descriptors := recipes(connection)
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
	catalog, err := newProvider(&metricsAPI{}, fake.NewClientset()).Describe(context.Background(), sdk.DescribeRequest{Connection: connection})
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
	if !slices.Equal(ids, definitionIDs()) {
		t.Fatalf("recipe signals: %v", ids)
	}
}
