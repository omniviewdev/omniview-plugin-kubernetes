package logs

import (
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/v2/logs/logtest"
)

// A session with a Since reads the whole range: the host sends a since time and no tail budget, so the
// SDK opens each source with that time and a tail of zero, and the plugin sends sinceTime and no
// tailLines. The range itself bounds the read, as the host's buffer bounds what it keeps.

// sinceSession is the one absolute time the sessions below read from: before every line of the fake
// kubelet (its clock starts at 2026-11-22 10:00:00).
var sinceSession = time.Date(2026, 11, 22, 9, 0, 0, 0, time.UTC)

const sinceSessionQuery = "2026-11-22T09:00:00Z"

func TestAFirstOpeningWithASinceAndNoTailAsksForTheSinceTimeAndNoTail(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-a", "app"), "a", 1, 1200)

	r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(0))

	assert.Len(t, r.deliver(idOf("web-a", "app"), 1200), 1200, "the whole range, not a tail of it")
	reads := r.reads("web-a")
	require.Len(t, reads, 1)
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
	assert.False(t, reads[0].Query.Has("tailLines"), "no tail: the range is the bound")
	assert.Equal(t, "true", reads[0].Query.Get("follow"))
}

func TestASinceReadingIsNotCountedAndNoSourceIsMarkedCaughtUp(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"), webPod("web-b"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-a", "app"), "a", 1, 30)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-b", "app"), "b", 1, 20)

	session := r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(0), logtest.WithReplayMarkers())

	require.True(t, session.ReplayMarkers, "the plugin still accepts markers: a count it cannot give leaves an opening without them")
	assert.Len(t, r.deliver(idOf("web-a", "app"), 30), 30)
	assert.Len(t, r.deliver(idOf("web-b", "app"), 20), 20)
	for _, pod := range []string{"web-a", "web-b"} {
		reads := r.reads(pod)
		require.Len(t, reads, 1, "%s: the range is read once, by the stream", pod)
		assert.Equal(t, "true", reads[0].Query.Get("follow"), "and no read of it is a count")
		assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
	}
	assert.Empty(t, r.h.Events(logsv2.EventSourceCaughtUp), "the replay's end is not known")
	assert.Zero(t, replayFlagged(r.h.Lines()), "no line is flagged")
}

func TestASessionWithATailAndASinceStillCountsItsReplay(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-a", "app"), "a", 1, 150)

	r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(100), logtest.WithReplayMarkers())

	r.h.FlushLines(idOf("web-a", "app"), 100)
	r.h.WaitEvent(logsv2.EventSourceCaughtUp, 1)
	reads := r.reads("web-a")
	require.Len(t, reads, 2, "a bounded read is counted: one read to count and one to stream")
	assert.Equal(t, "100", reads[0].Query.Get("tailLines"))
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
}

func TestAResumeOfASinceSessionAsksForItsOwnBoundsAndNotTheSessionsSinceTime(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "line", 1, 3)
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(0), logtest.WithReplayMarkers())
	r.api.watcher("pods")
	require.Len(t, r.deliver(id, 3), 3)

	// A proxy cuts the stream while the container runs on.
	c.current.end()
	r.advances("the log to be read again", func() bool { return len(r.reads("web-1")) == 2 })
	r.kubelet.writeNumbered(c, "line", 4, 2)
	want := []string{"line 000001", "line 000002", "line 000003", "line 000004", "line 000005"}
	assert.Equal(t, want, r.deliver(id, len(want)))

	reads := r.reads("web-1")
	require.Len(t, reads, 2, "the first opening is not counted, and the resume never is")
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
	assert.False(t, reads[0].Query.Has("tailLines"))
	assert.Equal(t, "2026-11-22T10:00:00Z", reads[1].Query.Get("sinceTime"), "the second stream goes on from the second the first stopped in, not from the session's since time")
	assert.Equal(t, strconv.Itoa(logsv2.ResumeMaxLines), reads[1].Query.Get("tailLines"), "and is bounded by the SDK's resume tail")
	assert.Equal(t, "true", reads[1].Query.Get("follow"))
}

func TestASourceThatJoinsASinceSessionLaterReadsFromTheSessionsSinceTimeAndNoTail(t *testing.T) {
	r := newWorkloadRig(t,
		webPod("web-1", readySince(t0.Add(time.Minute))), webPod("web-2", readySince(t0.Add(2*time.Minute))))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "one", 1, 2)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-2", "app"), "two", 1, 1100)

	r.start(resourceDeployments, "web", logtest.WithLimit(1), logtest.WithSince(sinceSession), logtest.WithTail(0), logtest.WithReplayMarkers())
	pods := r.api.watcher("pods")
	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)
	require.Equal(t, logsv2.StateWaiting, r.h.State(idOf("web-2", "app")))
	require.Empty(t, r.reads("web-2"))

	// The waiting source is promoted when the slot frees.
	pods.Delete(webPod("web-1", readySince(t0.Add(time.Minute))))
	r.h.WaitState(idOf("web-2", "app"), logsv2.StateStreaming)

	assert.Len(t, r.deliver(idOf("web-2", "app"), 1100), 1100, "the whole range since the session's time, which is the bound")
	reads := r.reads("web-2")
	require.Len(t, reads, 1, "and no count of it")
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"), "the session's since time, one absolute time for every source")
	assert.False(t, reads[0].Query.Has("tailLines"))
}

func TestAPodThatJoinsASinceSessionLaterReadsFromTheSessionsSinceTimeAndNoTail(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(0))
	pods := r.api.watcher("pods")
	r.h.WaitState(idOf("web-1", "app"), logsv2.StateStreaming)

	r.logs(webPod("web-2"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-2", "app"), "two", 1, 3)
	pods.Add(webPod("web-2"))

	r.h.WaitState(idOf("web-2", "app"), logsv2.StateStreaming)
	assert.Len(t, r.deliver(idOf("web-2", "app"), 3), 3)
	reads := r.reads("web-2")
	require.Len(t, reads, 1)
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
	assert.False(t, reads[0].Query.Has("tailLines"))
}

func TestAReselectedSourceOfASinceSessionIsResumedWithItsOwnBounds(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "line", 1, 3)
	id := idOf("web-1", "app")
	r.start(resourceDeployments, "web", logtest.WithSince(sinceSession), logtest.WithTail(0))
	require.Len(t, r.deliver(id, 3), 3)
	r.h.WaitState(id, logsv2.StateStreaming) // its lines can come before its state

	r.h.UpdateSelection(logsv2.SourceSelection{}, 0)
	r.h.WaitUntil("the source to be deselected", func() bool { return r.h.State(id) != logsv2.StateStreaming })
	r.h.UpdateSelection(logsv2.DefaultSelection(), 0)
	// Not WaitState: the last state the session told is still the streaming of before.
	r.h.WaitUntil("the source to be read again", func() bool { return len(r.reads("web-1")) == 2 })

	reads := r.reads("web-1")
	assert.Equal(t, sinceSessionQuery, reads[0].Query.Get("sinceTime"))
	assert.Equal(t, "2026-11-22T10:00:00Z", reads[1].Query.Get("sinceTime"), "from the second its last line fell in, and not from the session's since time")
	assert.Equal(t, strconv.Itoa(logsv2.ResumeMaxLines), reads[1].Query.Get("tailLines"))
}
