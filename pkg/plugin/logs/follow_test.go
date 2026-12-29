package logs

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// The tests wait for nothing between two reads of a Pod: what a read says is what the fake cluster holds when it is read.
func init() { followWaits = make([]time.Duration, len(followWaits)) }

// podGets counts the GETs of pods that the API server answered.
func (r *workloadRig) podGets() (n int) {
	for _, call := range r.api.calls() {
		if call == "get pods" {
			n++
		}
	}
	return n
}

// holdPodGets holds every GET of a pod until the returned func is called: what the cluster does in between is done before the plugin learns of anything.
func (a *fakeAPI) holdPodGets() func() {
	gate := make(chan struct{})
	a.mu.Lock()
	a.podGate = gate
	a.mu.Unlock()
	return func() {
		a.mu.Lock()
		a.podGate = nil
		a.mu.Unlock()
		close(gate)
	}
}

// A followed container that is restarted, in each order in which the plugin can learn of it: every line of the old container, one marker with the reason,
// and the new container from its first line, each once.
func TestARestartedContainerIsReadToItsEndAndThenTheNewOneFromItsStart(t *testing.T) {
	restart := func() *corev1.Pod { return webPod("web-1", restarted("app", 2, "OOMKilled", 137)) }
	old := []string{"first 000001", "first 000002"}
	whole := []string{"first 000001", "first 000002", "first 000003", "first 000004"}
	const marker = "restarted: OOMKilled (exit code 137)"
	tail := []string{marker, "second 000001", "second 000002"}

	for _, tc := range []struct {
		name string
		// cut ends the old container's stream before it wrote its last lines; lag is how many GETs still name it as running.
		cut       bool
		watchLags bool
		lag       int
	}{
		{name: "it exits and the watch tells first"},
		{name: "it exits and the watch lags", watchLags: true},
		{name: "it exits, the watch lags and the status is not posted yet", watchLags: true, lag: 2},
		{name: "its stream is cut, it restarts and the watch tells before the log is read again", cut: true},
		{name: "its stream is cut, it restarts and the watch lags", cut: true, watchLags: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 2)
			id := idOf("web-1", "app")
			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			require.Len(t, r.flushLines(id, 2), 2)

			// Counted before the GETs are held: a held one holds the fake that records them.
			gets := r.podGets()
			release := r.api.holdPodGets()
			first := c.current
			if tc.cut {
				first.end()
				r.kubelet.writeNumbered(c, "first", 3, 2)
			}
			r.kubelet.rotate(c)
			r.kubelet.writeNumbered(c, "second", 1, 2)
			r.api.mu.Lock()
			r.api.stale, r.api.staleGets = webPod("web-1"), tc.lag
			r.api.mu.Unlock()
			r.api.setPods(restart())
			// The session is told before the clock moves on. One that was not would open the old container again, which asks the Pod once more: a read that the
			// watch's lag costs and not the restart.
			tell := func() {
				pods.Modify(webPod("web-1", restarted("app", 2, "OOMKilled", 137), scheduled("node-b")))
				r.shows(id, "node-b")
			}
			if !tc.watchLags {
				tell()
			}
			if !tc.cut {
				first.end()
			}
			release()
			if tc.watchLags {
				r.advances("the old container to be read", func() bool { return len(r.reads("web-1")) > 1 })
				tell()
			}

			want := append(append([]string{}, old...), tail...)
			if tc.cut {
				want = append(append([]string{}, whole...), tail...)
			}
			r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= len(want) })
			r.h.Advance(time.Minute)
			got := r.h.Texts(id)
			require.Len(t, got, len(want), "%q", got)
			for i := range want {
				assert.Contains(t, got[i], want[i])
			}
			// None where the watch has told of it by then; else one, and one more for each read that still names it as running.
			assert.LessOrEqual(t, r.podGets()-gets, 1+tc.lag, "a restart costs few reads of the Pod")
		})
	}
}

// The first opening of a container that the watch still names, and another stands under its name by now.
func TestAContainerThatIsReplacedBeforeItsFirstOpeningIsReadFromThePreviousLog(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	next := webPod("web-1", restarted("app", 2, "OOMKilled", 137))
	// The list of the pods has the old container; a GET has the new one.
	r.api.mu.Lock()
	r.api.stale, r.api.staleGets = next, 100
	r.api.mu.Unlock()
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)
	pods.Modify(next)

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 5 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 5, "%q", got)
	for i, want := range []string{"first 000001", "first 000002", "restarted: OOMKilled", "second 000001", "second 000002"} {
		assert.Contains(t, got[i], want)
	}
}

// Restarted twice before it was read again: the previous log is of a container in between, and the rest of the first one is gone.
func TestTheRestOfAContainerThatCannotBeReadIsSaidToBeLost(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)

	release := r.api.holdPodGets()
	first := c.current
	first.end()
	r.kubelet.writeNumbered(c, "first", 3, 2)
	r.kubelet.rotate(c)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "third", 1, 1)
	// The session has the new container before the clock moves. One that had not would open the old one again, which says the gap again.
	pods.Modify(webPod("web-1", restarted("app", 3, "Error", 1), scheduled("node-b")))
	r.shows(id, "node-b")
	release()

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 5 })
	got := r.h.Texts(id)
	require.Len(t, got, 5, "%q", got)
	assert.Contains(t, got[2], "some lines may be missing")
	assert.Contains(t, got[3], "restarted: Error (exit code 1)")
	assert.Contains(t, got[4], "third 000001")
}

// Without the right to get pods, what stands under the name is told by the pod watch and by the previous log.
func TestWithoutGetPodsTheRestOfARestartedContainerIsStillRead(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	id := idOf("web-1", "app")
	r.api.mu.Lock()
	r.api.getErr["pods"] = apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "web-1", nil)
	r.api.mu.Unlock()
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)

	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	first.end()
	r.advances("the stream to be opened again", func() bool { return len(r.reads("web-1")) > 1 })
	pods.Modify(webPod("web-1", restarted("app", 2, "OOMKilled", 137)))

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 5 })
	got := strings.Join(r.h.Texts(id), "\n")
	assert.NotContains(t, got, "may be missing")
	assert.Equal(t, 1, strings.Count(got, "second 000001"), "%s", got)
}

// A container that wrote nothing is still one that restarted: it is said once, and the new one's lines come once.
func TestARestartOfAContainerThatWroteNothingIsSaidOnce(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	// Streaming: the kubelet has the follower, which the end of the log below ends.
	r.h.WaitState(id, logsv2.StateStreaming)

	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	next := webPod("web-1", restarted("app", 2, "OOMKilled", 137))
	r.api.setPods(next)
	first.end()
	r.advances("the old container to be read", func() bool { return len(r.reads("web-1")) > 1 })
	pods.Modify(next)

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 3 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 3, "%q", got)
	assert.Contains(t, got[0], "restarted: OOMKilled")
}

// A line longer than the buffer it is read with is cut off by a failing connection: it is read again whole, and nothing is joined to it.
func TestAStreamCutInsideALongLineReadsThatLineAgain(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	long := "long " + strings.Repeat("x", 3*lineBuffer/2)
	r.kubelet.write(c, "first 000001", long, "first 000003")
	lines, _, _, _ := c.current.open(false)
	stamped := func(i int) string { return lines[i].at.UTC().Format(kubeletTimeFormat) + " " + lines[i].text + "\n" }
	r.kubelet.mu.Lock()
	c.serve = func(w http.ResponseWriter, _ *http.Request) {
		r.kubelet.mu.Lock()
		c.serve = nil
		r.kubelet.mu.Unlock()
		_, _ = w.Write([]byte(stamped(0) + stamped(1)[:lineBuffer+100]))
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}
	r.kubelet.mu.Unlock()
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web")

	r.advances("the lines", func() bool { return len(r.h.Texts(id)) >= 3 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 3)
	assert.Equal(t, "first 000001", got[0])
	assert.True(t, got[1] == long, "the long line is whole and once: %d of %d bytes", len(got[1]), len(long))
	assert.Equal(t, "first 000003", got[2])
}

// The logs are away for a long while, the watch is not, and the container restarts meanwhile: the stream that followed it still reads what is left of it.
func TestTheRestOfAContainerIsReadHoweverLongItsLogsAreAway(t *testing.T) {
	for _, gone := range []bool{false, true} {
		t.Run(fmt.Sprintf("restarted twice: %t", gone), func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 2)
			id := idOf("web-1", "app")
			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			require.Len(t, r.flushLines(id, 2), 2)

			r.kubelet.mu.Lock()
			c.status = http.StatusInternalServerError
			r.kubelet.mu.Unlock()
			c.current.end()
			r.advances("the log to be tried often", func() bool { return len(r.reads("web-1")) > 20 })
			r.kubelet.writeNumbered(c, "first", 3, 2)
			r.kubelet.rotate(c)
			restarts, want := 2, []string{"first 000001", "first 000002", "the log cannot be reached", "first 000003", "first 000004", "restarted: OOMKilled", "second 000001", "second 000002"}
			if gone {
				r.kubelet.rotate(c)
				restarts, want = 3, []string{"first 000001", "first 000002", "the log cannot be reached", "some lines may be missing", "restarted: OOMKilled", "second 000001", "second 000002"}
			}
			r.kubelet.writeNumbered(c, "second", 1, 2)
			next := webPod("web-1", restarted("app", restarts, "OOMKilled", 137), scheduled("node-b"))
			r.api.setPods(next)
			pods.Modify(next)
			// The session has the new container before the clock moves. One that had not would open the old one again, which says the gap again.
			r.shows(id, "node-b")
			// Restarted twice, there is nothing left to read, which the status alone says. It is waited for with the logs still away: a log asked for on the word of
			// an older status, past a container that wrote nothing, cannot be told from the old one's.
			if gone {
				r.advances("the gap to be said", func() bool {
					return slices.ContainsFunc(r.h.Texts(id), func(line string) bool { return strings.Contains(line, "may be missing") })
				})
			}
			r.kubelet.mu.Lock()
			c.status = 0
			r.kubelet.mu.Unlock()

			r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= len(want) })
			r.h.Advance(time.Minute)
			got := r.h.Texts(id)
			require.Len(t, got, len(want), "%q", got)
			for i := range want {
				assert.Contains(t, got[i], want[i])
			}
		})
	}
}

// logsAway has every request for the container's log refused until the returned func is called.
func (r *kindRig) logsAway(c *fakeContainer) func() {
	set := func(status int) {
		r.kubelet.mu.Lock()
		defer r.kubelet.mu.Unlock()
		c.status = status
	}
	set(http.StatusInternalServerError)
	return func() { set(0) }
}

// readsAll reads a stream to its end, in the background.
func readsAll(stream io.ReadCloser) <-chan string {
	read := make(chan string, 1)
	go func() {
		body, _ := io.ReadAll(stream)
		read <- string(body)
		_ = stream.Close()
	}()
	return read
}

// What one stream has not read is nothing to another: two follows of one container each read its rest.
func TestTwoFollowsOfOneContainerEachReadItsRest(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.setPod(testPod("web-1"))
	one, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	two, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)

	back := r.logsAway(c)
	c.current.end()
	first, second := readsAll(one), readsAll(two)
	require.Eventually(t, func() bool { return len(r.kubelet.Requests()) > 3 }, mustHappen, time.Millisecond)
	r.kubelet.writeNumbered(c, "first", 3, 2)
	r.kubelet.rotate(c)
	r.kubelet.setPod(testPod("web-1", restarted("app", 2, "OOMKilled", 137)))
	back()

	for _, got := range []string{<-first, <-second} {
		assert.Contains(t, got, "first 000004")
		assert.NotContains(t, got, "may be missing")
	}
}

// A stream that is closed takes what it had not read with it: the next one of the name begins with its own container.
func TestAFollowThatWasClosedLeavesNothingToTheNext(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.setPod(testPod("web-1"))
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	back := r.logsAway(c)
	c.current.end()
	read := readsAll(stream)
	require.Eventually(t, func() bool { return len(r.kubelet.Requests()) > 1 }, mustHappen, time.Millisecond)
	require.NoError(t, stream.Close())
	<-read
	r.kubelet.writeNumbered(c, "first", 3, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	r.kubelet.setPod(testPod("web-1", restarted("app", 2, "OOMKilled", 137)))
	back()

	next, err := r.open(r.request("web-1", "app", func(req *logsv2.OpenRequest) { req.Source.Instance = containerID("web-1", "app", 2) }))
	require.NoError(t, err)
	c.current.exit()
	body, _ := io.ReadAll(next)
	require.NoError(t, next.Close())

	assert.NotContains(t, string(body), "first ")
	assert.NotContains(t, string(body), "may be missing")
	assert.Contains(t, string(body), "second 000002")
}

// A Pod that is deleted, and another made under its name, is no restart: the log of the first was read to its end, and has no gap.
func TestAPodThatIsDeletedAndMadeAgainLeavesNoGap(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.setPod(testPod("web-1"))
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)

	again := testPod("web-1", restarted("app", 2, "Error", 1))
	again.UID = "uid-web-1-again"
	again.Status.ContainerStatuses[0].LastTerminationState = corev1.ContainerState{}
	r.kubelet.setPod(again)
	c.current.exit()
	body, err := io.ReadAll(stream)
	require.NoError(t, stream.Close())

	require.NoError(t, err, "the end of the log is the end of the source")
	assert.Contains(t, string(body), "first 000002")
	assert.NotContains(t, string(body), "may be missing")
}

// linesOf reads the lines of a stream as they come, without their times.
func linesOf(stream io.Reader) <-chan string {
	lines := make(chan string, 100)
	go func() {
		defer close(lines)
		scanner := bufio.NewScanner(stream)
		for scanner.Scan() {
			text := scanner.Text()
			if _, timed := lineTime(scanner.Bytes()); timed {
				_, text, _ = strings.Cut(text, " ")
			}
			lines <- text
		}
	}()
	return lines
}

func nextLine(t *testing.T, lines <-chan string) string {
	t.Helper()
	select {
	case line := <-lines:
		return line
	case <-time.After(mustHappen):
		require.FailNow(t, "no line came")
		return ""
	}
}

// While a log cannot be reached the stream says so, once however often it is tried, and says that it is reached again only where no line of the log does.
func TestALogThatCannotBeReachedIsSaidOnce(t *testing.T) {
	for _, missed := range []bool{false, true} {
		t.Run(fmt.Sprintf("lines were written meanwhile: %t", missed), func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 1)
			r.kubelet.setPod(testPod("web-1"))
			stream, err := r.open(r.request("web-1", "app"))
			require.NoError(t, err)
			defer func() { _ = stream.Close() }()
			lines := linesOf(stream)
			assert.Equal(t, "first 000001", nextLine(t, lines))

			back := r.logsAway(c)
			c.current.end()
			assert.Equal(t, "--- the log cannot be reached; trying again ---", nextLine(t, lines))
			require.Eventually(t, func() bool { return len(r.kubelet.Requests()) > 20 }, mustHappen, time.Millisecond)
			if missed {
				r.kubelet.writeNumbered(c, "first", 2, 1)
				back()
			} else {
				back()
				assert.Equal(t, "--- reached again ---", nextLine(t, lines))
				// However long it was away, the next stream that ends is read on like the first.
				c.current.end()
				r.kubelet.writeNumbered(c, "first", 2, 1)
			}
			assert.Equal(t, "first 000002", nextLine(t, lines))
		})
	}
}

// A cut that the first retry heals says nothing.
func TestACutThatTheFirstRetryHealsSaysNothing(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 1)
	r.kubelet.setPod(testPod("web-1"))
	// The read at once after the cut is refused, and the one after a wait is not.
	r.kubelet.setOnRequest(func(ordinal int, _ url.Values) {
		r.kubelet.mu.Lock()
		defer r.kubelet.mu.Unlock()
		c.status = 0
		if ordinal == 2 {
			c.status = http.StatusInternalServerError
		}
	})
	written := c.current.lines[0]
	cut := make(chan struct{})
	c.serve = func(w http.ResponseWriter, _ *http.Request) {
		r.kubelet.mu.Lock()
		c.serve = nil
		r.kubelet.mu.Unlock()
		_, _ = w.Write([]byte(written.at.UTC().Format(kubeletTimeFormat) + " " + written.text + "\n"))
		w.(http.Flusher).Flush()
		<-cut
		panic(http.ErrAbortHandler)
	}
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	defer func() { _ = stream.Close() }()
	lines := linesOf(stream)
	assert.Equal(t, "first 000001", nextLine(t, lines))

	close(cut)
	require.Eventually(t, func() bool { return len(r.kubelet.Requests()) > 2 }, mustHappen, time.Millisecond)
	r.kubelet.writeNumbered(c, "first", 2, 1)

	assert.Equal(t, "first 000002", nextLine(t, lines))
}

// A right to the log that is taken away ends the source with the reason, and the log is not asked for again.
func TestALogThatMayNoLongerBeReadEndsWithTheReason(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 1)
	r.kubelet.setPod(testPod("web-1"))
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	r.kubelet.mu.Lock()
	c.status = http.StatusForbidden
	r.kubelet.mu.Unlock()
	c.current.end()

	body, err := io.ReadAll(stream)
	require.NoError(t, stream.Close())

	assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	assert.Contains(t, string(body), "may be missing")
	assert.NotContains(t, string(body), "trying again")
	assert.Len(t, r.kubelet.Requests(), 2)
}

// The follows that one outage cut off do not all try again at the same moment: each wait is the one the jitter makes of it.
func TestTheWaitsOfAFollowAreSpreadByTheJitter(t *testing.T) {
	r := newKindRig(t)
	spread := make(chan time.Duration, 100)
	r.kind.jitter = func(d time.Duration) time.Duration {
		spread <- d
		return 7 * time.Second
	}
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 1)
	r.kubelet.setPod(testPod("web-1"))
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	read := readsAll(stream)
	gets := len(r.kubelet.Gets())
	c.current.end()

	waitCtx, cancel := context.WithTimeout(t.Context(), mustHappen)
	defer cancel()
	require.NoError(t, r.clock.WaitForTimers(waitCtx, 1), "the follow waits")
	r.clock.Advance(7*time.Second - time.Millisecond)
	assert.Equal(t, 1, r.clock.PendingTimers(), "the wait is the jitter's")
	assert.Len(t, r.kubelet.Gets(), gets)
	r.clock.Advance(time.Millisecond)

	require.Eventually(t, func() bool { return len(r.kubelet.Gets()) == gets+1 }, mustHappen, time.Millisecond)
	require.NoError(t, r.clock.WaitForTimers(waitCtx, 1), "the follow waits again")
	assert.Len(t, spread, 2, "each wait is spread")
	require.NoError(t, stream.Close())
	<-read
}

// A line of the stream's own carries no time that the SDK would look for in the log when it takes the source up again. A stream that was taken up and has read
// nothing past its point is the exception: the SDK cuts it at a line with no time.
func TestALineOfTheStreamsOwnHasNoTimeThatIsNotInTheLog(t *testing.T) {
	point := time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)
	for _, resumed := range []bool{false, true} {
		t.Run(fmt.Sprintf("taken up: %t", resumed), func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.setPod(testPod("web-1"))
			stream, err := r.open(r.request("web-1", "app", func(req *logsv2.OpenRequest) {
				if resumed {
					req.Resume = &logsv2.Resume{After: point, SkipAt: 1}
				}
			}))
			require.NoError(t, err)
			defer func() { _ = stream.Close() }()
			r.kubelet.mu.Lock()
			c.status = http.StatusForbidden
			r.kubelet.mu.Unlock()
			c.current.end()

			body, _ := io.ReadAll(stream)

			want := lostText + "\n"
			if resumed {
				want = "2026-11-22T10:00:00.000001Z " + want
			}
			assert.Equal(t, want, string(body))
		})
	}
}

// A container that writes more than is read again while its log is cut off, and crashes: nothing is held back from what the reread gives, so the reason of the
// crash, its last line, is shown although the status tells of the restart as soon as the log has been asked for.
func TestTheLastLinesBeforeACrashAreShownAfterACutInAFlood(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.setPod(testPod("web-1"))
	stream, err := r.open(r.request("web-1", "app"))
	require.NoError(t, err)
	defer func() { _ = stream.Close() }()
	lines := linesOf(stream)
	assert.Equal(t, "first 000001", nextLine(t, lines))
	assert.Equal(t, "first 000002", nextLine(t, lines))
	// While the stream is cut the container writes more than a reread gives, then why it crashes; the status tells of the restart once the log was asked for.
	var flooded atomic.Bool
	r.kubelet.setOnRequest(func(int, url.Values) {
		if flooded.CompareAndSwap(false, true) {
			r.kubelet.writeNumbered(c, "flood", 1, siglogs.ResumeMaxLines+10)
			r.kubelet.write(c, "panic: the reason of the crash")
			r.kubelet.setPod(testPod("web-1", restarted("app", 2, "Error", 2)))
		}
	})
	c.current.end()

	assert.Equal(t, lostText, nextLine(t, lines))
	for line := nextLine(t, lines); line != "panic: the reason of the crash"; line = nextLine(t, lines) {
		require.NotEmpty(t, line, "the stream ended without the reason of the crash")
		require.NotContains(t, line, "may be missing")
	}
}

// Restarted twice while the status lags, with a middle container that wrote nothing, the log under the name passes every look at it and the newest container's
// lines are read as the old one's. Once the status tells, the stream says the gap and ends at the next line: what was shown stays, and the source restarts.
func TestAStreamThatReadsALaterContainerEndsOnceTheStatusTells(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)

	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	first.end()
	require.Len(t, r.flushLines(id, 5), 5)

	next := webPod("web-1", restarted("app", 3, "OOMKilled", 137))
	next.Status.ContainerStatuses[0].LastTerminationState.Terminated.FinishedAt = metav1.NewTime(time.Date(2026, 11, 22, 9, 59, 58, 0, time.UTC))
	r.api.setPods(next)
	pods.Modify(next)
	// The watch is taken in by and by: the container writes on until the stream has heard of it.
	n := 2
	r.advances("the source to restart", func() bool {
		n++
		r.kubelet.writeNumbered(c, "second", n, 1)
		return slices.ContainsFunc(r.h.Texts(id), func(line string) bool { return strings.Contains(line, "restarted") })
	})
	r.advances("the new container to be read from its start", func() bool {
		got := r.h.Texts(id)
		return len(got) > 0 && strings.Contains(got[len(got)-1], fmt.Sprintf("second %06d", n))
	})

	got := r.h.Texts(id)
	restart := slices.IndexFunc(got, func(line string) bool { return strings.Contains(line, "restarted: OOMKilled") })
	require.Greater(t, restart, 5, "%q", got)
	// What was shown stays, the gap is said after it, and the source restarts and reads the new container from its first line.
	for i, want := range []string{"first 000001", "first 000002", "may be missing", "second 000001", "second 000002"} {
		assert.Contains(t, got[i], want)
	}
	assert.Contains(t, got[restart-1], "may be missing")
	assert.Equal(t, []string{"second 000001", "second 000002"}, got[restart+1:restart+3])
}

// A read of a Pod that began before a stream ended says nothing of that end, and is not shared with it.
func TestAReadOfAPodIsSharedOnlyWithThoseWhoAskedBeforeItBegan(t *testing.T) {
	var reads podReads
	older, newer := testPod("web-1"), testPod("web-1")
	early := reads.mark()
	begun, finish := make(chan struct{}), make(chan struct{})
	first := make(chan *corev1.Pod, 1)
	go func() {
		pod, _ := reads.get("p", early, func() (*corev1.Pod, error) {
			close(begun)
			<-finish
			return older, nil
		})
		first <- pod
	}()
	<-begun
	late := reads.mark()

	own, err := reads.get("p", late, func() (*corev1.Pod, error) { return newer, nil })
	require.NoError(t, err)
	assert.Same(t, newer, own, "asked after the other read began: it is read for itself")
	close(finish)
	assert.Same(t, older, <-first)
}

// The last words before a crash have no line feed, and they are the ones a person looks for.
func TestTheLastLineOfAContainerWithNoLineFeedIsShown(t *testing.T) {
	for _, watchLags := range []bool{false, true} {
		t.Run(fmt.Sprintf("the watch lags: %t", watchLags), func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 1)
			id := idOf("web-1", "app")
			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			require.Len(t, r.flushLines(id, 1), 1)

			first := c.current
			first.writePartial("panic: the last words")
			r.kubelet.rotate(c)
			r.kubelet.writeNumbered(c, "second", 1, 1)
			next := webPod("web-1", restarted("app", 2, "Error", 1))
			r.api.setPods(next)
			if !watchLags {
				pods.Modify(next)
			}
			first.end()
			if watchLags {
				r.advances("the old container to be read", func() bool { return len(r.reads("web-1")) > 1 })
				pods.Modify(next)
			}

			r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 4 })
			got := r.h.Texts(id)
			require.Len(t, got, 4, "%q", got)
			assert.Equal(t, "panic: the last words", got[1])
			assert.Contains(t, got[2], "restarted: Error")
		})
	}
}

// The status of the Pod, by a GET as by the watch, still names the first container when its log is first opened, and the kubelet serves the next one's.
func TestAContainerReplacedBeforeTheStatusSaysSoIsReadFromThePreviousLog(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)
	pods.Modify(webPod("web-1", restarted("app", 2, "OOMKilled", 137)))

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 5 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 5, "%q", got)
	for i, want := range []string{"first 000001", "first 000002", "restarted: OOMKilled", "second 000001", "second 000002"} {
		assert.Contains(t, got[i], want)
	}
	assert.Zero(t, r.podGets(), "the previous log told it: no Pod was read")
}

// The SDK opens an instance again after its stream ended and before the pod watch has told of the next: the log under the name is the next container's by then, and
// the old one, which wrote nothing, left nothing in the previous log to tell by. The next container is not read as the old one.
func TestAContainerThatWroteNothingIsNotFollowedIntoTheNextOneWhileTheWatchLags(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.h.WaitState(id, logsv2.StateStreaming)
	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	next := webPod("web-1", restarted("app", 2, "OOMKilled", 137))
	r.api.setPods(next)
	first.end()
	// The old log is followed, its end is followed by a read of the previous log, and then the old instance is opened again, a third read: the watch has said nothing.
	r.advances("the old instance to be opened again", func() bool {
		return len(r.reads("web-1")) >= 3 && (len(r.h.Texts(id)) >= 2 || r.h.State(id) == logsv2.StateReconnecting)
	})
	pods.Modify(next)

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 3 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 3, "%q", got)
	assert.Contains(t, got[0], "restarted: OOMKilled")
	assert.Contains(t, got[1], "second 000001")
}

// The Pod is read before the kubelet has named the next container: it names the old one, which does not run. The log under the name is the next one's by then,
// and a container whose stream has ended and that does not run has no more to give: it is not followed by its name again.
func TestAnEndedContainerThatDoesNotRunIsNotFollowedByItsNameAgain(t *testing.T) {
	for _, silent := range []bool{false, true} {
		t.Run(fmt.Sprintf("it wrote nothing: %t", silent), func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			id := idOf("web-1", "app")
			var want []string
			if !silent {
				want = r.kubelet.writeNumbered(c, "first", 1, 2)
			}
			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			r.h.WaitState(id, logsv2.StateStreaming)
			require.Len(t, r.flushLines(id, len(want)), len(want))

			first := c.current
			r.kubelet.rotate(c)
			r.kubelet.writeNumbered(c, "second", 1, 2)
			r.api.setPods(webPod("web-1", crashLooping("app", "OOMKilled", 137)))
			gets := r.podGets()
			first.end()
			// The follow asks, and the opening that the SDK then makes asks again.
			r.advances("the old container to be asked about again", func() bool {
				return r.podGets() >= gets+2 && r.h.State(id) == logsv2.StateReconnecting || strings.Contains(strings.Join(r.h.Texts(id), "\n"), "second")
			})
			assert.NotContains(t, strings.Join(r.h.Texts(id), "\n"), "second", "the next container is not told as the old one")

			next := webPod("web-1", restarted("app", 2, "OOMKilled", 137))
			r.api.setPods(next)
			pods.Modify(next)
			want = append(want, "restarted: OOMKilled", "second 000001", "second 000002")
			r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= len(want) })
			r.h.Advance(time.Minute)
			got := r.h.Texts(id)
			require.Len(t, got, len(want), "%q", got)
			for i := range want {
				assert.Contains(t, got[i], want[i])
			}
		})
	}
}

// Two restarts while nothing told of the first: a run whose lines nobody read, which one line says.
func TestARunThatNobodyReadIsSaidToBeMissing(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.h.WaitState(id, logsv2.StateStreaming)

	// The first run is over and read: its Pod says that it does not run.
	r.api.setPods(webPod("web-1", crashLooping("app", "Error", 1)))
	c.current.end()
	r.h.WaitState(id, logsv2.StateReconnecting)

	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "third", 1, 1)
	next := webPod("web-1", restarted("app", 3, "Error", 1))
	r.api.setPods(next)
	pods.Modify(next)

	r.advances("the newest container to be read", func() bool { return strings.Contains(strings.Join(r.h.Texts(id), "\n"), "third 000001") })
	got := strings.Join(r.h.Texts(id), "\n")
	assert.Equal(t, 1, strings.Count(got, "some lines may be missing"), "%s", got)
}

// Without the right to get pods, what the pod watch told is what says that a container whose stream has ended does not run: its name is not followed then either.
func TestWithoutGetPodsAnEndedContainerThatDoesNotRunIsNotFollowedByItsNameAgain(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	id := idOf("web-1", "app")
	r.api.mu.Lock()
	r.api.getErr["pods"] = apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "web-1", nil)
	r.api.mu.Unlock()
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.h.WaitState(id, logsv2.StateStreaming)

	// The watch tells that the container, which wrote nothing, is over and waits to be started again; the kubelet then serves the next one's log.
	pods.Modify(webPod("web-1", crashLooping("app", "OOMKilled", 137)))
	r.h.WaitUntil("the source to wait", func() bool { return r.h.Source(id).Labels["waiting"] == "CrashLoopBackOff" })
	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	first.end()
	reads := len(r.reads("web-1"))
	r.advances("the old container to be opened again", func() bool {
		return r.h.State(id) == logsv2.StateReconnecting && len(r.reads("web-1")) > reads+1 || strings.Contains(strings.Join(r.h.Texts(id), "\n"), "second")
	})
	assert.NotContains(t, strings.Join(r.h.Texts(id), "\n"), "second", "the next container is not told as the old one")

	pods.Modify(webPod("web-1", restarted("app", 2, "OOMKilled", 137)))
	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 3 })
	r.h.Advance(time.Minute)
	got := r.h.Texts(id)
	require.Len(t, got, 3, "%q", got)
	assert.Contains(t, got[0], "restarted: OOMKilled")
}
