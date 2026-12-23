package logs

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// subjectOf is the subject of signals of a resource of the namespace "ns".
func subjectOf(resource, name, uid string) signals.QuerySubject {
	ref := &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
		Provider: "kubernetes", Authority: "a", Type: resource, ID: name,
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
	}}
	if uid != "" {
		ref.Incarnation = &uid
	}
	return signals.QuerySubject{PluginID: "kubernetes", Subject: resourcev2.Subject{
		Route: resourcev2.AccessRoute{Connection: "selected"}, Reference: ref,
	}}
}

func lenderOf(api *fakeAPI) lender {
	return func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return use(ctx, api.kube)
	}
}

func signalsSources(t *testing.T, api *fakeAPI, resource, name, uid string) ([]siglogs.LogSource, error) {
	t.Helper()
	options := signalsOptions(lenderOf(api), timeutil.RealClock{}, replayCountBound)
	result, err := options.Resources[resource].Resolve(t.Context(), siglogs.ResolveRequest{Origin: subjectOf(resource, name, uid)})
	if err != nil {
		return nil, err
	}
	return result.Sources, nil
}

// toldSink takes what a session says and keeps nothing of it.
type toldSink struct{ seq atomic.Uint64 }

func (s *toldSink) Next() signals.Stream {
	return signals.Stream{Seq: s.seq.Load() + 1, FirstSubject: 1, FirstSource: 1}
}

func (s *toldSink) Send(context.Context, signals.Frame) error {
	s.seq.Add(1)
	return nil
}

func (s *toldSink) Report(context.Context, signals.SessionEvent) error { return nil }

// A session that is over before Open has returned is one that opened: its end was told, and it lost no connection.
func TestASessionThatIsOverBeforeOpenReturnsHasOpened(t *testing.T) {
	cluster := newHTTPCluster(t)
	client, err := kubernetes.NewForConfig(&rest.Config{Host: cluster.server.URL})
	require.NoError(t, err)
	logs, err := NewSignals(func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *kubernetes.Clientset) error) error {
		ctx, retire := context.WithCancel(ctx)
		defer retire()
		return use(ctx, client)
	})
	require.NoError(t, err)
	// Open goes on only once the session has ended and given its client back.
	logs.opened = func(over <-chan struct{}) {
		select {
		case <-over:
		case <-time.After(30 * time.Second):
			t.Error("the session did not end")
		}
	}

	session, err := logs.Open(t.Context(), signals.OpenRequest{
		Connection: "selected", Origin: subjectOf(resourcePods, "gone", ""), Signals: []string{"logs"}, Selection: signals.DefaultSelection(),
	}, &toldSink{})

	require.NoError(t, err)
	require.NoError(t, session.Close(t.Context()))
}

func webObjects(t *testing.T) *fakeAPI {
	t.Helper()
	api := newFakeAPI(t, testDeployment("web", webLabels))
	api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	api.setPods(webPod("web-a-1"))
	return api
}

func TestSourcesCarryNamespaceAndWorkload(t *testing.T) {
	sources, err := signalsSources(t, webObjects(t), resourceDeployments, "web", "")
	require.NoError(t, err)
	require.Len(t, sources, 1)
	assert.Equal(t, map[string]string{
		"pod": "web-a-1", "container": "app", "node": "node-1", "namespace": "ns", "workload": "web",
	}, sources[0].Labels)

	sources, err = signalsSources(t, webObjects(t), resourcePods, "web-a-1", "")
	require.NoError(t, err)
	require.Len(t, sources, 1)
	assert.Equal(t, "ns", sources[0].Labels["namespace"])
	assert.NotContains(t, sources[0].Labels, "workload")
}

func TestBothContractsGiveTheSameSources(t *testing.T) {
	for _, resource := range []struct{ key, name string }{{resourceDeployments, "web"}, {resourcePods, "web-a-1"}} {
		api := webObjects(t)
		resolvers := sourceResolvers{lend: lenderOf(api), clock: timeutil.RealClock{}}
		old, err := resolvers.resolver(resource.key)(contextOf(t.Context()),
			logsv2.ResolveRequest{Origin: origin(resource.key, resource.name)})
		require.NoError(t, err)
		sources, err := signalsSources(t, api, resource.key, resource.name, "")
		require.NoError(t, err)
		for i := range sources {
			delete(sources[i].Labels, dimNamespace)
			delete(sources[i].Labels, dimWorkload)
		}
		assert.Equal(t, core(old.Sources), sources, resource.key)
	}
}

func TestAnotherIncarnationIsRefused(t *testing.T) {
	for _, c := range []struct{ resource, name, uid, other string }{
		{resourceDeployments, "web", string(uidOf("Deployment", "web")), "old"},
		{resourcePods, "web-a-1", "uid-web-a-1", "old"},
	} {
		sources, err := signalsSources(t, webObjects(t), c.resource, c.name, c.uid)
		require.NoError(t, err)
		assert.NotEmpty(t, sources, c.resource)
		_, err = signalsSources(t, webObjects(t), c.resource, c.name, c.other)
		assert.Equal(t, signals.FailNotFound, signals.ProviderErrorKindOf(err), c.resource)
	}
}

// The labels are on a copy: the catalog keeps the ones it has told, which logs v2 and every later event are read from.
func TestTheLabelsOfSignalsAreNotTheCatalogsOwn(t *testing.T) {
	told := siglogs.LogSource{ID: "ns/web-1/app", Labels: map[string]string{"pod": "web-1"}}
	got := labelled(told, originKey{resource: resourceDeployments, namespace: "ns", name: "web"})
	assert.Equal(t, map[string]string{"pod": "web-1", "namespace": "ns", "workload": "web"}, got.Labels)
	assert.Equal(t, map[string]string{"pod": "web-1"}, told.Labels)
}

func TestSourcesThatJoinCarryTheLabelsToo(t *testing.T) {
	api := webObjects(t)
	ctx, cancel := context.WithCancel(t.Context())
	options := signalsOptions(lenderOf(api), timeutil.RealClock{}, replayCountBound)
	result, err := options.Resources[resourceDeployments].Resolve(ctx,
		siglogs.ResolveRequest{Origin: subjectOf(resourceDeployments, "web", ""), Watch: true})
	require.NoError(t, err)
	defer func() {
		cancel()
		for range result.Events {
		}
	}()
	api.watcher("pods").Add(webPod("web-a-2"))
	event := <-result.Events
	assert.Equal(t, "ns", event.Source.Labels["namespace"])
	assert.Equal(t, "web", event.Source.Labels["workload"])
}

// Events that nobody reads any more are let go of, so that what sends them ends.
func TestEventsThatNobodyReadsAreLetGo(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	in := make(chan siglogs.SourceEvent)
	out := labelledEvents(ctx, in, originKey{resource: resourcePods, namespace: "ns", name: "web-1"})
	// Two sends on a channel that holds nothing: the second is taken only where the events are still read.
	in <- siglogs.SourceEvent{}
	in <- siglogs.SourceEvent{}
	close(in)
	for range out {
	}
}

// What is not a resource of this plugin's that has logs is not resolved.
func TestOnlyThisPluginsResourcesAreResolved(t *testing.T) {
	options := signalsOptions(lenderOf(webObjects(t)), timeutil.RealClock{}, replayCountBound)
	resolve := options.Resources[resourcePods].Resolve
	named := func() signals.QuerySubject { return subjectOf(resourcePods, "web-a-1", "") }
	cases := map[string]func(*signals.QuerySubject){
		"another plugin's":   func(s *signals.QuerySubject) { s.PluginID = "another" },
		"a part":             func(s *signals.QuerySubject) { s.Subject.Part = &resourcev2.Part{Kind: "container", Name: "app"} },
		"another type's":     func(s *signals.QuerySubject) { s.Subject.Reference.Address.Type = resourceDeployments },
		"a type without one": func(s *signals.QuerySubject) { s.Subject.Reference.Address.Type = "core::v1::Secret" },
		"no resource's":      func(s *signals.QuerySubject) { s.Subject.Reference = nil },
	}
	for name, change := range cases {
		origin := named()
		change(&origin)
		_, err := resolve(t.Context(), siglogs.ResolveRequest{Origin: origin})
		assert.Error(t, err, name)
	}
}

// What names no source of the session's resource is refused before anything is read, also with a since time.
func TestAnotherSourceThanTheResourcesIsNotRead(t *testing.T) {
	api := webObjects(t)
	options := signalsOptions(lenderOf(api), timeutil.RealClock{}, replayCountBound)
	kind := options.Kinds[kindContainer]
	since := t0
	request := siglogs.OpenRequest{
		Origin: subjectOf(resourcePods, "web-a-1", ""), SinceTime: &since,
		Source: siglogs.LogSource{ID: "ns/other/app", Labels: map[string]string{"pod": "other", "container": "app"}},
	}
	_, err := kind.Open(t.Context(), request)
	assert.Equal(t, signals.FailInvalid, signals.ProviderErrorKindOf(err), "open: %v", err)
	_, err = kind.ReplayCount(t.Context(), request)
	assert.Equal(t, signals.FailInvalid, signals.ProviderErrorKindOf(err), "count: %v", err)
}

// Logs v2: a count of a range is not counted, whatever it names.
func TestACountOfARangeThatNamesNoSourceIsUnknown(t *testing.T) {
	kind := &logKind{lend: lenderOf(webObjects(t)), clock: timeutil.RealClock{}, bound: replayCountBound}
	since := t0
	request := logsv2.OpenRequest{
		Origin: origin(resourcePods, "web-a-1"), SinceTime: &since,
		Source: logsv2.LogSource{ID: "ns/other/app", Labels: map[string]string{"pod": "other", "container": "app"}},
	}
	_, err := kind.replayCount(contextOf(t.Context()), request)
	assert.ErrorIs(t, err, logsv2.ErrReplayUnknown)
	request.SinceTime = nil
	_, err = kind.replayCount(contextOf(t.Context()), request)
	assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
}

// Events of logs v2 that nobody reads any more are let go of, so that what sends them ends.
func TestEventsOfLogsV2ThatNobodyReadsAreLetGo(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	in := make(chan siglogs.SourceEvent)
	out := eventsV2(ctx, in)
	in <- siglogs.SourceEvent{}
	in <- siglogs.SourceEvent{}
	close(in)
	for range out {
	}
}

// A Pod that was named with its UID is that object: one made again under its name is not read.
func TestAPodMadeAgainIsNotReadForTheOneNamed(t *testing.T) {
	c := newCatalog(resourcePods, "web-1", "uid-web-1")
	require.Len(t, c.podChanged("ADDED", testPod("web-1")), 1)
	again := testPod("web-1")
	again.UID = "another"
	assert.Equal(t, []string{"removed ns/web-1/app"}, said(c.podChanged("MODIFIED", again)))
}
