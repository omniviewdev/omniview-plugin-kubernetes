package logs

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/attribute"
	corev1 "k8s.io/api/core/v1"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// The replay count says how many lines at the head of the stream a follow opens are replay. Its
// oracle here is the stream itself: the lines the follow stream delivers before the first line that
// is written after it opened, read the way the SDK reads them (a line is what a line feed ends, and
// the last record of a stream that ends is a line too).

const liveLine = "LIVE-AFTER-THE-OPEN"

// head opens the stream for req and returns the lines it delivers first. When the container is
// still running they are the lines before a line the test writes once the stream is open, which is
// live by definition; a stream that ends by itself (the previous container's) is read to its end.
func (r *kindRig) head(c *fakeContainer, req logsv2.OpenRequest) []string {
	r.t.Helper()
	stream, err := r.open(req)
	require.NoError(r.t, err)
	defer func() { _ = stream.Close() }()
	// A stream that does not end is closed after a bound that only a failure reaches.
	bound := time.AfterFunc(mustHappen, func() { _ = stream.Close() })
	defer bound.Stop()
	ends := req.Previous
	if !ends {
		r.kubelet.write(c, liveLine)
	}
	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 0, 4096), 4<<20)
	var lines []string
	for scanner.Scan() {
		line := scanner.Text()
		if _, text, ok := strings.Cut(line, " "); ok {
			line = text
		}
		if line == liveLine {
			return lines
		}
		lines = append(lines, line)
	}
	if !ends {
		r.t.Fatalf("the stream ended before the live line (%d lines read): %v", len(lines), scanner.Err())
	}
	return lines
}

// attrString is the value of a span attribute, or "" when the span has none.
func attrString(attrs []attribute.KeyValue, key string) string {
	for _, attr := range attrs {
		if string(attr.Key) == key {
			return attr.Value.String()
		}
	}
	return ""
}

// allocatedBy is the number of bytes the Go runtime allocated while f ran.
func allocatedBy(f func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	f()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

func queryWithout(q url.Values, drop ...string) url.Values {
	out := url.Values{}
	for k, v := range q {
		if !slices.Contains(drop, k) {
			out[k] = v
		}
	}
	return out
}

func TestCountIsTheNumberOfLinesTheFollowStreamDeliversFirst(t *testing.T) {
	const lines = 6000
	for _, tc := range []struct {
		name string
		tail int64
		want int
	}{
		{"the host's default tail", 1000, 1000},
		{"a tail of one", 1, 1},
		{"a tail above the lines of a finite read's bound", 5500, 5500},
		{"a tail above the lines the container wrote", 7000, lines},
		{"no tail: the whole log", 0, lines},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "app", 1, lines)
			req := r.request("web-1", "app", withTailLines(tc.tail))

			n, err := r.kind.replayCount(r.ctx, req)
			require.NoError(t, err)
			head := r.head(c, req)

			assert.Len(t, head, tc.want, "the oracle: the lines the stream delivers before a line written after it opened")
			assert.EqualValues(t, tc.want, n, "the count is the number of lines at the head of the stream")
		})
	}
}

func TestCountReadsALogWhateverItsSize(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	payload := strings.Repeat("x", 1024)
	for i := range 3000 { // about 3.2 MB with the timestamps
		r.kubelet.write(c, fmt.Sprintf("%05d %s", i, payload))
	}
	req := r.request("web-1", "app")

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 3000, n)
	assert.Len(t, r.head(c, req), 3000)
}

func TestCountOfFewerLinesThanTheTailAndOfNone(t *testing.T) {
	for _, tc := range []struct {
		name  string
		lines int
	}{
		{"three lines in a tail of 1000", 3},
		{"a container that wrote nothing", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "app", 1, tc.lines)
			req := r.request("web-1", "app", withTailLines(1000))

			n, err := r.kind.replayCount(r.ctx, req)

			require.NoError(t, err)
			assert.EqualValues(t, tc.lines, n)
			assert.Len(t, r.head(c, req), tc.lines)
		})
	}
}

func TestCountOfTheLinesSinceATimeWithinATail(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	base := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	for i, text := range []string{"too old", "still too old", "inside 1", "inside 2"} {
		c.current.append(fakeLine{at: base.Add(time.Duration(i)*time.Second + 500*time.Millisecond), text: text})
	}
	req := r.request("web-1", "app", since(base.Add(2*time.Second)), withTailLines(10))

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 2, n)
	assert.Equal(t, []string{"inside 1", "inside 2"}, r.head(c, req))
}

func TestCountOfThePreviousContainer(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "now", 1, 20)
	c.previous = newFakeLog()
	for i := range 7 {
		c.previous.append(fakeLine{at: r.kubelet.stamp(), text: fmt.Sprintf("before the restart %d", i)})
	}
	req := r.request("web-1", "app", withTailLines(1000), previous)

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 7, n, "the count reads the container the stream reads, not the one that runs")
	assert.Len(t, r.head(c, req), 7)
	reads := r.kubelet.Reads("app")
	require.Len(t, reads, 2)
	assert.Equal(t, "true", reads[0].Query.Get("previous"))
}

func TestCountOfAPreviousContainerThatEndsInARecordWithNoLineFeed(t *testing.T) {
	// The last record of a running container's log with no line feed is held back from a follow. The
	// stream of a previous container ends where its log does, so its reader gets that record as a line.
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	c.previous = newFakeLog()
	for i := range 3 {
		c.previous.append(fakeLine{at: r.kubelet.stamp(), text: fmt.Sprintf("before the restart %d", i)})
	}
	c.previous.writePartial("the container's log is gone")
	req := r.request("web-1", "app", withTailLines(1000), previous)

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 4, n)
	assert.Len(t, r.head(c, req), 4)
}

func TestCountOfALogWithNoPreviousContainerIsTheEndOfTheSource(t *testing.T) {
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "now", 1, 20)

	n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", previous))

	var ended logsv2.EndedError
	require.ErrorAs(t, err, &ended, "a zero would mark the source caught up before its replay; an ended source needs no count")
	assert.Equal(t, "No previous instance", ended.Reason)
	assert.Zero(t, n)
}

func TestCountAsksForTheStreamsLinesAndNothingElse(t *testing.T) {
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		mutate []func(*logsv2.OpenRequest)
		check  func(t *testing.T, counted url.Values)
	}{
		{"nothing set", nil, func(t *testing.T, q url.Values) {
			assert.False(t, q.Has("tailLines"))
			assert.False(t, q.Has("sinceTime"))
			assert.False(t, q.Has("limitBytes"))
		}},
		{"a tail, the previous container and a since", []func(*logsv2.OpenRequest){withTailLines(1000), previous, since(at)}, func(t *testing.T, q url.Values) {
			assert.Equal(t, "1000", q.Get("tailLines"))
			assert.Equal(t, "true", q.Get("previous"))
			assert.Equal(t, "2026-12-01T09:00:00Z", q.Get("sinceTime"), "the very instant the stream starts at: the count and the stream cannot read different lines")
		}},
		{"a tail above what a finite read of the plugin may be", []func(*logsv2.OpenRequest){withTailLines(6000)}, func(t *testing.T, q url.Values) {
			assert.Equal(t, "6000", q.Get("tailLines"), "not clamped")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			c.previous = newFakeLog()
			r.kubelet.writeNumbered(c, "app", 1, 10)
			req := r.request("web-1", "app", tc.mutate...)

			_, err := r.kind.replayCount(r.ctx, req)
			require.NoError(t, err)
			stream, err := r.open(req)
			require.NoError(t, err)
			require.NoError(t, stream.Close())

			reads := r.kubelet.Reads("app")
			require.Len(t, reads, 2, "one read to count, one to stream")
			counted, streamed := reads[0].Query, reads[1].Query
			assert.Empty(t, counted.Get("follow"), "the count is a finite read: follow is not asked for")
			assert.Equal(t, "true", streamed.Get("follow"))
			assert.Equal(t, queryWithout(streamed, "follow"), queryWithout(counted, "follow"), "the count asks for the lines of the stream, and for nothing else")
			assert.Equal(t, "true", counted.Get("timestamps"))
			tc.check(t, counted)
		})
	}
}

func TestCountCountsLineFeeds(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want int64
	}{
		{"lines that end with a line feed", "a\nb\nc\n", 3},
		{"a last record with no line feed is not a line yet", "a\nb\nc", 2},
		{"a body of one incomplete record", "no newline yet", 0},
		{"CRLF is one line feed", "a\r\nb\r\nc\r\n", 3},
		{"a CR alone is not a line", "a\rb\rc\n", 1},
		{"empty lines are lines", "\n\n\n", 3},
		{"an empty body", "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.container("ns", "web-1", "app").serve = bodies(tc.body)

			n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))

			require.NoError(t, err)
			assert.Equal(t, tc.want, n)
		})
	}
}

func TestCountDoesNotCountTheRecordTheStreamHoldsBack(t *testing.T) {
	// A kubelet ends a finite read with the record that has no line feed yet, and holds that record
	// back from a follow until it is complete: it is not part of the stream's replay.
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "app", 1, 4)
	c.current.writePartial("app 000005 still being writ")
	req := r.request("web-1", "app", withTailLines(100))

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 4, n)
	assert.Len(t, r.head(c, req), 4)
}

func TestCountOfAHugeLineAllocatesNothingOfItsSize(t *testing.T) {
	const size = 192 << 20 // one line of 192 MiB, then two small ones
	r := newKindRig(t)
	r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		chunk := []byte(strings.Repeat("x", 64<<10))
		for written := 0; written < size; written += len(chunk) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
		_, _ = io.WriteString(w, "\nsecond\nthird\n")
	}

	allocated := allocatedBy(func() {
		n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))
		require.NoError(t, err)
		assert.EqualValues(t, 3, n)
	})

	assert.Less(t, allocated, uint64(8<<20), "a count of a %d MiB body allocated %d bytes: its memory is the chunk's, not the body's", size>>20, allocated)
}

func TestCountThatTakesLongerThanItsBoundIsUnknown(t *testing.T) {
	for _, tc := range []struct {
		name  string
		serve func(arrived chan<- struct{}) func(http.ResponseWriter, *http.Request)
	}{
		{"a read that never answers", func(arrived chan<- struct{}) func(http.ResponseWriter, *http.Request) {
			return func(_ http.ResponseWriter, req *http.Request) {
				arrived <- struct{}{}
				<-req.Context().Done()
			}
		}},
		{"a body that never ends", func(arrived chan<- struct{}) func(http.ResponseWriter, *http.Request) {
			return func(w http.ResponseWriter, req *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "a line\n")
				w.(http.Flusher).Flush()
				arrived <- struct{}{}
				<-req.Context().Done()
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exporter := captureSpans(t)
			r := newKindRig(t)
			arrived := make(chan struct{}, 1)
			r.kubelet.container("ns", "web-1", "app").serve = tc.serve(arrived)
			type counted struct {
				n   int64
				err error
			}
			done := make(chan counted, 1)
			go func() {
				n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))
				done <- counted{n, err}
			}()
			select {
			case <-arrived:
			case <-time.After(mustHappen):
				t.Fatal("the count did not reach the kubelet")
			}
			waitCtx, cancel := context.WithTimeout(context.Background(), mustHappen)
			defer cancel()
			require.NoError(t, r.clock.WaitForTimers(waitCtx, 1), "the count has a bound")

			// Just short of the bound it goes on; the bound is five seconds.
			r.clock.Advance(replayCountBound - time.Millisecond)
			require.Equal(t, 1, r.clock.PendingTimers())
			r.clock.Advance(time.Millisecond)

			var got counted
			select {
			case got = <-done:
			case <-time.After(mustHappen):
				t.Fatal("the count did not end at its bound")
			}
			assert.Equal(t, 5*time.Second, replayCountBound)
			require.ErrorIs(t, got.err, logsv2.ErrReplayUnknown, "a count that is not had in time is unknown, not a failed open")
			assert.Zero(t, got.n)
			assert.Zero(t, r.leases.held.Load(), "the lease of the client is given back")
			spans := exporter.GetSpans()
			require.Len(t, spans, 1)
			attrs := map[string]string{}
			for _, attr := range spans[0].Attributes {
				attrs[string(attr.Key)] = attr.Value.String()
			}
			assert.Equal(t, "true", attrs["replay.unknown"])
		})
	}
}

func TestCountThatIsCancelledIsAnErrorNotUnknown(t *testing.T) {
	r := newKindRig(t)
	arrived := make(chan struct{})
	r.kubelet.container("ns", "web-1", "app").serve = func(_ http.ResponseWriter, req *http.Request) {
		close(arrived)
		<-req.Context().Done()
	}
	ctx, cancel := context.WithCancel(context.Background())
	r.ctx = &types.PluginContext{Context: ctx, Connection: &types.Connection{ID: "selected"}}
	go func() {
		<-arrived
		cancel()
	}()

	n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))

	require.ErrorIs(t, err, context.Canceled, "a source that was removed is not a source with an unknown replay")
	assert.NotErrorIs(t, err, logsv2.ErrReplayUnknown)
	assert.Zero(t, n)
	assert.Zero(t, r.leases.held.Load())
}

func TestCountHoldsTheClientOnlyWhileItCounts(t *testing.T) {
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 5)
	var heldDuring atomic.Int32
	r.kubelet.setOnRequest(func(int, url.Values) { heldDuring.Store(r.leases.held.Load()) })

	_, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))

	require.NoError(t, err)
	assert.EqualValues(t, 1, heldDuring.Load(), "the generation lease is held while the read runs")
	assert.Zero(t, r.leases.held.Load(), "and given back when the count is had")
	assert.EqualValues(t, 1, r.leases.taken.Load())
}

func TestCountsRunAtTheSameTimeForDifferentSources(t *testing.T) {
	r := newKindRig(t)
	const sources = 12
	var inFlight, peak atomic.Int32
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseAll := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseAll) // a failed assertion must not leave the held requests blocking the server's close
	for i := range sources {
		r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", fmt.Sprintf("c%d", i)), fmt.Sprintf("c%d", i), 1, i+1)
	}
	r.kubelet.setOnRequest(func(int, url.Values) {
		now := inFlight.Add(1)
		for {
			old := peak.Load()
			if now <= old || peak.CompareAndSwap(old, now) {
				break
			}
		}
		<-release
		inFlight.Add(-1)
	})
	counts := make([]int64, sources)
	var wg sync.WaitGroup
	for i := range sources {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := r.kind.replayCount(r.ctx, r.request("web-1", fmt.Sprintf("c%d", i)))
			assert.NoError(t, err)
			counts[i] = n
		}()
	}
	require.Eventually(t, func() bool { return inFlight.Load() == sources }, mustHappen, time.Millisecond, "the counts of different sources do not wait for one another")
	releaseAll()
	wg.Wait()

	for i := range sources {
		assert.EqualValues(t, i+1, counts[i], "each source is counted for its own container")
	}
}

func TestCountNeverReturnsANegativeNumber(t *testing.T) {
	r := newKindRig(t)
	for _, body := range []string{"", "\n", "a\nb\n", strings.Repeat("x\n", 5000)} {
		r.kubelet.container("ns", "web-1", "app").serve = bodies(body)
		n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))
		require.NoError(t, err)
		assert.GreaterOrEqual(t, n, int64(0))
	}
}

func TestCountOfACanonicalReferenceReadsOnlyTheLog(t *testing.T) {
	// The host opens a Pod's logs by the Pod's canonical reference and the connection's route: the
	// count resolves the container as the stream does, and reads the log and nothing else (the
	// fake refuses every other request).
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "app", 1, 37)
	req := r.request("web-1", "app", withTailLines(1000))
	req.Origin = logsv2.SourceOrigin{
		ResourceKey: resourcePods, ResourceID: "web-1",
		Route: &resourcev2.AccessRoute{Connection: "selected"},
		Reference: &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "host-owned", Type: resourcePods, ID: "web-1",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
		}},
	}

	n, err := r.kind.replayCount(r.ctx, req)

	require.NoError(t, err)
	assert.EqualValues(t, 37, n)
	assert.Len(t, r.head(c, req), 37)
	for _, read := range r.kubelet.Requests() {
		assert.Equal(t, "app", read.Container)
	}
}

func TestCountIsLoggedAndTraced(t *testing.T) {
	sink := captureDefaultLogs(t)
	exporter := captureSpans(t)
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 42)

	n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", withTailLines(1000)))

	require.NoError(t, err)
	assert.EqualValues(t, 42, n)
	spans := exporter.GetSpans()
	require.Len(t, spans, 1)
	assert.Equal(t, "kubernetes.logs.replay.count", spans[0].Name)
	attrs := map[string]string{}
	for _, attr := range spans[0].Attributes {
		attrs[string(attr.Key)] = attr.Value.String()
	}
	assert.Equal(t, "success", attrs["outcome"])
	assert.Equal(t, "42", attrs["replay.lines"])
	assert.Equal(t, "false", attrs["replay.unknown"])
	assert.Equal(t, "1000", attrs["tail_lines"])
	text := recordText(sink)
	assert.Contains(t, text, "native log replay counted")
	assert.Contains(t, text, "lines=42")
	assert.NotContains(t, text, "app 0000", "no log text is logged")
}

func TestAFailedCountIsTracedByItsClassAndNeverByTheClusterText(t *testing.T) {
	exporter := captureSpans(t)
	r := newKindRig(t)
	r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
		fakeStatus(w, http.StatusForbidden, "Forbidden", "secret-denied-text")
	}

	_, err := r.kind.replayCount(r.ctx, r.request("web-1", "app"))

	require.Error(t, err)
	for _, span := range exporter.GetSpans() {
		assert.NotContains(t, span.Status.Description, "secret")
		for _, attr := range span.Attributes {
			assert.NotContains(t, attr.Value.String(), "secret")
		}
	}
	spans := exporter.GetSpans()
	require.Len(t, spans, 1)
	assert.Equal(t, "failure", attrString(spans[0].Attributes, "outcome"))
}

func TestTheContainerKindDeclaresItsReplayCountBesideItsStream(t *testing.T) {
	kind := newKindRig(t).kind.sourceKind()

	require.NotNil(t, kind.Open)
	require.NotNil(t, kind.ReplayCount, "without a count a session that asks for replay markers gets none for a container")
}

func TestCountOfALogThatEndsInARecordWithNoLineFeedCountsItWhenTheContainerIsNotRunning(t *testing.T) {
	// A running container holds the record back from a follow, until it is complete. A follow of a
	// container that is not running ends where its log does, and its reader gets the record as a line.
	for _, tc := range []struct {
		name string
		pod  *corev1.Pod // what the API server holds; nil: no pod
		dead bool
		want int64
	}{
		{"it exited", testPod("web-1", exited("app", 1)), true, 4},
		{"it waits to be started again in a back-off", testPod("web-1", crashLooping("app", "Error", 1)), true, 4},
		{"it runs", testPod("web-1"), false, 3},
		{"the pod cannot be read", nil, false, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			r.kubelet.writeNumbered(c, "app", 1, 3)
			c.current.writePartial("app 000004 the last words")
			if tc.pod != nil {
				r.kubelet.setPod(tc.pod)
			}
			if tc.dead {
				c.current.exit()
			}

			n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", withTailLines(100)))

			require.NoError(t, err)
			assert.Equal(t, tc.want, n)
			if tc.dead {
				stream, err := r.open(r.request("web-1", "app", withTailLines(100)))
				require.NoError(t, err)
				body, _ := io.ReadAll(stream) // the end of the stream of a container that goes on is a failure, which is not asked here
				_ = stream.Close()
				assert.Equal(t, int(tc.want), strings.Count(strings.TrimRight(string(body), "\n"), "\n")+1, "the stream has the lines the count says")
			}
		})
	}

	t.Run("a log that ends in a line feed asks nothing of the pod", func(t *testing.T) {
		r := newKindRig(t)
		c := r.kubelet.container("ns", "web-1", "app")
		r.kubelet.writeNumbered(c, "app", 1, 3)

		n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", withTailLines(100)))

		require.NoError(t, err)
		assert.EqualValues(t, 3, n)
		assert.Empty(t, r.kubelet.Gets())
	})
}

// A reading of a range (a since time, no tail) is counted by reading the range once more, which a
// large range would make twice the cost. The count is not made: the replay's end is not known.
func TestCountOfARangeIsNotMadeAndItsEndIsUnknown(t *testing.T) {
	base := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		mutate []func(*logsv2.OpenRequest)
	}{
		{"a since and no tail", []func(*logsv2.OpenRequest){since(base)}},
		{"a since and no tail, of the previous container", []func(*logsv2.OpenRequest){since(base), previous}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			c.previous = newFakeLog()
			r.kubelet.writeNumbered(c, "app", 1, 10)

			n, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", tc.mutate...))

			require.ErrorIs(t, err, logsv2.ErrReplayUnknown)
			assert.Zero(t, n)
			assert.Empty(t, r.kubelet.Requests(), "the range is not read to be counted")
		})
	}
}

func TestCountOfAReadingWithATailIsMadeWhateverItsSince(t *testing.T) {
	base := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	for _, mutate := range [][]func(*logsv2.OpenRequest){{withTailLines(5)}, {withTailLines(5), since(base)}, {}} {
		r := newKindRig(t)
		r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 10)

		_, err := r.kind.replayCount(r.ctx, r.request("web-1", "app", mutate...))

		require.NoError(t, err)
		assert.Len(t, r.kubelet.Requests(), 1, "counted by one read")
	}
}
