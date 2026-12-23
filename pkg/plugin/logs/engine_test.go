package logs

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/log/logtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var dbLabels = map[string]string{"app": "db"}

// dbPod is a pod the way a StatefulSet called "db" makes it: it has the labels its selector selects.
func dbPod(name string, mods ...func(*corev1.Pod)) *corev1.Pod {
	return testPod(name, append([]func(*corev1.Pod){labeled(dbLabels)}, mods...)...)
}

func TestTheSourcesAreListedThenWatchedFromTheVersionOfTheList(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own), dbPod("db-1", own), dbPod("stray"))

	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})

	assert.Equal(t, []string{"ns/db-0/app", "ns/db-1/app"}, idsOf(run.sources), "the pods of the StatefulSet that it controls")
	assert.Equal(t, []request{{resource: "pods", labels: "app=db"}}, api.listed("pods"), "by the selector of the StatefulSet")
	w := api.watcher("pods")
	assert.Equal(t, []request{{resource: "pods", labels: "app=db", version: "p1"}}, api.watched("pods"), "from the version the list had")

	// What the watch says reaches the session as events, in order.
	changed := dbPod("db-1", own, restarted("app", 2, "OOMKilled", 137))
	changed.ResourceVersion = "7"
	w.Add(dbPod("db-2", own, pending))
	w.Modify(changed)
	w.Add(&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "not-a-pod"}})
	w.Delete(dbPod("db-0", own))
	assert.Equal(t, "added ns/db-2/app", run.nextSaid(t))
	assert.Equal(t, "updated ns/db-1/app: OOMKilled (exit code 137)", run.nextSaid(t))
	assert.Equal(t, "removed ns/db-0/app", run.nextSaid(t), "an object that is not a pod is not an event")
}

func TestEachKindOfWorkloadIsListedByItsSelector(t *testing.T) {
	for _, tc := range []struct {
		resource string
		kind     string
		workload runtime.Object
	}{
		{resourceDaemonSets, "DaemonSet", testDaemonSet("w", map[string]string{"app": "w"})},
		{resourceReplicaSets, "ReplicaSet", testReplicaSetOf("w", map[string]string{"app": "w"})},
		{resourceJobs, "Job", testJob("w", map[string]string{"app": "w"})},
		{resourceStatefulSets, "StatefulSet", testStatefulSet("w", map[string]string{"app": "w"})},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			api := newFakeAPI(t, tc.workload)
			selected := labeled(map[string]string{"app": "w"})
			api.setPods(testPod("mine", ownedBy(tc.kind, "w"), selected), testPod("theirs", ownedBy(tc.kind, "other"), selected), testPod("orphan", selected))

			run := api.start(subject{tc.resource, "w", "ns", nil, ""})

			assert.Equal(t, []string{"ns/mine/app"}, idsOf(run.sources))
			assert.Equal(t, []request{{resource: "pods", labels: "app=w"}}, api.listed("pods"))
			assert.Equal(t, []string{"get " + map[string]string{
				"DaemonSet": "daemonsets", "ReplicaSet": "replicasets", "Job": "jobs", "StatefulSet": "statefulsets",
			}[tc.kind], "list pods"}, api.calls()[:2])
		})
	}
}

func TestADeploymentIsListedAndWatchedThroughItsReplicaSets(t *testing.T) {
	web := map[string]string{"app": "web"}
	api := newFakeAPI(t, testDeployment("web", web))
	api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(web)), testReplicaSet("other-a", controlledBy("Deployment", "other"), labeledSet(web)))
	api.setPods(testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web)), testPod("other-a-1", ownedBy("ReplicaSet", "other-a"), labeled(web)))

	run := api.start(subject{resourceDeployments, "web", "ns", nil, ""})

	assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(run.sources))
	assert.Equal(t, []string{"get deployments", "list replicasets", "list pods"}, api.calls()[:3], "the ReplicaSets are known before the pods are placed")
	assert.Equal(t, []request{{resource: "replicasets", labels: "app=web"}}, api.listed("replicasets"))
	wp, wr := api.watcher("pods"), api.watcher("replicasets")
	assert.Equal(t, []request{{resource: "pods", labels: "app=web", version: "p1"}}, api.watched("pods"))
	assert.Equal(t, []request{{resource: "replicasets", labels: "app=web", version: "r1"}}, api.watched("replicasets"))

	// A rollout: the new ReplicaSet and its pod are two watches and arrive in either order.
	wp.Add(testPod("web-b-1", ownedBy("ReplicaSet", "web-b"), labeled(web)))
	wr.Add(testReplicaSet("web-b", controlledBy("Deployment", "web")))
	assert.Equal(t, "added ns/web-b-1/app", run.nextSaid(t))
	wp.Delete(testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web)))
	assert.Equal(t, "removed ns/web-a-1/app", run.nextSaid(t))
	// A ReplicaSet that is deleted leaves its pods where they are until they are gone: nothing is removed
	// before the pod of the next ReplicaSet is added (the ReplicaSets are one watch, and keep their order).
	wr.Delete(testReplicaSet("web-b", controlledBy("Deployment", "web")))
	wr.Add(testReplicaSet("web-c", controlledBy("Deployment", "web")))
	wp.Add(testPod("web-c-1", ownedBy("ReplicaSet", "web-c"), labeled(web)))
	assert.Equal(t, "added ns/web-c-1/app", run.nextSaid(t), "the pods of the deleted ReplicaSet were not removed with it")
	wp.Delete(testPod("web-b-1", ownedBy("ReplicaSet", "web-b"), labeled(web)))
	assert.Equal(t, "removed ns/web-b-1/app", run.nextSaid(t), "they go when they are gone")
}

func TestAPodIsListedAndWatchedByItsName(t *testing.T) {
	api := newFakeAPI(t)
	api.setPods(testPod("web-1", withContainers([]string{"setup"}, []string{"app"}, nil)), testPod("web-2"))

	run := api.start(subject{resourcePods, "web-1", "ns", nil, ""})

	assert.Equal(t, []string{"ns/web-1/app", "ns/web-1/setup"}, idsOf(run.sources), "a Pod has no owner to ask of")
	assert.True(t, run.sources[0].Default && run.sources[1].Default, "every container of a Pod is in the default selection")
	assert.Equal(t, []request{{resource: "pods", fields: "metadata.name=web-1"}}, api.listed("pods"), "one pod, by its name")
	assert.Equal(t, []string{"list pods"}, api.calls()[:1], "no read of the Pod to name its containers")
	assert.NotContains(t, api.calls(), "get pods")
	w := api.watcher("pods")
	assert.Equal(t, []request{{resource: "pods", fields: "metadata.name=web-1", version: "p1"}}, api.watched("pods"))

	w.Modify(testPod("web-1", withContainers([]string{"setup"}, []string{"app"}, nil), restarted("app", 2, "Error", 1)))
	assert.Equal(t, "updated ns/web-1/setup", run.nextSaid(t))
	assert.Equal(t, "updated ns/web-1/app: Error (exit code 1)", run.nextSaid(t))
	w.Delete(testPod("web-1", withContainers([]string{"setup"}, []string{"app"}, nil)))
	assert.Equal(t, "removed ns/web-1/app", run.nextSaid(t))
	assert.Equal(t, "removed ns/web-1/setup", run.nextSaid(t))
}

func TestAWatchThatCannotBeStartedIsTriedAgainAfterAListAndABackoff(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own), dbPod("db-1", own))
	api.failWatch("pods", errors.New("secret-watch-failure"))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt(), "the first try")

	// While it waits, the pods change.
	api.setPods(dbPod("db-1", own), dbPod("db-2", own))
	for i, wait := range []time.Duration{
		500 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second, 30 * time.Second,
	} {
		api.waitTimer()
		api.noAttempt()
		api.elapse(wait)
		require.Equal(t, "pods", api.attempt(), "try %d, after %v", i+2, wait)
	}
	assert.Len(t, api.listed("pods"), 1+8, "a list before each try but the first")

	// The first list after the failure told what had changed.
	assert.Equal(t, "removed ns/db-0/app", run.nextSaid(t))
	assert.Equal(t, "added ns/db-2/app", run.nextSaid(t))

	// Once it works the watch is started from the version of the last list.
	api.failWatch("pods", nil)
	api.waitBackoff(30 * time.Second)
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")
	watches := api.watched("pods")
	assert.Equal(t, "p10", watches[len(watches)-1].version)

	// A watch that worked starts the backoff over: this one failed after events, and waits half a second.
	changed := dbPod("db-1", own, notReady)
	changed.ResourceVersion = "11"
	w.Modify(changed)
	assert.Equal(t, "updated ns/db-1/app", run.nextSaid(t))
	api.failWatch("pods", errors.New("secret-watch-failure"))
	w.Stop()
	require.Equal(t, "pods", api.attempt(), "a watch that ends after events starts again at once, from its last version")
	assert.Equal(t, "11", api.watched("pods")[len(api.watched("pods"))-1].version)
	api.waitBackoff(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
}

func TestAWatchThatEndsAfterEventsStartsAgainFromTheLastVersionWithoutAList(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")

	changed := dbPod("db-0", own, notReady)
	changed.ResourceVersion = "9"
	w.Modify(changed)
	assert.Equal(t, "updated ns/db-0/app", run.nextSaid(t))
	w.Stop()

	require.Equal(t, "pods", api.attempt())
	w2 := api.watcher("pods")
	watches := api.watched("pods")
	require.Len(t, watches, 2)
	assert.Equal(t, "9", watches[1].version, "from the last version it saw")
	assert.Len(t, api.listed("pods"), 1, "no new list")
	w2.Delete(dbPod("db-0", own))
	assert.Equal(t, "removed ns/db-0/app", run.nextSaid(t), "and it goes on")
}

// expired is the error event of a watch that started from a version the API server no longer has.
func expired() *metav1.Status {
	return &metav1.Status{Status: metav1.StatusFailure, Code: 410, Reason: metav1.StatusReasonExpired, Message: "secret-expiry"}
}

func TestAWatchThatEndsWithNothingIsStartedAgainFromTheSameVersionAtOnce(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	// The API server ends a watch that saw nothing after half an hour or so: that is no failure.
	api.clock.Advance(40 * time.Minute)
	api.watcher("pods").Stop()

	require.Equal(t, "pods", api.attempt(), "the watch is started again with no wait")
	w := api.watcher("pods")
	watches := api.watched("pods")
	require.Len(t, watches, 2)
	assert.Equal(t, "p1", watches[1].version, "from the version it started from")
	assert.Len(t, api.listed("pods"), 1, "and no list is taken")
	assert.Zero(t, api.clock.PendingTimers(), "and nothing waits")
	w.Delete(dbPod("db-0", own))
	assert.Equal(t, "removed ns/db-0/app", run.nextSaid(t), "it goes on")
}

func TestAWatchThatEndsAtOnceAgainAndAgainIsNotStartedAgainInATightLoop(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())

	// The first watch that ends at once is started again at once, which a server that is not broken
	// needs. A second one is not: something closes the watches that it is given, and the engine
	// waits half a second between them, and does not ask a thousand times a second.
	api.watcher("pods").Stop()
	require.Equal(t, "pods", api.attempt())
	api.watcher("pods").Stop()
	api.waitTimer()
	api.noAttempt()
	api.elapse(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())

	// A watch that lived goes back to starting again at once.
	w := api.watcher("pods")
	api.clock.Advance(time.Minute)
	w.Stop()
	require.Equal(t, "pods", api.attempt())
	assert.Len(t, api.listed("pods"), 1, "and a list is not taken for any of them")
}

func TestABookmarkMovesTheVersionAWatchIsStartedAgainFrom(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")

	// A watch that saw nothing is told, now and then, the version it has got to.
	w.Action(watch.Bookmark, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{ResourceVersion: "9"}})
	w.Stop()

	require.Equal(t, "pods", api.attempt())
	watches := api.watched("pods")
	require.Len(t, watches, 2)
	assert.Equal(t, "9", watches[1].version, "from the version the bookmark gave")
	assert.Len(t, api.listed("pods"), 1)
}

func TestAnErrorEventAfterEventsListsAgainAtOnce(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")

	// The watch worked, and then it is told that its version is gone: it is not waiting for a failure that it has not had.
	changed := dbPod("db-0", own, notReady)
	changed.ResourceVersion = "5"
	w.Modify(changed)
	assert.Equal(t, "updated ns/db-0/app", run.nextSaid(t))
	api.setPods(dbPod("db-0", own), dbPod("db-1", own))
	w.Error(expired())

	require.Equal(t, "pods", api.attempt(), "the list is taken and a watch started with no wait")
	assert.Equal(t, "updated ns/db-0/app", run.nextSaid(t), "the list tells what changed while the watch was away: db-0 is ready again")
	assert.Equal(t, "added ns/db-1/app", run.nextSaid(t))
	assert.Len(t, api.listed("pods"), 2)
	assert.Equal(t, "p2", api.watched("pods")[1].version)
}

func TestAWatchThatStartedStartsTheBackoffOver(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.failWatch("pods", errors.New("watch-failure"))
	api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())

	// While the watch cannot be started the backoff grows: half a second, one and two.
	api.waitBackoff(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
	api.waitBackoff(time.Second)
	require.Equal(t, "pods", api.attempt())
	api.waitBackoff(2 * time.Second)
	require.Equal(t, "pods", api.attempt())

	// Then a watch starts, and ends with nothing. What failed before it is behind: the next failure
	// waits half a second, and not four.
	api.failWatch("pods", nil)
	api.waitBackoff(4 * time.Second)
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")
	api.failWatch("pods", errors.New("watch-failure"))
	w.Stop()
	require.Equal(t, "pods", api.attempt(), "started again at once, and failed")
	api.waitBackoff(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
}

func TestAListThatSaysNoVersionIsTakenAgainBeforeAnyWatchIsStarted(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	api.blankVersions("pods", 1)

	api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})

	require.Equal(t, "pods", api.attempt())
	assert.Len(t, api.listed("pods"), 2, "there is no version to watch from: the list is taken again at once")
	assert.Equal(t, "p2", api.watched("pods")[0].version)
}

func TestAListThatKeepsSayingNoVersionIsTakenAgainAfterABackoff(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.blankVersions("pods", 2)

	api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})

	api.waitBackoff(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
	assert.Len(t, api.listed("pods"), 3)
	assert.Equal(t, "p3", api.watched("pods")[0].version)
}

func TestTheBackoffOfAWatchIsSpreadByTheJitter(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.failWatch("pods", errors.New("watch-failure"))
	var mu sync.Mutex
	var spread []time.Duration
	e := api.engine()
	e.jitter = func(d time.Duration) time.Duration {
		mu.Lock()
		defer mu.Unlock()
		spread = append(spread, d)
		return d * 6 / 5 // as long as the spread allows
	}
	api.startWith(e, subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())

	api.waitBackoff(600 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
	api.waitBackoff(1200 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())

	mu.Lock()
	defer mu.Unlock()
	// The third attempt failed too, and the watch may already have asked for the delay after it: the two the
	// test waited for are the first two.
	require.GreaterOrEqual(t, len(spread), 2)
	assert.Equal(t, []time.Duration{500 * time.Millisecond, time.Second}, spread[:2], "the jitter spreads the delay the backoff is at")
}

func TestTheJitterOfAnEngineThatHasNoneSpreadsADelayByAFifthEitherWay(t *testing.T) {
	seen := map[time.Duration]struct{}{}
	for range 2000 {
		got := defaultJitter(10 * time.Second)
		assert.GreaterOrEqual(t, got, 8*time.Second)
		assert.LessOrEqual(t, got, 12*time.Second)
		seen[got] = struct{}{}
	}
	assert.Greater(t, len(seen), 100, "it spreads")
	assert.Equal(t, time.Duration(0), defaultJitter(0))
}

func TestAnErrorEventMeansAListIsTakenAgain(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")

	// The version the watch started from is gone.
	w.Error(&metav1.Status{Status: metav1.StatusFailure, Code: 410, Reason: metav1.StatusReasonExpired, Message: "secret-expiry"})
	api.setPods(dbPod("db-0", own), dbPod("db-1", own))
	api.waitBackoff(500 * time.Millisecond)

	require.Equal(t, "pods", api.attempt())
	assert.Equal(t, "added ns/db-1/app", run.nextSaid(t))
	assert.Len(t, api.listed("pods"), 2)
	api.watcher("pods")
	assert.Equal(t, "p2", api.watched("pods")[1].version)
}

func TestAListThatFailsIsTriedAgainAfterABackoffAndNoWatchIsStartedOnIt(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")
	api.failList("pods", errors.New("secret-list-failure"))
	w.Error(expired())

	api.waitTimer()
	api.noAttempt()
	api.elapse(500 * time.Millisecond) // a list that fails
	api.waitTimer()
	api.noAttempt()
	api.elapse(time.Second) // and another
	api.waitTimer()         // the engine waits again: that list has failed too
	api.noAttempt()
	api.failList("pods", nil)
	api.setPods()
	api.elapse(2 * time.Second)

	require.Equal(t, "pods", api.attempt(), "a watch is started on a list that worked")
	assert.Len(t, api.listed("pods"), 4)
	assert.Equal(t, "removed ns/db-0/app", run.nextSaid(t))
}

func TestTheFollowingEndsWithItsContext(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")

	run.stop(t)

	for range run.out {
	}
	assert.True(t, w.IsStopped(), "the watch is stopped")
}

func TestAWatchThatFailsAtTheEndOfAContextIsNotRetried(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.failWatch("pods", errors.New("the watch cannot start"))
	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	api.waitTimer()

	run.stop(t)

	assert.Len(t, api.listed("pods"), 1, "the backoff ends with the context, and no list follows it")
}

func TestAListThatFailsAtTheStartIsAnError(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.failList("pods", errors.New("no list"))

	_, err := api.engine().open(t.Context(), api.kube, subject{resourceStatefulSets, "db", "ns", nil, ""})

	require.ErrorContains(t, err, "no list")
	assert.Equal(t, []string{"get statefulsets", "list pods"}, api.calls())
}

func TestTheSourcesOfAWorkloadThatIsNotThereAreAnError(t *testing.T) {
	api := newFakeAPI(t)

	_, err := api.engine().open(t.Context(), api.kube, subject{resourceDeployments, "missing", "ns", nil, ""})

	require.Error(t, err)
	assert.Equal(t, []string{"get deployments"}, api.calls(), "no list is made for a workload that is not there")
}

func TestASourceIsDescribedAsTheSDKGetsIt(t *testing.T) {
	// The sources of the list are the ones of the catalog: the SDK gets the same value from a list
	// as from an event.
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	pod := dbPod("db-0", ownedBy("StatefulSet", "db"))
	api.setPods(pod)

	run := api.start(subject{resourceStatefulSets, "db", "ns", nil, ""})

	require.Len(t, run.sources, 1)
	assert.Equal(t, sourcesOf(containerSources(resourceStatefulSets, pod)), run.sources)
}

func TestAWatchErrorEventIsLoggedByItsClassAndNeverByItsText(t *testing.T) {
	sink := captureDefaultLogs(t)
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.startWith(&engine{log: logging.Default(), clock: api.clock, jitter: noJitter}, subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())

	api.watcher("pods").Error(&metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonExpired, Code: 410, Message: "secret-status-message"})
	api.waitTimer() // the engine has taken in the event and waits to list again

	var warn map[string]any
	for _, record := range sink.Records() {
		if record.Level == logging.LevelWarn {
			warn = record.ToMap()
		}
	}
	require.NotNil(t, warn, "a watch error event is logged as a warning")
	assert.Equal(t, "kubernetes", warn["error_class"])
	assert.Equal(t, "Expired", warn["k8s_reason"])
	assert.EqualValues(t, 410, warn["k8s_status_code"])
	assert.NotContains(t, recordText(sink), "secret-status-message")
}

func TestAListThatFailsIsTracedAndLoggedByItsClassAndNeverByItsText(t *testing.T) {
	sink := captureDefaultLogs(t)
	exporter := captureSpans(t)
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	api.startWith(&engine{log: logging.Default(), clock: api.clock, jitter: noJitter}, subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())
	api.failList("pods", &apierrors.StatusError{ErrStatus: metav1.Status{
		Status: metav1.StatusFailure, Code: 403, Reason: metav1.StatusReasonForbidden, Message: "secret-list-denied",
	}})
	api.watcher("pods").Error(expired())

	api.waitBackoff(500 * time.Millisecond)
	api.waitTimer() // the engine waits again: the list has failed

	var relists []map[string]string
	for _, span := range exporter.GetSpans() {
		attrs := map[string]string{}
		for _, attr := range span.Attributes {
			attrs[string(attr.Key)] = attr.Value.String()
			assert.NotContains(t, attr.Value.String(), "secret-list-denied")
		}
		assert.NotContains(t, span.Status.Description, "secret-list-denied")
		if span.Name == "kubernetes.logs.watch" && attrs["phase"] == "relist" {
			relists = append(relists, attrs)
		}
	}
	require.Len(t, relists, 1)
	assert.Equal(t, "failure", relists[0]["outcome"])
	assert.Equal(t, "kubernetes", relists[0]["error.class"])
	assert.Equal(t, "Forbidden", relists[0]["k8s.reason"])
	text := recordText(sink)
	assert.Contains(t, text, "log source relist failed")
	assert.NotContains(t, text, "secret-list-denied")
}

// workloadData is the data a session is opened with of a workload of the namespace "ns": its name, its
// UID and its selector.
func workloadData(name, uid string, selector map[string]any) *resourcev2.Value {
	spec := map[string]any{}
	if selector != nil {
		spec["selector"] = selector
	}
	metadata := map[string]any{"name": name, "namespace": "ns"}
	if uid != "" {
		metadata["uid"] = uid
	}
	return taggedFixture(map[string]any{"metadata": metadata, "spec": spec})
}

// warned is the messages of the warnings the sink holds that contain text, in the order they came.
func warned(sink *logtest.RecordingSink, text string) []string {
	var out []string
	for _, record := range sink.Records() {
		if record.Level == logging.LevelWarn && strings.Contains(record.Message, text) {
			out = append(out, record.Message)
		}
	}
	return out
}

func TestAWorkloadThatCannotBeReadIsTakenFromTheDataTheSessionWasOpenedWith(t *testing.T) {
	web := map[string]string{"app": "web"}
	for _, tc := range []struct {
		name     string
		selector map[string]any
		labels   string
	}{
		{"match labels", map[string]any{"matchLabels": map[string]any{"app": "web"}}, "app=web"},
		{"match expressions", map[string]any{"matchExpressions": []any{map[string]any{"key": "app", "operator": "In", "values": []any{"web", "web2"}}}}, "app in (web,web2)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := newFakeAPI(t, testDeployment("web", web))
			api.failGet("deployments", forbidden())
			api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(web)), testReplicaSet("other-a", controlledBy("Deployment", "other"), labeledSet(web)))
			api.setPods(testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web)), testPod("other-a-1", ownedBy("ReplicaSet", "other-a"), labeled(web)))

			run := api.start(subject{resourceDeployments, "web", "ns", workloadData("web", "uid-Deployment-web", tc.selector), ""})

			assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(run.sources), "the pods of the ReplicaSets of the Deployment of that UID")
			assert.Equal(t, []request{{resource: "replicasets", labels: tc.labels}}, api.listed("replicasets"), "by the selector of the data")
			assert.Equal(t, []request{{resource: "pods", labels: tc.labels}}, api.listed("pods"))
		})
	}
}

func TestAWorkloadThatCannotBeReadAndHasNoDataToTakeItFromIsRefused(t *testing.T) {
	selector := map[string]any{"matchLabels": map[string]any{"app": "web"}}
	for _, tc := range []struct {
		name string
		data *resourcev2.Value
	}{
		{"no data", nil},
		{"data with no UID", workloadData("web", "", selector)},
		{"data with no selector", workloadData("web", "uid-Deployment-web", nil)},
		{"data with a selector that selects everything", workloadData("web", "uid-Deployment-web", map[string]any{})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := newFakeAPI(t, testDeployment("web", map[string]string{"app": "web"}))
			api.failGet("deployments", forbidden())

			_, err := api.engine().open(t.Context(), api.kube, subject{resourceDeployments, "web", "ns", tc.data, ""})

			require.Error(t, err)
			assert.True(t, apierrors.IsForbidden(err), "it stays what the cluster said: the class of the failure")
			assert.Equal(t, []string{"get deployments"}, api.calls(), "and nothing was listed")
		})
	}

	// A workload that is not there is not one that cannot be read: the data does not bring it back.
	api := newFakeAPI(t)
	_, err := api.engine().open(t.Context(), api.kube, subject{resourceDeployments, "web", "ns", workloadData("web", "uid-Deployment-web", selector), ""})
	require.Error(t, err)
	assert.True(t, apierrors.IsNotFound(err))
}

func TestAPodBelongsByTheNameOfItsReplicaSetWhenTheReplicaSetsCannotBeListed(t *testing.T) {
	sink := captureDefaultLogs(t)
	web := map[string]string{"app": "web"}
	api := newFakeAPI(t, testDeployment("web", web))
	api.failList("replicasets", forbidden())
	api.setPods(
		testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web), templateHash("a")),
		testPod("web-a-2", ownedBy("ReplicaSet", "web-a"), labeled(web)),
		testPod("web-b-1", ownedBy("ReplicaSet", "web-a"), labeled(web), templateHash("b")),
		testPod("other-a-1", ownedBy("ReplicaSet", "other-a"), labeled(web), templateHash("a")),
		testPod("direct", ownedBy("Deployment", "web"), labeled(web), templateHash("a")),
		testPod("an-orphan", labeled(web), templateHash("a")),
	)

	run := api.startWith(&engine{log: logging.Default(), clock: api.clock, jitter: noJitter}, subject{resourceDeployments, "web", "ns", nil, ""})

	assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(run.sources),
		"a pod of the ReplicaSet named after the Deployment and the hash on the pod; not one with no hash, one of a ReplicaSet that another hash names, another Deployment's, one the Deployment owns itself or an orphan")
	require.Equal(t, "pods", api.attempt())
	w := api.watcher("pods")
	assert.Empty(t, api.watched("replicasets"), "the ReplicaSets are not watched")
	assert.Len(t, api.listed("replicasets"), 1, "the one list that was denied")
	w.Add(testPod("web-b-2", ownedBy("ReplicaSet", "web-b"), labeled(web), templateHash("b")))
	assert.Equal(t, "added ns/web-b-2/app", run.nextSaid(t), "a pod of a ReplicaSet that nothing told of joins by its name")
	assert.Len(t, warned(sink, "denied"), 1, "and it is said once")
	assert.NotContains(t, recordText(sink), "secret-forbidden-text")
}

func TestTheReplicaSetsAreLeftWhenTheyCannotBeWatchedOrListedAgain(t *testing.T) {
	web := map[string]string{"app": "web"}
	for _, tc := range []struct {
		name  string
		start func(api *fakeAPI)
		after func(t *testing.T, api *fakeAPI)
	}{
		{"the watch is denied", func(api *fakeAPI) { api.failWatch("replicasets", forbidden()) }, func(t *testing.T, api *fakeAPI) {
			require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
			require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
		}},
		{"a list after an error event is denied", func(api *fakeAPI) {}, func(t *testing.T, api *fakeAPI) {
			require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
			require.Contains(t, []string{"pods", "replicasets"}, api.attempt())
			api.failList("replicasets", forbidden())
			api.watcher("replicasets").Error(expired())
			api.waitBackoff(500 * time.Millisecond)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sink := captureDefaultLogs(t)
			api := newFakeAPI(t, testDeployment("web", web))
			api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(web)))
			api.setPods(testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web), templateHash("a")))
			tc.start(api)
			run := api.startWith(&engine{log: logging.Default(), clock: api.clock, jitter: noJitter}, subject{resourceDeployments, "web", "ns", nil, ""})
			require.Equal(t, []string{"ns/web-a-1/app"}, idsOf(run.sources))
			tc.after(t, api)
			w := api.watcher("pods")

			// A rollout. The new ReplicaSet is not known, and its pod joins by its name.
			w.Add(testPod("web-b-1", ownedBy("ReplicaSet", "web-b"), labeled(web), templateHash("b")))
			assert.Equal(t, "added ns/web-b-1/app", run.nextSaid(t))
			w.Delete(testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web), templateHash("a")))
			assert.Equal(t, "removed ns/web-a-1/app", run.nextSaid(t))
			assert.Len(t, warned(sink, "denied"), 1, "the feed is given up once, and said once")
			assert.Len(t, api.watched("replicasets"), 1, "and is not tried again")
		})
	}
}

func TestAWatchOfPodsThatIsDeniedIsReplacedByAListAfterEachBackoffAndSaidOnce(t *testing.T) {
	sink := captureDefaultLogs(t)
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	own := ownedBy("StatefulSet", "db")
	api.setPods(dbPod("db-0", own))
	api.failWatch("pods", forbidden())
	run := api.startWith(&engine{log: logging.Default(), clock: api.clock, jitter: noJitter}, subject{resourceStatefulSets, "db", "ns", nil, ""})
	require.Equal(t, "pods", api.attempt())

	// The pods are listed again after each backoff, which is how they are followed.
	api.setPods(dbPod("db-0", own), dbPod("db-1", own))
	api.waitBackoff(500 * time.Millisecond)
	require.Equal(t, "pods", api.attempt())
	assert.Equal(t, "added ns/db-1/app", run.nextSaid(t))
	api.waitBackoff(time.Second)
	require.Equal(t, "pods", api.attempt())
	api.waitBackoff(2 * time.Second)
	require.Equal(t, "pods", api.attempt())
	assert.Len(t, api.listed("pods"), 1+3)

	assert.Len(t, warned(sink, "denied"), 1, "four tries, one warning")
	assert.NotContains(t, recordText(sink), "secret-forbidden-text")
}
