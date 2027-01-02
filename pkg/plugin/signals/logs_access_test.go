package signals

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

// recording is a sink that keeps what a session tells the host.
type recording struct {
	discard
	// bodies are the text of the lines that were sent, which holds the session's own notes too.
	bodies strings.Builder
	events []sdk.SessionEvent
}

func (r *recording) Send(_ context.Context, frame sdk.Frame) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, field := range frame.Fields {
		if field.Name == "body" {
			r.bodies.Write(field.Blob)
		}
	}
	return nil
}

func (r *recording) Report(_ context.Context, event sdk.SessionEvent) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, event)
	return nil
}

func (r *recording) sent() (lines string, ended []sdk.EndCause) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, event := range r.events {
		if event.Kind == sdk.SessionEnded {
			ended = append(ended, event.Cause)
		}
	}
	return r.bodies.String(), ended
}

func rowsOfLogs(subjects ...sdk.QuerySubject) sdk.QueryRequest {
	return sdk.QueryRequest{
		Connection: connection, Signals: []string{signalLogs}, Subjects: subjects, Deadline: time.Minute,
		Window: sdk.ReadWindow{Rows: &sdk.RowsRead{
			Since: at.Add(-time.Hour).UnixMicro(), Until: at.UnixMicro(), Limit: 100, Order: sdk.OrderNewestFirst,
		}},
	}
}

func withCluster(t *testing.T, cluster *logCluster) *provider {
	t.Helper()
	p := newProvider(&metricsAPI{}, web())
	p.logs = logsOf(t, cluster)
	return p
}

// A session is of one generation of its connection: it ends when that generation is retired, and reads nothing with the
// next one.
func TestALogSessionEndsWithItsConnectionGeneration(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{}
		p := withCluster(t, cluster)
		sink := &recording{}
		request := openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"))
		request.Selection = sdk.Selection{}
		session, err := p.Open(t.Context(), request, sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()

		cluster.retire()
		synctest.Wait()
		if _, ended := sink.sent(); len(ended) != 1 || ended[0] != sdk.EndConnectionLost {
			t.Errorf("ended: %v", ended)
		}
		_, err = session.Update(t.Context(), sdk.DefaultSelection())
		if !errors.Is(err, sdk.ErrSessionEnded) {
			t.Errorf("update: %v", err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if lines, _ := sink.sent(); lines != "" || cluster.logReads() != 0 {
			t.Errorf("read after the retirement: %q, %d reads", lines, cluster.logReads())
		}
		if watching, leased := cluster.holding(); watching != 0 || leased != 0 {
			t.Errorf("held: %d watches, %d leases", watching, leased)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// A Pod's log is read by its name: what the name gives is released only where the Pod is still the one named.
func TestTheLinesOfAReplacementPodAreNotReleased(t *testing.T) {
	cluster := &logCluster{replacedPod: true}
	p := withCluster(t, cluster)
	named := subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")

	response, err := p.Query(t.Context(), rowsOfLogs(named))
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range response.Frames {
		if frame.Rows != 0 {
			t.Errorf("rows of another Pod: %d", frame.Rows)
		}
	}

	for _, follow := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			cluster := &logCluster{replacedPod: true}
			p := withCluster(t, cluster)
			sink := &recording{}
			request := openLogs(named)
			request.Follow = follow
			session, err := p.Open(t.Context(), request, sink)
			if err != nil {
				t.Fatal(err)
			}
			// More than the replay that was counted, so that the source has caught up.
			for range 3 {
				cluster.followed.Feed("a line of another Pod")
			}
			time.Sleep(time.Minute)
			synctest.Wait()
			if lines, _ := sink.sent(); strings.Contains(lines, "another Pod") || strings.Contains(lines, "first") {
				t.Errorf("follow %v: lines of another Pod: %q", follow, lines)
			}
			if err := session.Close(t.Context()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// Each source of a workload is of one Pod: what another of its name writes, one that the workload does not own as
// likely as not, is not released, while a list still has the one before.
func TestTheLinesOfARecreatedPodOfAWorkloadAreNotReleased(t *testing.T) {
	cluster := &logCluster{replacedPod: true}
	p := withCluster(t, cluster)
	named := subject(resourceDeployments, "ns", "web", "dep")

	response, err := p.Query(t.Context(), rowsOfLogs(named))
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range response.Frames {
		if frame.Rows != 0 {
			t.Errorf("rows of another Pod: %d", frame.Rows)
		}
	}
	if cluster.workloadReads != 1 {
		t.Errorf("reads of the Deployment for two sources: %d", cluster.workloadReads)
	}

	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{replacedPod: true}
		p := withCluster(t, cluster)
		sink := &recording{}
		session, err := p.Open(t.Context(), openLogs(named), sink)
		if err != nil {
			t.Fatal(err)
		}
		for range 3 {
			cluster.followed.Feed("a line of another Pod")
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if lines, _ := sink.sent(); strings.Contains(lines, "another Pod") || strings.Contains(lines, "first") {
			t.Errorf("lines of another Pod: %q", lines)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// Two subjects of one read may have sources of one id, each of its own Pod: what one lists says nothing of the other's.
func TestASourceIsOfThePodThatItsOwnSubjectListed(t *testing.T) {
	p := withCluster(t, &logCluster{recreated: true})
	response, err := p.Query(t.Context(), rowsOfLogs(
		subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"), subject(resourceDeployments, "ns", "web", "dep"),
	))
	if err != nil {
		t.Fatal(err)
	}
	rows := 0
	for _, frame := range response.Frames {
		rows += frame.Rows
	}
	// Two lines of each of the Deployment's two Pods, and none for the Pod that is gone.
	if rows != 4 {
		t.Errorf("rows: %d", rows)
	}
}

// stalled is a sink that takes no report of an end until its context ends.
type stalled struct {
	recording
	over chan struct{}
}

func (s *stalled) Report(ctx context.Context, event sdk.SessionEvent) error {
	if event.Kind == sdk.SessionEnded {
		select {
		case <-ctx.Done():
		case <-s.over:
		}
	}
	return s.recording.Report(ctx, event)
}

// The client is given back before the host is told of a retirement, and closing the session ends the telling.
func TestAStalledReportHoldsNoClient(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{}
		p := withCluster(t, cluster)
		sink := &stalled{over: make(chan struct{})}
		defer close(sink.over)
		session, err := p.Open(t.Context(), openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.retire()
		synctest.Wait()
		if watching, leased := cluster.holding(); watching != 0 || leased != 0 {
			t.Errorf("held while the report waits: %d watches, %d leases", watching, leased)
		}
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		if err := session.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
	})
}

func TestTheEndOfASessionGivesTheClientBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{}
		p := withCluster(t, cluster)
		request := openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"))
		request.Follow = false
		sink := &recording{}
		session, err := p.Open(t.Context(), request, sink)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if _, ended := sink.sent(); len(ended) != 1 || ended[0] != sdk.EndCompleted {
			t.Fatalf("ended: %v", ended)
		}
		if _, leased := cluster.holding(); leased != 0 {
			t.Errorf("leases: %d", leased)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// A role may list Pods and read their logs, and not open a Pod.
func TestTheLogsOfPodsThatMayOnlyBeListedAreRead(t *testing.T) {
	named := subject(resourceDeployments, "ns", "web", "dep")
	p := withCluster(t, &logCluster{podStatus: http.StatusForbidden})
	response, err := p.Query(t.Context(), rowsOfLogs(named))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusOK || response.Frames[0].Rows != 4 {
		t.Errorf("rows: %+v", response.Frames)
	}

	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{podStatus: http.StatusForbidden}
		p := withCluster(t, cluster)
		sink := &recording{}
		session, err := p.Open(t.Context(), openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")), sink)
		if err != nil {
			t.Fatal(err)
		}
		cluster.followed.Feed("a line of the Pod")
		time.Sleep(time.Minute)
		synctest.Wait()
		if lines, _ := sink.sent(); !strings.Contains(lines, "a line of the Pod") {
			t.Errorf("lines: %q", lines)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// Pods that may be listed and whose logs may not be read are a refusal, and not an empty answer; the lines of the ones
// that may be read are answered as they are.
func TestRowsWhoseLogsAreRefusedAreDenied(t *testing.T) {
	named := subject(resourceDeployments, "ns", "web", "dep")
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		p := withCluster(t, &logCluster{refuseLog: status})
		response, err := p.Query(t.Context(), rowsOfLogs(named))
		if err != nil {
			t.Fatalf("%d: %v", status, err)
		}
		if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusDenied {
			t.Errorf("%d: %+v", status, response.Frames)
		}

		p = withCluster(t, &logCluster{refuseLog: status, refusedPod: "web-1-a"})
		response, err = p.Query(t.Context(), rowsOfLogs(named))
		if err != nil {
			t.Fatalf("%d: %v", status, err)
		}
		if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusOK || response.Frames[0].Rows != 2 {
			t.Errorf("%d, one refused: %+v", status, response.Frames)
		}
	}
}

// So of a workload: one made again under its name, with Pods of its own, is not read for the session of the one before.
func TestTheLinesOfAReplacementWorkloadAreNotReleased(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{}
		p := withCluster(t, cluster)
		sink := &recording{}
		request := openLogs(subject(resourceDeployments, "ns", "web", "dep"))
		request.Selection = sdk.Selection{}
		session, err := p.Open(t.Context(), request, sink)
		if err != nil {
			t.Fatal(err)
		}
		cluster.replaceWorkload()
		cluster.replacedPod = true
		if _, err := session.Update(t.Context(), sdk.DefaultSelection()); err != nil {
			t.Fatal(err)
		}
		cluster.followed.Feed("a line of another Deployment")
		time.Sleep(time.Minute)
		synctest.Wait()
		if lines, _ := sink.sent(); strings.Contains(lines, "another Deployment") || strings.Contains(lines, "first") {
			t.Errorf("lines of another Deployment: %q", lines)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestOnlyTheLogsSignalOpens(t *testing.T) {
	p := withCluster(t, &logCluster{})
	request := openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a"))
	request.Signals = []string{"cpu.usage"}
	session, err := p.Open(t.Context(), request, &discard{})
	if err == nil {
		_ = session.Close(t.Context())
	}
	if sdk.ProviderErrorKindOf(err) != sdk.FailUnsupported {
		t.Errorf("err: %v", err)
	}
}

func TestARefusedListingOfRowsIsDenied(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		p := withCluster(t, &logCluster{refuseList: status})
		response, err := p.Query(t.Context(), rowsOfLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")))
		if err != nil {
			t.Fatalf("%d: %v", status, err)
		}
		if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusDenied {
			t.Errorf("%d: %+v", status, response.Frames)
		}
	}
}

// A source whose log is refused fails as denied, and is not asked for again.
func TestARefusedLogFailsItsSourceAndIsNotRetried(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		synctest.Test(t, func(t *testing.T) {
			cluster := &logCluster{refuseLog: status}
			p := withCluster(t, cluster)
			sink := &recording{}
			session, err := p.Open(t.Context(), openLogs(subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")), sink)
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Minute)
			synctest.Wait()
			page, err := session.ListSources(t.Context(), sdk.SourcesRequest{})
			if err != nil || len(page.Sources) != 1 {
				t.Fatalf("sources: %+v %v", page, err)
			}
			source := page.Sources[0]
			if source.State != sdk.StateFailed || source.FailureCode != string(sdk.FailDenied) {
				t.Errorf("%d: %s %q %q", status, source.State, source.FailureCode, source.FailureMessage)
			}
			if reads := cluster.logReads(); reads != 1 {
				t.Errorf("%d: %d reads", status, reads)
			}
			if err := session.Close(t.Context()); err != nil {
				t.Fatal(err)
			}
		})
	}
}
