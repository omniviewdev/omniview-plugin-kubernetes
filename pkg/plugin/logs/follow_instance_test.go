package logs

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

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
		n := len(r.h.Texts(id))
		return n > lines || n == lines && r.h.State(id) == logsv2.StateEnded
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
