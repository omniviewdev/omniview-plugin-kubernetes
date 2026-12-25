package logs

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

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
			require.Len(t, r.h.FlushLines(id, 2), 2)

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
			if !tc.watchLags {
				pods.Modify(restart())
			}
			if !tc.cut {
				first.end()
			}
			release()
			if tc.watchLags {
				r.advances("the old container to be read", func() bool { return len(r.reads("web-1")) > 1 })
				pods.Modify(restart())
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
	require.Len(t, r.h.FlushLines(id, 2), 2)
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
	require.Len(t, r.h.FlushLines(id, 2), 2)

	release := r.api.holdPodGets()
	first := c.current
	first.end()
	r.kubelet.writeNumbered(c, "first", 3, 2)
	r.kubelet.rotate(c)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "third", 1, 1)
	pods.Modify(webPod("web-1", restarted("app", 3, "Error", 1)))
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
	require.Len(t, r.h.FlushLines(id, 2), 2)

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

// The logs are away for longer than they are tried, the watch is not, and the container restarts meanwhile.
func TestTheRestOfAContainerThatWasGivenUpOnIsReadAheadOfItsSuccessor(t *testing.T) {
	for _, gone := range []bool{false, true} {
		t.Run(fmt.Sprintf("the previous log is another's: %t", gone), func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "first", 1, 2)
			id := idOf("web-1", "app")
			r.start(resourceDeployments, "web")
			pods := r.api.watcher("pods")
			require.Len(t, r.h.FlushLines(id, 2), 2)

			r.kubelet.mu.Lock()
			c.status = http.StatusInternalServerError
			r.kubelet.mu.Unlock()
			c.current.end()
			r.h.WaitState(id, logsv2.StateReconnecting)
			r.kubelet.writeNumbered(c, "first", 3, 2)
			r.kubelet.rotate(c)
			if gone {
				r.kubelet.rotate(c)
			}
			r.kubelet.writeNumbered(c, "second", 1, 2)
			r.kubelet.mu.Lock()
			c.status = 0
			r.kubelet.mu.Unlock()
			restarts := 2
			if gone {
				restarts = 3
			}
			pods.Modify(webPod("web-1", restarted("app", restarts, "OOMKilled", 137)))

			want := []string{"first 000001", "first 000002", "restarted: OOMKilled", "first 000003", "first 000004", "above: the end of the previous container's log", "second 000001", "second 000002"}
			if gone {
				want = []string{"first 000001", "first 000002", "restarted: OOMKilled", "some lines may be missing", "second 000001", "second 000002"}
			}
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
			require.Len(t, r.h.FlushLines(id, 1), 1)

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
	require.Len(t, r.h.FlushLines(id, 2), 2)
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
