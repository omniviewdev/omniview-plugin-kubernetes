package resourcers

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

// The order of a point read: its WATCH starts at the newest revision before its GET, so the watch can replay what the GET already answered. These
// tests drive the API server by hand: each WATCH is a watcher the test feeds, and each GET waits for the test's answer, so every interleaving
// below is the one the test names, with no timing.

// pointServer answers the point read's WATCHes and GETs of Pods as the test says.
type pointServer struct {
	// watches gets the watcher of each WATCH, in order; a denial in deny answers the WATCH instead.
	watches chan *watch.FakeWatcher
	gets    chan pointGet
	mu      sync.Mutex
	deny    []error
	asked   atomic.Int32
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
	server := &pointServer{watches: make(chan *watch.FakeWatcher, 16), gets: make(chan pointGet, 16)}
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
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
		server.watches <- watcher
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

func (s *pointServer) nextWatch(t *testing.T) *watch.FakeWatcher {
	t.Helper()
	select {
	case watcher := <-s.watches:
		return watcher
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the WATCH")
		return nil
	}
}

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

func cartAPI(uid, revision string) *unstructured.Unstructured {
	return withRevision(newTestPod("cart-api", "checkout"), uid, revision)
}

func notFound() error { return apierrors.NewNotFound(testGVR.GroupResource(), "cart-api") }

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

func revisionOf(change resource.SourceChange) string {
	return *change.Observation.Record.SourceRevision
}

func TestPointFollowDropsWhatItsWatchReplaysOfAnObjectItsGetAnswered(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	// Modified between the start of the watch and the GET: the watch holds 11 then 12, the GET answers 12.
	watcher := server.nextWatch(t)
	watcher.Add(cartAPI("uid-1", "11"))
	watcher.Modify(cartAPI("uid-1", "12"))
	server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "12")}

	snapshot := snapshotOf(t, emitter)
	require.Len(t, snapshot, 1)
	require.Equal(t, "12", *snapshot[0].Record.SourceRevision)
	watcher.Modify(cartAPI("uid-1", "13"))
	event := nextSourceTestEvent(t, emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, "13", revisionOf(event.changes[0]), "the object never goes back to 11, nor is 12 told twice")
}

func TestPointFollowDropsADeletionItsGetAlreadyAnswered(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	// Deleted between the start of the watch and the GET, which answers 404.
	watcher := server.nextWatch(t)
	watcher.Add(cartAPI("uid-1", "11"))
	watcher.Delete(cartAPI("uid-1", "12"))
	server.nextGet(t).answer <- pointAnswer{err: notFound()}

	require.Empty(t, snapshotOf(t, emitter))
	watcher.Add(cartAPI("uid-2", "13"))
	event := nextSourceTestEvent(t, emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind, "the deleted object never comes back, and its removal is not told of a page that never had it")
	require.Equal(t, "uid-2", *event.changes[0].Observation.Record.Reference.Incarnation)
}

func TestPointFollowDropsADeletionAndRecreationItsGetAlreadyAnswered(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	// Deleted and made again between the start of the watch and the GET, which answers the new incarnation.
	watcher := server.nextWatch(t)
	watcher.Add(cartAPI("uid-1", "11"))
	watcher.Delete(cartAPI("uid-1", "12"))
	watcher.Add(cartAPI("uid-2", "13"))
	server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-2", "13")}

	snapshot := snapshotOf(t, emitter)
	require.Len(t, snapshot, 1)
	require.Equal(t, "uid-2", *snapshot[0].Record.Reference.Incarnation)
	watcher.Modify(cartAPI("uid-2", "14"))
	event := nextSourceTestEvent(t, emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, "14", revisionOf(event.changes[0]), "the old incarnation is not told, nor its removal")
}

func TestPointFollowWhoseGetFoundNothingFollowsTheObjectsCreation(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	server := servePoint(t, cs)
	emitter, _, _ := startPoint(t, cs)

	watcher := server.nextWatch(t)
	server.nextGet(t).answer <- pointAnswer{err: notFound()}
	require.Empty(t, snapshotOf(t, emitter))
	watcher.Add(cartAPI("uid-1", "5"))
	event := nextSourceTestEvent(t, emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind)
	require.Equal(t, "uid-1", *event.changes[0].Observation.Record.Reference.Incarnation)
}

// A follow that joins one already running reads the object itself (its GET) and starts from that answer, not from what the running follow's
// cache still holds, and drops what that cache is told later of what its GET already answered.
func TestPointFollowThatJoinsStartsFromItsOwnGet(t *testing.T) {
	t.Run("gone", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		first, _, _ := startPoint(t, cs)
		watcher := server.nextWatch(t)
		server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "1")}
		require.Len(t, snapshotOf(t, first), 1)

		// Deleted; the running watch is not told yet.
		second, _, _ := startPoint(t, cs)
		server.nextGet(t).answer <- pointAnswer{err: notFound()}
		require.Empty(t, snapshotOf(t, second), "the joining follow's own GET says the object is gone")

		watcher.Delete(cartAPI("uid-1", "2"))
		require.Equal(t, resource.SourceChangeRemove, nextSourceTestEvent(t, first).changes[0].Kind)
		watcher.Add(cartAPI("uid-2", "3"))
		require.Equal(t, "uid-2", *nextSourceTestEvent(t, first).changes[0].Observation.Record.Reference.Incarnation)
		event := nextSourceTestEvent(t, second)
		require.Len(t, event.changes, 1)
		require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind, "no removal of an object the joining page never had")
		require.Equal(t, "uid-2", *event.changes[0].Observation.Record.Reference.Incarnation)
	})
	t.Run("newer", func(t *testing.T) {
		cs := newFakeClientSet(defaultGVRListKinds())
		server := servePoint(t, cs)
		first, _, _ := startPoint(t, cs)
		watcher := server.nextWatch(t)
		server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "1")}
		require.Len(t, snapshotOf(t, first), 1)

		// Modified; the running watch is not told yet.
		second, _, _ := startPoint(t, cs)
		server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "2")}
		snapshot := snapshotOf(t, second)
		require.Len(t, snapshot, 1)
		require.Equal(t, "2", *snapshot[0].Record.SourceRevision)

		watcher.Modify(cartAPI("uid-1", "2"))
		require.Equal(t, "2", revisionOf(nextSourceTestEvent(t, first).changes[0]))
		watcher.Modify(cartAPI("uid-1", "3"))
		require.Equal(t, "3", revisionOf(nextSourceTestEvent(t, first).changes[0]))
		event := nextSourceTestEvent(t, second)
		require.Len(t, event.changes, 1)
		require.Equal(t, "3", revisionOf(event.changes[0]), "revision 2 is the joining follow's snapshot, not a change")
	})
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

// A refusal while the follow recovers (its watch ended and it reads the object again) ends the follow with the denial, once: it does not retry,
// live in name and stale in fact.
func TestPointFollowEndsWithTheDenialOfItsRecovery(t *testing.T) {
	for _, tc := range []struct {
		name    string
		refuse  func(*pointServer)
		recover func(*testing.T, *pointServer)
	}{
		{"watch refused", func(s *pointServer) { s.refuseWatches(forbidden(testGVR, "cart-api")) }, func(t *testing.T, s *pointServer) {
			s.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "1")}
		}},
		{"get refused", func(*pointServer) {}, func(t *testing.T, s *pointServer) {
			s.nextWatch(t)
			s.nextGet(t).answer <- pointAnswer{err: forbidden(testGVR, "cart-api")}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cs := newFakeClientSet(defaultGVRListKinds())
			server := servePoint(t, cs)
			emitter, ended, _ := startPoint(t, cs)
			watcher := server.nextWatch(t)
			server.nextGet(t).answer <- pointAnswer{object: cartAPI("uid-1", "1")}
			require.Len(t, snapshotOf(t, emitter), 1)

			tc.refuse(server)
			watcher.Stop()
			tc.recover(t, server)
			select {
			case err := <-ended:
				require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
			case <-time.After(10 * time.Second):
				t.Fatal("the follow did not end with the denial")
			}
			require.Equal(t, int32(2), server.asked.Load(), "the first watch and the recovery's, and no retry")
		})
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
