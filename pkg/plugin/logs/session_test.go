package logs

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/rest"

	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/v2/logs/logtest"

	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
)

// These tests run the plugin's registration under the SDK's real manager, on the harness of its
// logtest package: the cluster is a fake clientset (the workloads, the pods, their lists and watches)
// and a fake kubelet (the logs of the containers), and the clock of the SDK is a fake the test moves.

// splitClient is a client of a cluster that is two fakes: the objects of the API are one, and the
// logs of the pods are the other.
type splitClient struct {
	kubernetes.Interface
	logs kubernetes.Interface
}

func (c splitClient) CoreV1() corev1client.CoreV1Interface {
	return splitCore{CoreV1Interface: c.Interface.CoreV1(), logs: c.logs.CoreV1()}
}

type splitCore struct {
	corev1client.CoreV1Interface
	logs corev1client.CoreV1Interface
}

func (c splitCore) Pods(namespace string) corev1client.PodInterface {
	return splitPods{PodInterface: c.CoreV1Interface.Pods(namespace), logs: c.logs.Pods(namespace)}
}

type splitPods struct {
	corev1client.PodInterface
	logs corev1client.PodInterface
}

func (p splitPods) GetLogs(name string, opts *corev1.PodLogOptions) *rest.Request {
	return p.logs.GetLogs(name, opts)
}

var webLabels = map[string]string{"app": "web"}

// webPod is a pod of the ReplicaSet "web-a" of the Deployment "web". Each mod changes it.
func webPod(name string, mods ...func(*corev1.Pod)) *corev1.Pod {
	return testPod(name, append([]func(*corev1.Pod){labeled(webLabels), ownedBy("ReplicaSet", "web-a")}, mods...)...)
}

// workloadRig is the plugin's registration under the SDK's manager, over a cluster of fakes.
type workloadRig struct {
	t       *testing.T
	api     *fakeAPI
	kubelet *fakeKubelet
	clock   *timeutil.FakeClock // the plugin's: the bound of a replay count, and the backoff of a watch
	h       *logtest.Harness
	// changes is held while the session is not given what the catalog tells of.
	changes sync.Mutex
}

// newWorkloadRig makes a cluster of the Deployment "web" with its one ReplicaSet "web-a", these pods, and a log
// of no line for each of their containers.
func newWorkloadRig(t *testing.T, pods ...*corev1.Pod) *workloadRig {
	t.Helper()
	api := newFakeAPI(t, testDeployment("web", webLabels))
	api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	return newRig(t, api, pods...)
}

var batchLabels = map[string]string{"job-name": "batch"}

// jobPod is a pod of the Job "batch". Each mod changes it.
func jobPod(name string, mods ...func(*corev1.Pod)) *corev1.Pod {
	return testPod(name, append([]func(*corev1.Pod){labeled(batchLabels), ownedBy("Job", "batch")}, mods...)...)
}

// newJobRig makes a cluster of the Job "batch" with these pods, and a log of no line for each of their containers.
func newJobRig(t *testing.T, pods ...*corev1.Pod) *workloadRig {
	t.Helper()
	return newRig(t, newFakeAPI(t, testJob("batch", batchLabels)), pods...)
}

// newRig is the registration under the manager over the cluster api, which holds the workload, with these pods.
func newRig(t *testing.T, api *fakeAPI, pods ...*corev1.Pod) *workloadRig {
	t.Helper()
	api.setPods(pods...)
	kubelet := newFakeKubelet(t)
	r := &workloadRig{t: t, api: api, kubelet: kubelet, clock: timeutil.NewFakeClock()}
	r.logs(pods...)
	lease := newTestLender(splitClient{Interface: api.kube, logs: kubelet.client()})
	registered := registration(lease.lend, r.clock, replayCountBound)
	opts := []logtest.Option{logtest.WithKind(kindContainer, registered.Kinds[kindContainer])}
	for key, resource := range registered.Resources {
		resource.Resolve = r.heldBack(resource.Resolve)
		opts = append(opts, logtest.WithResource(key, resource))
	}
	r.h = logtest.New(t, opts...)
	return r
}

// holdChanges keeps the session from being given any change of its catalog until the returned func is called. The plugin knows of them all the same.
func (r *workloadRig) holdChanges() func() {
	r.changes.Lock()
	return sync.OnceFunc(r.changes.Unlock)
}

func (r *workloadRig) heldBack(resolve logsv2.SourceResolver) logsv2.SourceResolver {
	return func(ctx *types.PluginContext, req logsv2.ResolveRequest) (*logsv2.ResolveResult, error) {
		result, err := resolve(ctx, req)
		if err != nil || result.Events == nil {
			return result, err
		}
		in, out := result.Events, make(chan logsv2.SourceEvent)
		go func() {
			defer close(out)
			for event := range in {
				r.changes.Lock()
				r.changes.Unlock() //nolint:staticcheck // It only waits until the changes are let.
				select {
				case out <- event:
				case <-ctx.Context.Done():
				}
			}
		}()
		result.Events = out
		return result, nil
	}
}

// logs gives every container of the pods a log, with no line in it.
func (r *workloadRig) logs(pods ...*corev1.Pod) {
	for _, pod := range pods {
		for _, c := range pod.Spec.InitContainers {
			r.kubelet.container(pod.Namespace, pod.Name, c.Name)
		}
		for _, c := range pod.Spec.Containers {
			r.kubelet.container(pod.Namespace, pod.Name, c.Name)
		}
		for _, c := range pod.Spec.EphemeralContainers {
			r.kubelet.container(pod.Namespace, pod.Name, c.Name)
		}
	}
}

// start opens a session on a resource of the namespace "ns".
func (r *workloadRig) start(resource, name string, opts ...logtest.SessionOption) *logsv2.Session {
	r.t.Helper()
	on := func(o *logsv2.CreateSessionOptions) { o.Origins = []logsv2.SourceOrigin{origin(resource, name)} }
	return r.h.Start(append([]logtest.SessionOption{on}, opts...)...)
}

// reads is the requests the kubelet got for the logs of the pod.
func (r *workloadRig) reads(pod string) []fakeRequest {
	var out []fakeRequest
	for _, read := range r.kubelet.Requests() {
		if read.Pod == pod {
			out = append(out, read)
		}
	}
	return out
}

// shows waits until the source is on the node: the pod was put there to mark a change of the pod, and
// the session shows it once the catalog has taken the change in, so a test that has seen it knows what
// the plugin knows of the pod.
func (r *workloadRig) shows(id, node string) {
	r.t.Helper()
	r.h.WaitUntil("the source "+id+" to be on "+node, func() bool { return r.h.Source(id).Labels["node"] == node })
}

// settles waits until the source has one of these states, and returns the one it has. A test that
// wants one state and would otherwise wait for a long time for it names the one it fears too.
func (r *workloadRig) settles(id string, want ...logsv2.SourceState) logsv2.SourceState {
	r.t.Helper()
	r.h.WaitUntil("the source "+id+" to settle", func() bool { return slices.Contains(want, r.h.State(id)) })
	return r.h.State(id)
}

// deliver moves the clock of the SDK, a batch at a time, until the source has delivered n lines. The
// cluster answers in real time, so what bounds the wait is the real time it is given and never the steps.
func (r *workloadRig) deliver(id string, n int) []string {
	r.t.Helper()
	deadline := time.Now().Add(mustHappen)
	for len(r.h.Texts(id)) < n {
		if time.Now().After(deadline) {
			r.t.Fatalf("source %s delivered %d of %d lines: %q", id, len(r.h.Texts(id)), n, r.h.Texts(id))
		}
		r.h.Advance(logsv2.BatchDelay)
		runtime.Gosched()
	}
	return r.h.Texts(id)
}

// advances moves the clock of the SDK, a batch at a time, until done, in the real time that the cluster is given.
func (r *workloadRig) advances(what string, done func() bool) {
	r.t.Helper()
	deadline := time.Now().Add(mustHappen)
	for !done() {
		if time.Now().After(deadline) {
			r.t.Fatalf("waited in vain for %s", what)
		}
		r.h.Advance(logsv2.BatchDelay)
		runtime.Gosched()
	}
}

// flushLines moves the clock until the source has delivered n lines, and returns their texts. The harness's own FlushLines gives up after a number of steps,
// which a stream that is still opening over HTTP can outlast on a loaded or a single processor.
func (r *workloadRig) flushLines(id string, n int) []string {
	r.t.Helper()
	r.advances(fmt.Sprintf("%d lines of %s", n, id), func() bool { return len(r.h.Texts(id)) >= n })
	return r.h.Texts(id)
}

func idOf(pod, container string) string { return sourceID("ns", pod, container) }

func TestASessionOverItsLimitStartsTheBestSourcesAndTheRestWaitForASlot(t *testing.T) {
	// The pods became ready a minute, two and three after they were made: the one that has been ready
	// longest comes first, as kubectl picks it, so web-1 and web-2 stream and web-3 waits.
	r := newWorkloadRig(t,
		webPod("web-1", readySince(t0.Add(time.Minute))), webPod("web-2", readySince(t0.Add(2*time.Minute))), webPod("web-3", readySince(t0.Add(3*time.Minute))))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "web-1", 1, 2)

	r.start(resourceDeployments, "web", logtest.WithLimit(2))
	pods := r.api.watcher("pods")

	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	r.h.WaitState(idOf("web-2", "app"), logsv2.StateStreaming)
	// The waiting source was waiting when the session began: that is in the snapshot, not an event.
	assert.Equal(t, logsv2.StateWaiting, r.h.State(idOf("web-3", "app")))
	summary := r.h.Summary()
	assert.Equal(t, 2, summary.Streaming)
	require.NotNil(t, summary.Waiting)
	assert.Equal(t, 1, *summary.Waiting, "one source matches the default rule and has no slot: the limit is two")
	assert.Equal(t, logsv2.WaitingLimit, r.h.Source(idOf("web-3", "app")).WaitingReason)
	assert.Empty(t, r.reads("web-3"), "the third source is not opened while it waits")
	assert.Len(t, r.flushLines(idOf("web-1", "app"), 2), 2, "and the others stream")

	// A pod is deleted: its source goes, and the waiting one starts by itself.
	pods.Delete(webPod("web-1", readySince(t0.Add(time.Minute))))

	r.h.WaitState(idOf("web-1", "app"), logsv2.StateRemoved)
	r.h.WaitState(idOf("web-3", "app"), logsv2.StateStreaming)
	assert.NotEmpty(t, r.reads("web-3"), "it is opened now")
	summary = r.h.Summary()
	assert.Equal(t, 2, summary.Streaming)
	assert.Equal(t, 0, *summary.Waiting)
}

func TestASessionFollowsARolloutOfItsDeployment(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a-1"), webPod("web-a-2"))
	r.start(resourceDeployments, "web")
	pods, sets := r.api.watcher("pods"), r.api.watcher("replicasets")
	r.h.WaitState(idOf("web-a-1", "app"), logsv2.StateStreaming)
	r.h.WaitState(idOf("web-a-2", "app"), logsv2.StateStreaming)

	// The Deployment makes a new ReplicaSet, and its pods come up as the old ones go.
	r.logs(webPod("web-b-1"))
	sets.Add(testReplicaSet("web-b", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	pods.Add(webPod("web-b-1", ownedBy("ReplicaSet", "web-b")))
	r.h.WaitState(idOf("web-b-1", "app"), logsv2.StateStreaming)
	pods.Delete(webPod("web-a-1"))
	r.h.WaitState(idOf("web-a-1", "app"), logsv2.StateRemoved)

	// A pod of another Deployment with the same labels is not a source.
	r.logs(webPod("other-1"), webPod("web-b-2"))
	sets.Add(testReplicaSet("other-a", controlledBy("Deployment", "other"), labeledSet(webLabels)))
	pods.Add(webPod("other-1", ownedBy("ReplicaSet", "other-a")))
	pods.Add(webPod("web-b-2", ownedBy("ReplicaSet", "web-b")))
	r.h.WaitState(idOf("web-b-2", "app"), logsv2.StateStreaming)
	page := r.h.Sources(logsv2.ListSourcesRequest{Limit: logsv2.MaxPageSize})
	var ids []string
	for _, source := range page.Sources {
		ids = append(ids, source.Ref.ID)
	}
	assert.Equal(t, []string{idOf("web-a-2", "app"), idOf("web-b-1", "app"), idOf("web-b-2", "app")}, ids)
}

func TestAPendingContainerStartsWhenItsPodRuns(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1", pending))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 2)

	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")

	assert.Equal(t, logsv2.StatePending, r.h.State(idOf("web-1", "app")), "there is nothing to open yet: pending, no slot, no failure")
	assert.Empty(t, r.reads("web-1"))
	assert.Zero(t, r.h.Summary().Streaming)

	pods.Modify(webPod("web-1"))

	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	assert.Len(t, r.flushLines(idOf("web-1", "app"), 2), 2)
}

// The end of the stream and the pod watch that tells of the restart arrive in either order: the watch may lag, and the stream is then opened again, by the
// name of the container, before the plugin knows that another one stands there.
func TestAContainerThatRestartsIsFollowedWithAMarkerThatSaysWhy(t *testing.T) {
	for _, watchLags := range []bool{false, true} {
		t.Run(fmt.Sprintf("the watch lags: %t", watchLags), func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 2)
			id := idOf("web-1", "app")

			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			require.Len(t, r.flushLines(id, 2), 2)

			// The container dies and the kubelet starts another: a new log, a new container ID in the status,
			// which the API server holds, and the end of the stream that was open.
			first := c.current
			r.kubelet.rotate(c)
			r.kubelet.writeNumbered(c, "second", 1, 2)
			next := webPod("web-1", restarted("app", 2, "OOMKilled", 137))
			r.api.setPods(next)
			if !watchLags {
				pods.Modify(next)
			}
			first.end()
			if watchLags {
				r.advances("the stream to be opened again", func() bool { return len(r.reads("web-1")) > 1 })
				pods.Modify(next)
			}

			texts := r.flushLines(id, 5)
			require.Len(t, texts, 5, "%q", texts)
			assert.Contains(t, texts[2], "restarted: OOMKilled (exit code 137)", "the marker says why, in the words of the status")
			assert.Contains(t, texts[3], "second 000001")
			assert.Contains(t, texts[4], "second 000002")
			opens := r.reads("web-1")
			last := opens[len(opens)-1].Query
			assert.False(t, last.Has("tailLines") || last.Has("sinceTime"), "the new container is read from its start")
		})
	}
}

func TestAFailureOfAContainerIsPermanentOrTransientByItsClass(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-ok"), webPod("web-denied"), webPod("web-expired"), webPod("web-gone"), webPod("web-down"))
	r.kubelet.container("ns", "web-denied", "app").status = http.StatusForbidden
	r.kubelet.container("ns", "web-expired", "app").status = http.StatusUnauthorized
	r.kubelet.container("ns", "web-gone", "app").status = http.StatusNotFound
	r.kubelet.container("ns", "web-down", "app").status = http.StatusServiceUnavailable

	r.start(resourceDeployments, "web")

	r.h.WaitState(idOf("web-ok", "app"), logsv2.StateStreaming)
	r.h.WaitState(idOf("web-denied", "app"), logsv2.StateFailed)
	r.h.WaitState(idOf("web-expired", "app"), logsv2.StateFailed)
	r.h.WaitState(idOf("web-gone", "app"), logsv2.StateFailed)
	r.h.WaitState(idOf("web-down", "app"), logsv2.StateReconnecting)
	denied, unauthorized, gone := r.h.Source(idOf("web-denied", "app")), r.h.Source(idOf("web-expired", "app")), r.h.Source(idOf("web-gone", "app"))
	assert.Equal(t, "FORBIDDEN", denied.FailureCode, "permanent: failed at once, not tried again")
	assert.Equal(t, "UNAUTHORIZED", unauthorized.FailureCode)
	assert.Equal(t, "NOT_FOUND", gone.FailureCode)
	// What the user reads is the SDK's sentence for the class, which the plugin's error leaves to it: a
	// text of the plugin's own would hide it, and a text of the cluster must never be there.
	assert.Equal(t, "Access to the logs of the source was denied.", denied.FailureMessage)
	assert.Equal(t, "Access to the logs of the source was denied.", unauthorized.FailureMessage)
	assert.Equal(t, "The source was not found.", gone.FailureMessage)
	assert.Equal(t, []string{"failed: FORBIDDEN: Access to the logs of the source was denied."}, r.deliver(idOf("web-denied", "app"), 1), "and the line the viewer shows says the same")
	assert.Equal(t, []string{"failed: NOT_FOUND: The source was not found."}, r.deliver(idOf("web-gone", "app"), 1))
	assert.Len(t, r.reads("web-denied"), 1, "a permanent failure is not retried")
	assert.Equal(t, logsv2.StateReconnecting, r.h.State(idOf("web-down", "app")), "transient: it keeps its slot and tries again after a backoff")
}

func TestAPodsPreviousContainerIsTheEndOfTheSourceWhenThereIsNone(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-restarted"), webPod("web-fresh"))
	c := r.kubelet.container("ns", "web-restarted", "app")
	c.previous = newFakeLog()
	for i := range 2 {
		c.previous.append(fakeLine{at: r.kubelet.stamp(), text: "before the restart " + string(rune('0'+i))})
	}

	r.start(resourceDeployments, "web", logtest.WithFollow(false), logtest.WithPrevious())

	r.h.WaitState(idOf("web-restarted", "app"), logsv2.StateEnded)
	r.h.WaitState(idOf("web-fresh", "app"), logsv2.StateEnded)
	fresh := r.h.Source(idOf("web-fresh", "app"))
	assert.Equal(t, "No previous instance", fresh.EndedMessage, "ended, not failed")
	assert.Empty(t, fresh.FailureCode)
	assert.Equal(t, []string{"ended: No previous instance"}, r.flushLines(idOf("web-fresh", "app"), 1), "the line that says why it ended is the only one")
	assert.Len(t, r.flushLines(idOf("web-restarted", "app"), 2), 2, "the two lines of the previous container, and then its end")
	assert.Zero(t, *r.h.Summary().Failed)
}

func lineSources(lines []logtest.Line) map[string][]logtest.Line {
	out := map[string][]logtest.Line{}
	for _, line := range lines {
		out[line.Source.ID] = append(out[line.Source.ID], line)
	}
	return out
}

func replayFlagged(lines []logtest.Line) int {
	n := 0
	for _, line := range lines {
		if line.Replay && line.Origin != logsv2.LogLineOriginSystem {
			n++
		}
	}
	return n
}

func TestASessionOnTheWorkloadThatAsksForMarkersIsToldWhereEachReplayEnds(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"), webPod("web-b"))
	a, b := r.kubelet.container("ns", "web-a", "app"), r.kubelet.container("ns", "web-b", "app")
	r.kubelet.writeNumbered(a, "a", 1, 300)
	r.kubelet.writeNumbered(b, "b", 1, 5)

	session := r.start(resourceDeployments, "web", logtest.WithReplayMarkers(), logtest.WithTail(200))

	require.True(t, session.ReplayMarkers, "the plugin accepts the request: its kind declares the count")
	// 200 lines for the view, shared by the two sources that stream: 100 each.
	r.flushLines(idOf("web-a", "app"), 100)
	r.flushLines(idOf("web-b", "app"), 5)
	r.h.WaitEvent(logsv2.EventSourceCaughtUp, 2)
	by := lineSources(r.h.Lines())
	assert.Equal(t, 100, replayFlagged(by[idOf("web-a", "app")]), "the tail its stream delivers")
	assert.Equal(t, 5, replayFlagged(by[idOf("web-b", "app")]), "all it has")
	for _, pod := range []string{"web-a", "web-b"} {
		reads := r.reads(pod)
		require.Len(t, reads, 2, "%s: one read to count and one to stream", pod)
		assert.Empty(t, reads[0].Query.Get("follow"))
		assert.Equal(t, "true", reads[1].Query.Get("follow"))
		assert.Equal(t, queryWithout(reads[1].Query, "follow"), queryWithout(reads[0].Query, "follow"))
	}

	// What is written after the replay is live: it is not flagged.
	r.kubelet.write(a, "a live")
	r.flushLines(idOf("web-a", "app"), 101)
	live := lineSources(r.h.Lines())[idOf("web-a", "app")]
	assert.False(t, live[len(live)-1].Replay)
	assert.Len(t, r.h.Events(logsv2.EventSourceCaughtUp), 2, "and no event comes for it")
}

func TestASessionOnTheWorkloadThatDoesNotAskGetsTheStreamAndNoCount(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-a", "app"), "a", 1, 40)

	session := r.start(resourceDeployments, "web", logtest.WithTail(25))

	assert.False(t, session.ReplayMarkers)
	r.flushLines(idOf("web-a", "app"), 25)
	assert.Zero(t, replayFlagged(r.h.Lines()), "no line is flagged")
	assert.Empty(t, r.h.Events(logsv2.EventSourceCaughtUp))
	require.Len(t, r.reads("web-a"), 1, "the read it always cost")
	assert.Equal(t, "true", r.reads("web-a")[0].Query.Get("follow"))
}

func TestACountNotHadInTimeLeavesTheSourceUnmarkedAndItsStreamOpen(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"))
	a := r.kubelet.container("ns", "web-a", "app")
	r.kubelet.writeNumbered(a, "a", 1, 20)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) }) // the held read must end before the fake kubelet's server closes
	counting := make(chan struct{}, 1)
	r.kubelet.setOnRequest(func(_ int, q url.Values) {
		if q.Get("follow") != "true" { // the count's read: the kubelet answers it too late
			counting <- struct{}{}
			<-release
		}
	})

	r.start(resourceDeployments, "web", logtest.WithReplayMarkers(), logtest.WithTail(100))
	<-counting
	r.advancePlugin(replayCountBound)

	r.h.WaitState(idOf("web-a", "app"), logsv2.StateStreaming)
	r.flushLines(idOf("web-a", "app"), 20)
	r.kubelet.write(a, "written after the open")
	r.flushLines(idOf("web-a", "app"), 21)
	assert.Empty(t, r.h.Events(logsv2.EventSourceCaughtUp), "this opening is never marked caught up")
	assert.Zero(t, replayFlagged(r.h.Lines()), "no number is guessed and no flag is set")
	reads := r.reads("web-a")
	require.Len(t, reads, 2, "the count was tried once and the stream was opened")
	assert.Equal(t, "true", reads[1].Query.Get("follow"))
}

// advancePlugin moves the plugin's clock once it waits on it.
func (r *workloadRig) advancePlugin(d time.Duration) {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), mustHappen)
	defer cancel()
	require.NoError(r.t, r.clock.WaitForTimers(ctx, 1), "the plugin waits on nothing")
	r.clock.Advance(d)
}

func TestASessionOnAPodStreamsEveryContainerOfIt(t *testing.T) {
	pod := webPod("web-1", withContainers([]string{"setup"}, []string{"app", "side"}, []string{"debug"}))
	r := newWorkloadRig(t, pod, webPod("web-2"))
	for _, name := range []string{"setup", "app", "side", "debug"} {
		r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", name), name, 1, 1)
	}

	r.start(resourcePods, "web-1")

	for _, name := range []string{"setup", "app", "side", "debug"} {
		r.h.WaitState(idOf("web-1", name), logsv2.StateStreaming)
	}
	assert.Empty(t, r.reads("web-2"), "the other pod is not the Pod's")
	assert.Equal(t, []string{"list pods"}, r.api.calls()[:1], "the Pod is listed, not read")
}

func TestThePodsOfADeletedReplicaSetAreReadUntilTheyAreGone(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "line", 1, 1)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods, sets := r.api.watcher("pods"), r.api.watcher("replicasets")
	require.Len(t, r.deliver(id, 1), 1)

	// `kubectl delete deployment`: the garbage collector deletes the ReplicaSet, then the pod, which spends
	// its grace period terminating and writes why. The pod of another ReplicaSet that is seen afterwards
	// shows that the deletion of the first has been taken in.
	sets.Delete(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	r.logs(webPod("web-b-1"))
	sets.Add(testReplicaSet("web-b", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	pods.Add(webPod("web-b-1", ownedBy("ReplicaSet", "web-b")))
	r.h.WaitState(idOf("web-b-1", "app"), logsv2.StateStreaming)
	require.Equal(t, "streaming", logtest.StateName(r.h.State(id)), "the pod is still there: only the ReplicaSet that made it is not")

	pods.Modify(webPod("web-1", deleting))
	r.kubelet.write(c, "SIGTERM received, draining")
	assert.Equal(t, []string{"line 000001", "SIGTERM received, draining"}, r.deliver(id, 2), "its last lines are read")

	pods.Delete(webPod("web-1"))
	r.h.WaitState(id, logsv2.StateRemoved)
	assert.Equal(t, []string{"line 000001", "SIGTERM received, draining", "removed"}, r.deliver(id, 3))
}

func TestAPodThatTerminatesIsStillReadWhenItsPhaseSaysItEnded(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "line", 1, 1)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.deliver(id, 1), 1)

	// The kubelet moves a pod that is deleted to a terminal phase before it removes it, while its container
	// is still writing what it does at the end. A pod that ended is not in the default selection, but one
	// that is being deleted is: it stays selected, and its last line is read.
	pods.Modify(webPod("web-1", deleting, inPhase(corev1.PodSucceeded), scheduled("node-2")))
	r.shows(id, "node-2")
	require.Equal(t, "streaming", logtest.StateName(r.h.State(id)), "the pod is not deselected")
	r.kubelet.write(c, "SIGTERM received, draining")
	assert.Equal(t, []string{"line 000001", "SIGTERM received, draining"}, r.deliver(id, 2))
}

// terminating is the pod the API server shows once it is being deleted, on node.
func terminating(name, node string, mods ...func(*corev1.Pod)) *corev1.Pod {
	return webPod(name, append([]func(*corev1.Pod){deleting, scheduled(node)}, mods...)...)
}

func TestThePodsOfAScaledDownDeploymentAreReadToTheEndAndNotOpenedAfresh(t *testing.T) {
	// The Deployment is scaled down: every pod is deleted and spends its grace period terminating. The limit
	// is two and the third pod waits. The two that stream are read to the end, their last lines included. The
	// third is not opened when their slots free: its container is on its way out too, and what the kubelet
	// answers for a container that has gone is a sentence, and no log.
	ready := func(minutes time.Duration) func(*corev1.Pod) { return readySince(t0.Add(minutes * time.Minute)) }
	r := newWorkloadRig(t, webPod("web-1", ready(1)), webPod("web-2", ready(2)), webPod("web-3", ready(3)))
	one, two := r.kubelet.container("ns", "web-1", "app"), r.kubelet.container("ns", "web-2", "app")
	r.kubelet.writeNumbered(one, "web-1", 1, 2)
	r.kubelet.writeNumbered(two, "web-2", 1, 2)
	r.start(resourceDeployments, "web", logtest.WithLimit(2))
	pods := r.api.watcher("pods")
	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	r.h.WaitState(idOf("web-2", "app"), logsv2.StateStreaming)
	require.Equal(t, logsv2.StateWaiting, r.h.State(idOf("web-3", "app")))

	for _, name := range []string{"web-1", "web-2", "web-3"} {
		pods.Modify(terminating(name, "node-2"))
	}
	for _, name := range []string{"web-1", "web-2", "web-3"} {
		r.shows(idOf(name, "app"), "node-2")
	}
	assert.Equal(t, logsv2.StateStreaming, r.h.State(idOf("web-1", "app")), "a reader that is open is not stopped")
	assert.Equal(t, logsv2.StateStreaming, r.h.State(idOf("web-2", "app")))
	r.kubelet.write(one, "web-1 draining")
	r.kubelet.write(two, "web-2 draining")
	assert.Equal(t, []string{"web-1 000001", "web-1 000002", "web-1 draining"}, r.deliver(idOf("web-1", "app"), 3), "its last lines are read")
	assert.Equal(t, []string{"web-2 000001", "web-2 000002", "web-2 draining"}, r.deliver(idOf("web-2", "app"), 3))

	// The containers are killed: the pods say so, and the follows of their logs end.
	pods.Modify(terminating("web-1", "node-3", exited("app", 0)))
	pods.Modify(terminating("web-2", "node-3", exited("app", 0)))
	r.shows(idOf("web-1", "app"), "node-3")
	r.shows(idOf("web-2", "app"), "node-3")
	one.current.exit()
	two.current.exit()

	r.settles(idOf("web-1", "app"), logsv2.StatePending, logsv2.StateEnded)
	r.settles(idOf("web-2", "app"), logsv2.StatePending, logsv2.StateEnded)
	assert.Equal(t, logsv2.StatePending, r.h.State(idOf("web-3", "app")), "the third source is not given a slot")
	assert.Empty(t, r.reads("web-3"), "and its container is never asked for")
	summary := r.h.Summary()
	assert.Zero(t, summary.Streaming)
	require.NotNil(t, summary.Waiting)
	assert.Zero(t, *summary.Waiting, "nothing waits for a slot: the pods that wait are deleted too")
}

func TestTheSlotsThatDyingPodsFreeGoToThePodsThatLive(t *testing.T) {
	// Scaled down from four pods to one: the two that stream are deleted, and so is the first of the two that
	// wait. The slots they free go to the pod that stays, and the one that goes is not opened.
	ready := func(minutes time.Duration) func(*corev1.Pod) { return readySince(t0.Add(minutes * time.Minute)) }
	r := newWorkloadRig(t, webPod("web-1", ready(1)), webPod("web-2", ready(2)), webPod("web-3", ready(3)), webPod("web-4", ready(4)))
	one, two := r.kubelet.container("ns", "web-1", "app"), r.kubelet.container("ns", "web-2", "app")
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-4", "app"), "web-4", 1, 2)
	r.start(resourceDeployments, "web", logtest.WithLimit(2))
	pods := r.api.watcher("pods")
	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	r.h.WaitState(idOf("web-2", "app"), logsv2.StateStreaming)
	require.Equal(t, logsv2.StateWaiting, r.h.State(idOf("web-3", "app")))
	require.Equal(t, logsv2.StateWaiting, r.h.State(idOf("web-4", "app")))

	for _, name := range []string{"web-1", "web-2", "web-3"} {
		pods.Modify(terminating(name, "node-2", exited("app", 0)))
	}
	for _, name := range []string{"web-1", "web-2", "web-3"} {
		r.shows(idOf(name, "app"), "node-2")
	}
	one.current.exit()
	two.current.exit()

	r.h.WaitState(idOf("web-4", "app"), logsv2.StateStreaming)
	assert.Equal(t, []string{"web-4 000001", "web-4 000002"}, r.deliver(idOf("web-4", "app"), 2))
	r.settles(idOf("web-1", "app"), logsv2.StatePending, logsv2.StateEnded)
	r.settles(idOf("web-2", "app"), logsv2.StatePending, logsv2.StateEnded)
	assert.Equal(t, logsv2.StatePending, r.h.State(idOf("web-3", "app")), "the pod that goes is not given a slot")
	assert.Empty(t, r.reads("web-3"), "and its container is never asked for")
}

func TestAPodThatIsBeingDeletedIsReadWhenItsOwnSessionAsksForIt(t *testing.T) {
	// The logs of a Pod are those of the pod that was asked for: a pod that is stuck terminating is where
	// one looks to see why, so it is opened, as any other.
	r := newWorkloadRig(t, webPod("web-1", deleting))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "web-1", 1, 2)

	r.start(resourcePods, "web-1")

	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	assert.Equal(t, []string{"web-1 000001", "web-1 000002"}, r.deliver(idOf("web-1", "app"), 2))
}

func TestASessionOnADeploymentNeedsOnlyItsPodsAndTheirLogs(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a-1", templateHash("a")))
	// A role that lists and watches pods and reads their logs, and nothing else: it may not read the
	// Deployment, nor list or watch its ReplicaSets.
	r.api.failGet("deployments", forbidden())
	r.api.failList("replicasets", forbidden())
	r.api.failWatch("replicasets", forbidden())
	web := map[string]any{"matchLabels": map[string]any{"app": "web"}}
	on := func(o *logsv2.CreateSessionOptions) {
		o.Origins = []logsv2.SourceOrigin{{ResourceKey: resourceDeployments, ResourceID: "web", ResourceData: workloadData("web", "uid-Deployment-web", web)}}
	}
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-a-1", "app"), "line", 1, 2)

	r.h.Start(on)
	pods := r.api.watcher("pods")

	r.h.WaitState(idOf("web-a-1", "app"), logsv2.StateStreaming)
	require.Len(t, r.deliver(idOf("web-a-1", "app"), 2), 2)
	// A rollout: the pod of the new ReplicaSet joins, by the name of its ReplicaSet.
	r.logs(webPod("web-b-1"))
	pods.Add(webPod("web-b-1", ownedBy("ReplicaSet", "web-b"), templateHash("b")))
	r.h.WaitState(idOf("web-b-1", "app"), logsv2.StateStreaming)
	assert.NotContains(t, r.api.calls(), "watch replicasets", "the ReplicaSets were never watched")
}
