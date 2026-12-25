package logs

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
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
			assert.LessOrEqual(t, r.podGets()-gets, 3+tc.lag, "a restart costs a few reads of the Pod")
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

// Without the right to get pods nothing tells whose log the name stands for: the stream is opened again as before, and says of a gap.
func TestWithoutGetPodsAStreamIsResumedAndSaysThatLinesMayBeMissing(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	id := idOf("web-1", "app")
	r.api.mu.Lock()
	r.api.getErr["pods"] = apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "web-1", nil)
	r.api.mu.Unlock()
	r.start(resourceDeployments, "web")
	r.api.watcher("pods")
	require.Len(t, r.h.FlushLines(id, 2), 2)

	first := c.current
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	first.end()

	r.advances("the stream to be opened again", func() bool { return len(r.h.Texts(id)) >= 5 })
	assert.Contains(t, strings.Join(r.h.Texts(id), "\n"), "some lines may be missing")
}

// A container that wrote nothing is still one that restarted: it is said once, and the new one's lines come once.
func TestARestartOfAContainerThatWroteNothingIsSaidOnce(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.advances("the stream to be open", func() bool { return len(r.reads("web-1")) == 1 })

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
