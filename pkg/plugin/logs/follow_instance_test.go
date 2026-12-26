package logs

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// A stream is of one container. What a later one wrote is never shown as the old one's, the gap is said once, and the restart is said where the session
// learns of it, however late that is.

// followedWeb is a followed container of web-1 that has shown two lines.
func followedWeb(t *testing.T) (*workloadRig, *fakeContainer, *fakeWatch, string) {
	t.Helper()
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	require.Len(t, r.flushLines(id, 2), 2)
	return r, c, pods, id
}

// replacedTwice gives the name to a container that wrote two lines and ended, and then to another.
func (r *workloadRig) replacedTwice(c *fakeContainer) {
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "middle", 1, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "third", 1, 1)
}

// saysOnlyTheGap moves the clock until the old container is done with, or has shown more than the lines that end with the gap, which it must not.
func (r *workloadRig) saysOnlyTheGap(id string, lines int) {
	r.t.Helper()
	r.advances("the old container to be done with", func() bool {
		got := r.h.Texts(id)
		later := slices.ContainsFunc(got, func(line string) bool { return strings.Contains(line, "third") })
		return later || len(got) > lines || len(got) == lines && r.h.State(id) == logsv2.StateEnded
	})
	got := r.h.Texts(id)
	require.Len(r.t, got, lines, "%q", got)
	assert.Contains(r.t, got[lines-1], "the end of this container's log could not be read")
}

// restartsWithTheThird moves the clock until the new container is read: after the lines shown come the restart and the new container's line.
func (r *workloadRig) restartsWithTheThird(id string, lines int) {
	r.t.Helper()
	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= lines+2 })
	got := r.h.Texts(id)
	require.Len(r.t, got, lines+2, "%q", got)
	assert.Contains(r.t, got[lines], "restarted: Error (exit code 1)")
	assert.Contains(r.t, got[lines+1], "third 000001")
}

// The API server has the restart before the pod watch has told of it: the read of the Pod tells.
func TestNothingOfALaterContainerIsShownBeforeTheWatchTellsOfIt(t *testing.T) {
	r, c, pods, id := followedWeb(t)
	first := c.current
	r.replacedTwice(c)
	next := webPod("web-1", restarted("app", 3, "Error", 1))
	pods.api.holds(next, false)
	first.end()

	r.saysOnlyTheGap(id, 3)
	pods.Modify(next)
	r.restartsWithTheThird(id, 3)
}

// A stream that the session opens again, while the watch still names the old container as running, asks the Pod first.
func TestAStreamThatIsOpenedAgainAsksWhichContainerHasTheName(t *testing.T) {
	r, c, pods, id := followedWeb(t)
	// Every stream ends at once and brings nothing new: the follow gives up, and the session opens the source again.
	c.current.exit()
	r.h.WaitState(id, logsv2.StateReconnecting)
	r.replacedTwice(c)
	next := webPod("web-1", restarted("app", 3, "Error", 1))
	pods.api.holds(next, false)

	// The stream that is opened again says the gap itself, after the SDK's own two lines of a stream that resumes.
	r.saysOnlyTheGap(id, 5)
	pods.Modify(next)
	r.restartsWithTheThird(id, 5)
}

// The plugin has the restart before the session has been given it.
func TestTheGapIsSaidOnceWhileTheSessionHasNotHeardOfTheRestart(t *testing.T) {
	r, c, pods, id := followedWeb(t)
	release := r.holdChanges()
	defer release()
	first := c.current
	r.replacedTwice(c)
	pods.Modify(webPod("web-1", restarted("app", 3, "Error", 1)))
	first.end()

	r.saysOnlyTheGap(id, 3)
	release()
	r.restartsWithTheThird(id, 3)
}

// A stream that is cut after the watch has told that its container exited is not explained by that: two more containers may have had the name since.
func TestAStreamThatIsCutAfterItsContainerExitedAsksWhichContainerHasTheName(t *testing.T) {
	r, c, pods, id := followedWeb(t)
	pods.Modify(webPod("web-1", crashLooping("app", "Error", 1), scheduled("node-b")))
	r.shows(id, "node-b")
	r.replacedTwice(c)
	next := webPod("web-1", restarted("app", 3, "Error", 1))
	pods.api.holds(next, false)
	r.kubelet.server.CloseClientConnections()

	r.saysOnlyTheGap(id, 3)
	pods.Modify(next)
	r.restartsWithTheThird(id, 3)
}

// The watch is late and still says that the old container exited, and the log of the one before the new one is gone, as it is once a newer container has
// ended: only the Pod can say whose lines the name stands for.
func TestAStreamOfAnExitedContainerAsksThePodWhoHasTheName(t *testing.T) {
	r, c, pods, id := followedWeb(t)
	pods.Modify(webPod("web-1", crashLooping("app", "Error", 1), scheduled("node-b")))
	r.shows(id, "node-b")
	c.current.exit()
	r.h.WaitState(id, logsv2.StateReconnecting)
	r.replacedTwice(c)
	r.kubelet.mu.Lock()
	c.previous = nil
	r.kubelet.mu.Unlock()
	next := webPod("web-1", restarted("app", 3, "Error", 1))
	pods.api.holds(next, false)

	// The stream that is opened again says the gap after the SDK's own two lines of a stream that resumes.
	r.saysOnlyTheGap(id, 5)
	pods.Modify(next)
	r.restartsWithTheThird(id, 5)
}

// A previous log that cannot be read does not say that the name is still this container's.
func TestAPreviousLogThatFailsIsNotTakenForNoReplacement(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	r.kubelet.mu.Lock()
	c.previousStatus = http.StatusInternalServerError
	r.kubelet.mu.Unlock()
	next := webPod("web-1", restarted("app", 2, "Error", 1))
	// The list of the pods has the old container; a GET has the new one.
	r.api.mu.Lock()
	r.api.stale, r.api.staleGets = next, 100
	r.api.mu.Unlock()
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.advances("the first opening to be refused", func() bool {
		return len(r.h.Texts(id)) > 0 || r.h.State(id) == logsv2.StateReconnecting
	})
	require.Empty(t, r.h.Texts(id), "nothing of the new container is the old one's")
	pods.Modify(next)

	r.advances("the new container to be read", func() bool { return len(r.h.Texts(id)) >= 2 })
	got := r.h.Texts(id)
	assert.Contains(t, got[len(got)-2], "second 000001", "%q", got)
}

// An exited container whose stream is opened again and brings nothing is not opened again for a while, which doubles, so that a crash loop does not have
// its Pod read at every try.
func TestAnOpeningOfAnExitedContainerThatBroughtNothingWaits(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "line", 1, 1)
	r.kubelet.setPod(testPod("web-1", crashLooping("app", "Error", 1)))
	c.current.exit()
	request := r.request("web-1", "app", func(open *logsv2.OpenRequest) {
		open.Resume = &logsv2.Resume{After: time.Date(2026, 11, 22, 10, 0, 1, 0, time.UTC), SkipAt: 1}
	})
	// reads is how often the Pod was read after the clock moved by wait and the stream was opened.
	reads := func(wait time.Duration) int {
		r.clock.Advance(wait)
		if stream, err := r.open(request); err == nil {
			require.NoError(t, stream.Close())
		} else {
			require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "tried again, as any stream that brought nothing")
		}
		return len(r.kubelet.Gets())
	}
	assert.Equal(t, 1, reads(0))
	assert.Equal(t, 1, reads(0), "at once again")
	assert.Equal(t, 1, reads(9*time.Second))
	assert.Equal(t, 2, reads(time.Second), "after ten seconds")
	assert.Equal(t, 2, reads(19*time.Second), "and then after twice that")
	assert.Equal(t, 3, reads(time.Second))
}
