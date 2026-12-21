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

// The order of a point read is the API server's own: a GET, then a WATCH from the revision it answered; or, when the object is absent, a WATCH
// from now and a second GET. These tests drive the API server by hand: each WATCH is a watcher the test feeds, and each GET waits for the test's
// answer, so every interleaving below is the one the test names, with no timing.

// pointServer answers the point read's WATCHes and GETs of Pods as the test says.
type pointServer struct {
	// watches gets each WATCH, in order; a denial in deny answers the WATCH instead.
	watches chan servedWatch
	gets    chan pointGet
	mu      sync.Mutex
	deny    []error
	asked   atomic.Int32
}

// servedWatch is a WATCH the server answered, and the revision it was asked to start from.
type servedWatch struct {
	*watch.FakeWatcher
	revision string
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
		server.mu.Lock()
		if len(server.deny) != 0 {
			err := server.deny[0]
			server.deny = server.deny[1:]
			server.mu.Unlock()
			return true, nil, err
		}
		server.mu.Unlock()
		watcher := watch.NewFake()
		server.watches <- servedWatch{FakeWatcher: watcher, revision: action.(k8stesting.WatchAction).GetWatchRestrictions().ResourceVersion}
		return true, watcher, nil
	})
	native.PrependReactor("get", testGVR.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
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

// answerGet answers the next GET.
func (s *pointServer) answerGet(t *testing.T, object runtime.Object, err error) {
	t.Helper()
	select {
	case get := <-s.gets:
		get.answer <- pointAnswer{object: object, err: err}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the GET")
	}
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

// A found object is watched from the revision its GET answered: the server sends what happened after it, whatever happened between the two.
func TestPointFollowWatchesFromTheRevisionItsGetAnswered(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	watcher := server.nextWatch(t)
	require.Equal(t, "7", watcher.revision)
	snapshot := snapshotOf(t, emitter)
	require.Len(t, snapshot, 1)
	require.Equal(t, "7", *snapshot[0].Record.SourceRevision)

	watcher.Modify(cartAPI("uid-1", "8"))
	require.Equal(t, "8", *nextChange(t, emitter).Observation.Record.SourceRevision)
}

// An absent object is watched from now and read again once the watch is open.
func TestPointFollowOfAnAbsentObjectWatchesThenReadsAgain(t *testing.T) {
	t.Run("found by the second read", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		emitter, _, _ := startPoint(t, cs)

		server.answerGet(t, nil, notFound())
		fromNow := server.nextWatch(t)
		require.Empty(t, fromNow.revision)
		server.answerGet(t, cartAPI("uid-1", "5"), nil)
		fromRevision := server.nextWatch(t)
		require.Equal(t, "5", fromRevision.revision)
		require.True(t, fromNow.IsStopped(), "the watch from now is closed once the object is found")
		snapshot := snapshotOf(t, emitter)
		require.Len(t, snapshot, 1)
		require.Equal(t, "uid-1", *snapshot[0].Record.Reference.Incarnation)
	})
	t.Run("absent twice, then created", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		emitter, _, _ := startPoint(t, cs)

		server.answerGet(t, nil, notFound())
		fromNow := server.nextWatch(t)
		server.answerGet(t, nil, notFound())
		require.Empty(t, snapshotOf(t, emitter), "a complete, empty snapshot")
		fromNow.Add(cartAPI("uid-1", "3"))
		change := nextChange(t, emitter)
		require.Equal(t, resource.SourceChangeUpsert, change.Kind)
		require.Equal(t, "uid-1", *change.Observation.Record.Reference.Incarnation)
	})
}

// A watch that loses its place (410 Gone) reads the object again and goes on from what that read found: here a replacement.
func TestPointFollowReadsAgainWhenItsWatchLosesItsPlace(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "7"), nil)
	first := server.nextWatch(t)
	require.Len(t, snapshotOf(t, emitter), 1)

	first.Error(gone())
	server.answerGet(t, cartAPI("uid-2", "9"), nil)
	require.Equal(t, "9", server.nextWatch(t).revision)
	change := nextChange(t, emitter)
	require.Equal(t, resource.SourceChangeUpsert, change.Kind)
	require.Equal(t, "uid-2", *change.Observation.Record.Reference.Incarnation, "the object was replaced while the watch was lost")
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
	server.answerGet(t, nil, notFound())
	server.nextWatch(t)
	server.answerGet(t, nil, notFound())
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
	fromNow := server.nextWatch(t)
	server.answerGet(t, nil, notFound())
	require.Empty(t, snapshotOf(t, first))

	second, _, _ := startPoint(t, cs)
	server.answerGet(t, cartAPI("uid-1", "5"), nil)
	require.Empty(t, snapshotOf(t, second), "the joining follow is shown what the informer holds")

	// The watch ends before it tells the creation; the recovery finds the object gone again.
	fromNow.Stop()
	server.answerGet(t, nil, notFound())
	again := server.nextWatch(t)
	server.answerGet(t, nil, notFound())
	again.Add(cartAPI("uid-2", "9"))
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

		// The watch ends at once, so the object is read again; the watch from that read is refused.
		server.refuseWatches(forbidden(testGVR, "cart-api"))
		watcher.Stop()
		server.answerGet(t, cartAPI("uid-1", "1"), nil)
		requireDenied(t, ended)
		require.Equal(t, int32(2), server.asked.Load(), "the first watch and the refused one, and no retry")
	})
	t.Run("get refused", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		emitter, ended, _ := startPoint(t, cs)
		server.answerGet(t, cartAPI("uid-1", "1"), nil)
		watcher := server.nextWatch(t)
		require.Len(t, snapshotOf(t, emitter), 1)

		// The watch loses its place; the read again is refused.
		watcher.Error(gone())
		server.answerGet(t, nil, forbidden(testGVR, "cart-api"))
		requireDenied(t, ended)
		require.Equal(t, int32(1), server.asked.Load(), "no watch after the refused read")
	})
}

func requireDenied(t *testing.T, ended <-chan error) {
	t.Helper()
	select {
	case err := <-ended:
		require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the follow did not end with the denial")
	}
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
