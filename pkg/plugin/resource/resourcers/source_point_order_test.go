package resourcers

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

// The order of a point read is the API server's own: a GET, then a WATCH from the revision it answered. Without a revision to start from (the
// object is absent, its revision is empty, or it has expired), the state and the stream come from one WATCH with the server's initial events,
// or, from a server without them, from a watch from now and GETs until one comes back with no event in between. These tests drive the API
// server by hand: each WATCH is a watcher the test feeds, and each GET waits for the test's answer, so every interleaving below is the one the
// test names, with no timing.

// pointServer answers the point read's WATCHes and GETs of Pods as the test says.
type pointServer struct {
	// watches gets each WATCH, in order; a denial in deny answers the WATCH instead.
	watches chan servedWatch
	gets    chan pointGet
	mu      sync.Mutex
	deny    []error
	// withoutInitialEvents makes the server refuse a WATCH that asks for initial events, as a server that does not serve them does.
	withoutInitialEvents bool
	asked                atomic.Int32
	read                 atomic.Int32
}

// servedWatch is a WATCH the server answered: the revision it was asked to start from, and whether it asked for the initial events.
type servedWatch struct {
	*watch.FakeWatcher
	revision      string
	initialEvents bool
}

type pointGet struct {
	name   string
	answer chan pointAnswer
}

type pointAnswer struct {
	object runtime.Object
	err    error
}

func servePoint(t *testing.T, cs *clients.ClientSet) *pointServer {
	t.Helper()
	server := &pointServer{watches: make(chan servedWatch, 16), gets: make(chan pointGet, 16)}
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	native.PrependWatchReactor(testGVR.Resource, func(action k8stesting.Action) (bool, watch.Interface, error) {
		server.asked.Add(1)
		options := action.(k8stesting.WatchActionImpl).ListOptions
		initialEvents := options.SendInitialEvents != nil && *options.SendInitialEvents
		server.mu.Lock()
		if len(server.deny) != 0 {
			err := server.deny[0]
			server.deny = server.deny[1:]
			server.mu.Unlock()
			return true, nil, err
		}
		refuse := server.withoutInitialEvents && initialEvents
		server.mu.Unlock()
		if refuse {
			return true, nil, apierrors.NewBadRequest("sendInitialEvents is not supported")
		}
		// Buffered: what the test sends before the plugin reads is there when it does.
		watcher := watch.NewFakeWithChanSize(16, false)
		server.watches <- servedWatch{FakeWatcher: watcher, revision: options.ResourceVersion, initialEvents: initialEvents}
		return true, watcher, nil
	})
	native.PrependReactor("get", testGVR.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		server.read.Add(1)
		get := pointGet{name: action.(k8stesting.GetAction).GetName(), answer: make(chan pointAnswer, 1)}
		server.gets <- get
		answer := <-get.answer
		return true, answer.object, answer.err
	})
	return server
}

// refuseWatches makes the next WATCHes answer err, in order.
func (s *pointServer) refuseWatches(errs ...error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deny = append(s.deny, errs...)
}

func (s *pointServer) refuseInitialEvents() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.withoutInitialEvents = true
}

func (s *pointServer) nextWatch(t *testing.T) servedWatch {
	t.Helper()
	select {
	case watcher := <-s.watches:
		return watcher
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the WATCH")
		return servedWatch{}
	}
}

// nextStream is the next WATCH, which must ask for the initial events; it sends them: object (none when nil), then their end at revision.
func (s *pointServer) nextStream(t *testing.T, object *unstructured.Unstructured, revision string) servedWatch {
	t.Helper()
	stream := s.nextWatch(t)
	require.True(t, stream.initialEvents, "the state comes from the server's initial events")
	require.Empty(t, stream.revision)
	if object != nil {
		stream.Add(object)
	}
	end := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod"}}
	end.SetResourceVersion(revision)
	end.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
	stream.Action(watch.Bookmark, end)
	return stream
}

// nextGet is the next GET, waiting for its answer.
func (s *pointServer) nextGet(t *testing.T) pointGet {
	t.Helper()
	select {
	case get := <-s.gets:
		return get
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the GET")
		return pointGet{}
	}
}

// answerGet answers the next GET.
func (s *pointServer) answerGet(t *testing.T, object runtime.Object, err error) {
	t.Helper()
	s.nextGet(t).answer <- pointAnswer{object: object, err: err}
}

func cartAPI(uid, revision string) *unstructured.Unstructured {
	return withRevision(newTestPod("cart-api", "checkout"), uid, revision)
}

func notFound() error { return apierrors.NewNotFound(testGVR.GroupResource(), "cart-api") }

// gone is what a watch says when the revision it started from is no longer kept.
func gone() *metav1.Status {
	return &metav1.Status{Status: metav1.StatusFailure, Code: http.StatusGone, Reason: metav1.StatusReasonExpired, Message: "too old resource version"}
}

// startPoint runs the point follow of checkout/cart-api; its snapshot arrives on the returned source's emitter and its end on the channel.
func startPoint(t *testing.T, cs *clients.ClientSet) (*sourceTestEmitter, <-chan error, context.CancelFunc) {
	t.Helper()
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 64)}
	ctx, cancel := context.WithCancel(context.Background())
	ended, done := make(chan error, 1), make(chan struct{})
	go func() {
		defer close(done)
		ended <- newBaseResourcer().Source(ctx, cs, pointRequest("checkout", "cart-api"), emitter)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("source did not stop")
		}
	})
	return emitter, ended, cancel
}

// snapshotOf reads a source's events up to the end of its snapshot.
func snapshotOf(t *testing.T, emitter *sourceTestEmitter) []resource.SourceObservation {
	t.Helper()
	var snapshot []resource.SourceObservation
	for {
		event := nextSourceTestEvent(t, emitter)
		require.Nil(t, event.reset)
		require.Empty(t, event.changes, "no change before the snapshot is complete")
		snapshot = append(snapshot, event.observations...)
		if event.boundary {
			return snapshot
		}
	}
}

// nextChange is the source's next event, which holds one change.
func nextChange(t *testing.T, emitter *sourceTestEmitter) resource.SourceChange {
	t.Helper()
	event := nextSourceTestEvent(t, emitter)
	require.Len(t, event.changes, 1)
	return event.changes[0]
}

func requireEnded(t *testing.T, ended <-chan error, code string) {
	t.Helper()
	select {
	case err := <-ended:
		require.Equal(t, code, resource.ErrorCode(err), "%v", err)
	case <-time.After(10 * time.Second):
		t.Fatalf("the follow did not end with %s", code)
	}
}

// A found object is watched from the revision its GET answered: the server sends what happened after it, whatever happened between the two.
func TestPointFollowWatchesFromTheRevisionItsGetAnswered(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	watcher := server.nextWatch(t)
	require.Equal(t, "7", watcher.revision)
	require.False(t, watcher.initialEvents)
	snapshot := snapshotOf(t, emitter)
	require.Len(t, snapshot, 1)
	require.Equal(t, "7", *snapshot[0].Record.SourceRevision)

	watcher.Modify(cartAPI("uid-1", "8"))
	require.Equal(t, "8", *nextChange(t, emitter).Observation.Record.SourceRevision)
}

// An object that has not changed for long has a revision the server no longer keeps: the WATCH from it answers 410, and the state and the stream
// come from the server's initial events.
func TestPointFollowWhoseRevisionExpiredReadsTheInitialEvents(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	server.refuseWatches(apierrors.NewResourceExpired("too old resource version: 7"))
	stream := server.nextStream(t, cartAPI("uid-1", "12"), "40")
	snapshot := snapshotOf(t, emitter)
	require.Len(t, snapshot, 1)
	require.Equal(t, "12", *snapshot[0].Record.SourceRevision, "the state is the initial events', not the GET's")

	stream.Modify(cartAPI("uid-1", "41"))
	require.Equal(t, "41", *nextChange(t, emitter).Observation.Record.SourceRevision)
	require.Equal(t, int32(1), server.read.Load(), "one GET")
}

// An object without a revision cannot be watched from it: its state is read again from the initial events, which say that it was deleted.
func TestPointFollowOfAnObjectWithoutARevisionSeesItsDeletion(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	server.answerGet(t, cartAPI("uid-1", ""), nil)
	stream := server.nextStream(t, nil, "40")
	require.Empty(t, snapshotOf(t, emitter), "deleted between the GET and the WATCH")
	stream.Add(cartAPI("uid-2", "41"))
	change := nextChange(t, emitter)
	require.Equal(t, resource.SourceChangeUpsert, change.Kind)
	require.Equal(t, "uid-2", *change.Observation.Record.Reference.Incarnation)
}

// An absent object is read from the initial events, then followed by the same watch.
func TestPointFollowOfAnAbsentObjectFollowsItsCreation(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	server.answerGet(t, nil, notFound())
	stream := server.nextStream(t, nil, "40")
	require.Empty(t, snapshotOf(t, emitter), "a complete, empty snapshot")
	stream.Add(cartAPI("uid-1", "41"))
	change := nextChange(t, emitter)
	require.Equal(t, resource.SourceChangeUpsert, change.Kind)
	require.Equal(t, "uid-1", *change.Observation.Record.Reference.Incarnation)
}

// A server that does not serve initial events settles: a watch from now, then GETs until one comes back with no event in between.
func TestPointFollowSettlesOnAServerWithoutInitialEvents(t *testing.T) {
	t.Run("a quiet object, one round", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		server.refuseInitialEvents()
		emitter, _, _ := startPoint(t, cs)

		server.answerGet(t, nil, notFound())
		fromNow := server.nextWatch(t)
		require.False(t, fromNow.initialEvents)
		require.Empty(t, fromNow.revision)
		server.answerGet(t, cartAPI("uid-1", "5"), nil)
		snapshot := snapshotOf(t, emitter)
		require.Len(t, snapshot, 1)
		require.Equal(t, "5", *snapshot[0].Record.SourceRevision)
		require.Equal(t, int32(2), server.read.Load(), "the first GET and one round")

		fromNow.Modify(cartAPI("uid-1", "6"))
		require.Equal(t, "6", *nextChange(t, emitter).Observation.Record.SourceRevision)
	})
	t.Run("an event in between, two rounds", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		server.refuseInitialEvents()
		emitter, _, _ := startPoint(t, cs)

		server.answerGet(t, nil, notFound())
		fromNow := server.nextWatch(t)
		get := server.nextGet(t)
		fromNow.Add(cartAPI("uid-1", "5"))
		get.answer <- pointAnswer{object: cartAPI("uid-1", "5")}
		server.answerGet(t, cartAPI("uid-1", "6"), nil)
		snapshot := snapshotOf(t, emitter)
		require.Len(t, snapshot, 1)
		require.Equal(t, "6", *snapshot[0].Record.SourceRevision, "the state is the GET that came back with no event in between")
		require.Equal(t, int32(3), server.read.Load())
	})
	t.Run("never quiet", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		server.refuseInitialEvents()
		_, ended, _ := startPoint(t, cs)

		server.answerGet(t, nil, notFound())
		fromNow := server.nextWatch(t)
		// Each round's GET is asked for once the round before it has looked for events; one arrives before each answer.
		for round := range 5 {
			get := server.nextGet(t)
			fromNow.Modify(cartAPI("uid-1", string(rune('1'+round))))
			get.answer <- pointAnswer{object: cartAPI("uid-1", string(rune('1'+round)))}
		}
		requireEnded(t, ended, "UNAVAILABLE")
		require.Equal(t, int32(6), server.read.Load(), "the first GET and five rounds, and no more")
	})
}

// A watch that loses its place (410 Gone in the stream) reads the state again from the initial events, and goes on from it: here a replacement.
func TestPointFollowReadsAgainWhenItsWatchLosesItsPlace(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	first := server.nextWatch(t)
	require.Len(t, snapshotOf(t, emitter), 1)

	first.Error(gone())
	server.nextStream(t, cartAPI("uid-2", "9"), "40")
	change := nextChange(t, emitter)
	require.Equal(t, resource.SourceChangeUpsert, change.Kind)
	require.Equal(t, "uid-2", *change.Observation.Record.Reference.Incarnation, "the object was replaced while the watch was lost")
	require.Equal(t, int32(1), server.read.Load(), "the recovery does not GET the expired revision again")
}

// What a recovery finds is the state of every lease: an object gone while the watch was lost is removed from every page that holds it.
func TestPointFollowRecoveryToGoneReachesEveryLease(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	first, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	watcher := server.nextWatch(t)
	require.Len(t, snapshotOf(t, first), 1)
	second, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	require.Len(t, snapshotOf(t, second), 1)

	watcher.Error(gone())
	server.nextStream(t, nil, "40")
	for _, emitter := range []*sourceTestEmitter{first, second} {
		change := nextChange(t, emitter)
		require.Equal(t, resource.SourceChangeRemove, change.Kind)
		require.Equal(t, "uid-1", *change.Reference.Incarnation)
	}
}

// A follow that joins is shown the shared state, not what its own GET answered, which only says that it may read: an object its GET found and
// the running watch never saw (it was created and deleted while that watch was lost) never reaches it, and stays nowhere.
func TestPointFollowThatJoinsIsShownTheSharedState(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	first, _, _ := startPoint(t, cs)
	server.answerGet(t, nil, notFound())
	stream := server.nextStream(t, nil, "40")
	require.Empty(t, snapshotOf(t, first))

	second, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "5"), nil)
	require.Empty(t, snapshotOf(t, second), "the joining follow is shown what the informer holds")

	// The watch ends before it tells the creation; the recovery finds the object gone again.
	stream.Stop()
	again := server.nextStream(t, nil, "50")
	again.Add(cartAPI("uid-2", "51"))
	for _, emitter := range []*sourceTestEmitter{first, second} {
		change := nextChange(t, emitter)
		require.Equal(t, resource.SourceChangeUpsert, change.Kind, "no removal of an object the page never had")
		require.Equal(t, "uid-2", *change.Observation.Record.Reference.Incarnation)
	}
}

// A point follow and a follow of the collection of that name read differently (GET and WATCH, LIST and WATCH) and recover differently: they never
// share an informer.
func TestPointAndCollectionFollowsOfOneNameDoNotShareAnInformer(t *testing.T) {
	cs, traffic := podsClient(t, checkoutPods()...)
	openSource(t, newBaseResourcer(), cs, selection(oneOf("checkout"), oneOf("cart-api")))
	traffic.awaitWatches(t, 1)
	openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	traffic.awaitWatches(t, 1)
	lists, watches := traffic.asked()
	require.Len(t, lists, 1, "the collection's LIST; the point read lists nothing")
	require.Equal(t, []string{"metadata.name=cart-api", "metadata.name=cart-api"}, watches, "one watch each")
}

// A refusal while the follow recovers ends the follow with the denial, once: it does not retry, live in name and stale in fact.
func TestPointFollowEndsWithTheDenialOfItsRecovery(t *testing.T) {
	t.Run("watch refused", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		emitter, ended, _ := startPoint(t, cs)
		server.answerGet(t, cartAPI("uid-1", "1"), nil)
		watcher := server.nextWatch(t)
		require.Len(t, snapshotOf(t, emitter), 1)

		// The watch ends at once, so the state is read again; that watch is refused.
		server.refuseWatches(forbidden(testGVR, "cart-api"))
		watcher.Stop()
		requireEnded(t, ended, "FORBIDDEN")
		require.Equal(t, int32(2), server.asked.Load(), "the first watch and the refused one, and no retry")
	})
	t.Run("get refused", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		server.refuseInitialEvents()
		emitter, ended, _ := startPoint(t, cs)
		server.answerGet(t, cartAPI("uid-1", "1"), nil)
		watcher := server.nextWatch(t)
		require.Len(t, snapshotOf(t, emitter), 1)

		// The watch loses its place; the server serves no initial events, so the state is settled by GET, which is refused.
		watcher.Error(gone())
		server.nextWatch(t)
		server.answerGet(t, nil, forbidden(testGVR, "cart-api"))
		requireEnded(t, ended, "FORBIDDEN")
		require.Equal(t, int32(3), server.asked.Load(), "the first watch, the refused initial events and the watch from now, and no retry")
	})
}

// A follow canceled while the API server has not answered its WATCH ends at once, and the watch the server answers later is stopped.
func TestPointFollowCanceledDuringItsWatchHandshakeLeavesNoWatch(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	asked, answer := make(chan struct{}), make(chan struct{})
	watcher := &stopSignal{FakeWatcher: watch.NewFake(), stopped: make(chan struct{})}
	native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
		close(asked)
		<-answer
		return true, watcher, nil
	})
	_, ended, cancel := startPoint(t, cs)
	<-asked
	cancel()
	select {
	case err := <-ended:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(10 * time.Second):
		t.Fatal("the canceled follow waited for the WATCH handshake")
	}
	close(answer)
	select {
	case <-watcher.stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("the WATCH the server answered after the cancel was left open")
	}
}

// stopSignal is a watcher that says when it was stopped.
type stopSignal struct {
	*watch.FakeWatcher
	once    sync.Once
	stopped chan struct{}
}

func (s *stopSignal) Stop() {
	s.FakeWatcher.Stop()
	s.once.Do(func() { close(s.stopped) })
}
