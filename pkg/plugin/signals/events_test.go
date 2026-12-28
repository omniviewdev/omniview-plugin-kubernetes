package signals

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

// eventsAPI is the events of the cluster: every change that was made to them, which a list reads the newest of and a
// watch follows.
type eventsAPI struct {
	mu      sync.Mutex
	cond    *sync.Cond
	changes []corev1.Event
	// lists and watches count the requests, and selectors are the field selectors that were asked.
	lists, watches, open int
	selectors            []string
	forbidden            bool
	// paths are the paths that were asked, and only is the one path whose events may be read.
	paths []string
	only  string
	// refusedSelector is the one field selector whose events may not be read.
	refusedSelector string
	// expired ends the watches that are open with 410, once.
	expired int
	// page is the most events that one list answers, and zero for all; endless has every list say there are more.
	page    int
	endless bool
	// gone is how many watches are refused with 410 as they are asked; broken is the message of the cluster's failure of
	// every request; quiet ends each watch at once; refusedWatch has a watch say in its stream that it may not go on.
	gone   int
	broken string
	// unwatchable fails every watch as it is asked, and failedWatch has a watch say in its stream that it failed.
	unwatchable, failedWatch bool
	quiet, refusedWatch      bool
	// ending ends a watch once it has said all there is.
	ending bool
	// from are the resource versions that watches were asked from.
	from []string
}

func statusBody(code int, reason, message string) io.ReadCloser {
	return io.NopCloser(strings.NewReader(fmt.Sprintf(
		`{"kind":"Status","apiVersion":"v1","status":"Failure","code":%d,"reason":%q,"message":%q}`, code, reason, message)))
}

func newEventsAPI() *eventsAPI {
	a := &eventsAPI{}
	a.cond = sync.NewCond(&a.mu)
	return a
}

// Reset empties the source. A cond that was waited on in one bubble of testing/synctest is not used in the next.
func (a *eventsAPI) Reset() {
	a.mu.Lock()
	a.changes = nil
	a.cond.Broadcast()
	a.cond = sync.NewCond(&a.mu)
	a.mu.Unlock()
}

// Add writes an event of the Pod "web-1-a".
func (a *eventsAPI) Add(message string, at int64) {
	a.mu.Lock()
	id := "added-" + strconv.Itoa(len(a.changes))
	a.mu.Unlock()
	a.put(eventAbout("Pod", "web-1-a", id, message, time.UnixMicro(at)))
}

// put writes a new event, or a change of the one with its UID.
func (a *eventsAPI) put(event corev1.Event) {
	a.mu.Lock()
	defer a.mu.Unlock()
	event.ResourceVersion = strconv.Itoa(len(a.changes) + 1)
	a.changes = append(a.changes, event)
	a.cond.Broadcast()
}

func (a *eventsAPI) expire() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.expired++
	a.cond.Broadcast()
}

func (a *eventsAPI) requests() (lists, watches, open int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.lists, a.watches, a.open
}

func eventAbout(kind, name, id, message string, at time.Time) corev1.Event {
	apiVersion := "v1"
	if kind == "Deployment" {
		apiVersion = "apps/v1"
	}
	return corev1.Event{
		TypeMeta:   metav1.TypeMeta{Kind: "Event", APIVersion: "v1"},
		ObjectMeta: metav1.ObjectMeta{Name: id, Namespace: "ns", UID: k8stypes.UID(id)},
		EventTime:  metav1.NewMicroTime(at), Type: "Warning", Reason: "BackOff", Message: message,
		ReportingController: "kubelet",
		InvolvedObject: corev1.ObjectReference{
			APIVersion: apiVersion, Kind: kind, Namespace: "ns", Name: name, UID: k8stypes.UID("uid-" + name),
		},
	}
}

// eventWatch is the body of a watch of events.
type eventWatch struct {
	api     *eventsAPI
	next    int
	expired int
	held    []byte
	closed  bool
}

func (w *eventWatch) Read(p []byte) (int, error) {
	a := w.api
	a.mu.Lock()
	defer a.mu.Unlock()
	for len(w.held) == 0 {
		switch {
		case w.closed:
			return 0, io.EOF
		case a.expired > w.expired:
			w.expired = a.expired
			w.held = []byte(`{"type":"ERROR","object":{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Expired","code":410}}` + "\n")
		case w.next < len(a.changes):
			raw, err := json.Marshal(map[string]any{"type": "MODIFIED", "object": a.changes[w.next]})
			if err != nil {
				return 0, err
			}
			w.held, w.next = append(raw, '\n'), w.next+1
		case a.ending:
			return 0, io.EOF
		default:
			a.cond.Wait()
		}
	}
	n := copy(p, w.held)
	w.held = w.held[n:]
	return n, nil
}

func (w *eventWatch) Close() error {
	w.api.mu.Lock()
	defer w.api.mu.Unlock()
	if !w.closed {
		w.closed = true
		w.api.open--
		w.api.cond.Broadcast()
	}
	return nil
}

// answer is the body of a request for events. It selects nothing: what a session shows of one object it must see to
// itself.
func (a *eventsAPI) answer(request *http.Request) (int, io.ReadCloser) {
	a.mu.Lock()
	defer a.mu.Unlock()
	query := request.URL.Query()
	a.selectors = append(a.selectors, query.Get("fieldSelector"))
	a.paths = append(a.paths, request.URL.Path)
	if a.only != "" && request.URL.Path != a.only || a.forbidden || a.refusedSelector != "" && query.Get("fieldSelector") == a.refusedSelector {
		return http.StatusForbidden, io.NopCloser(strings.NewReader(
			`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`))
	}
	if a.broken != "" {
		return http.StatusInternalServerError, statusBody(http.StatusInternalServerError, "InternalError", a.broken)
	}
	if query.Get("watch") == "true" {
		a.watches++
		a.from = append(a.from, query.Get("resourceVersion"))
		switch {
		case a.gone > 0:
			a.gone--
			return http.StatusGone, statusBody(http.StatusGone, "Expired", "too old")
		case a.unwatchable:
			return http.StatusInternalServerError, statusBody(http.StatusInternalServerError, "InternalError", "no watch")
		case a.failedWatch:
			return http.StatusOK, io.NopCloser(strings.NewReader(
				`{"type":"ERROR","object":{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"InternalError","code":500}}` + "\n"))
		case a.quiet:
			return http.StatusOK, http.NoBody
		case a.refusedWatch:
			return http.StatusOK, io.NopCloser(strings.NewReader(
				`{"type":"ERROR","object":{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}}` + "\n"))
		}
		a.open++
		next, _ := strconv.Atoi(query.Get("resourceVersion"))
		return http.StatusOK, &eventWatch{api: a, next: next, expired: a.expired}
	}
	a.lists++
	latest := map[k8stypes.UID]int{}
	for i := range a.changes {
		latest[a.changes[i].UID] = i
	}
	list := corev1.EventList{
		TypeMeta: metav1.TypeMeta{Kind: "EventList", APIVersion: "v1"},
		ListMeta: metav1.ListMeta{ResourceVersion: strconv.Itoa(len(a.changes))},
	}
	for i := range a.changes {
		if latest[a.changes[i].UID] == i {
			list.Items = append(list.Items, a.changes[i])
		}
	}
	start, _ := strconv.Atoi(query.Get("continue"))
	start = min(start, len(list.Items))
	if a.page > 0 && len(list.Items)-start > a.page {
		list.Continue = strconv.Itoa(start + a.page)
		list.Items = list.Items[start : start+a.page]
	} else {
		list.Items = list.Items[start:]
	}
	if a.endless {
		list.Continue = strconv.Itoa(start)
	}
	raw, err := json.Marshal(list)
	if err != nil {
		return http.StatusInternalServerError, http.NoBody
	}
	return http.StatusOK, io.NopCloser(strings.NewReader(string(raw)))
}

// eventSink keeps what a session of events tells a host, and holds it to the tables that a host keeps.
type eventSink struct {
	mu       sync.Mutex
	gate     chan struct{}
	seq      uint64
	subjects uint32
	tables   sdk.SessionTables
	frames   []sdk.Frame
	events   []sdk.SessionEvent
	invalid  error
	// streamingAfter is how many frames had been sent each time the source was said to stream.
	streamingAfter []int
}

func (s *eventSink) Next() sdk.Stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return sdk.Stream{Seq: s.seq + 1, FirstSubject: s.subjects + 1, FirstSource: 1}
}

func (s *eventSink) Send(ctx context.Context, frame sdk.Frame) error {
	s.mu.Lock()
	gate := s.gate
	s.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := frame.Validate(&s.tables); err != nil {
		s.invalid = err
		return err
	}
	if err := s.tables.Add(&frame); err != nil {
		s.invalid = err
		return err
	}
	s.seq++
	s.subjects += uint32(len(frame.Meta.Subjects))
	s.frames = append(s.frames, frame)
	return nil
}

func (s *eventSink) Report(_ context.Context, event sdk.SessionEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if event.Kind == sdk.SessionSource && event.Source.State == sdk.StateStreaming {
		s.streamingAfter = append(s.streamingAfter, len(s.frames))
	}
	if event.Kind == sdk.SessionRetired {
		if err := s.tables.Retire(event.Retired); err != nil {
			s.invalid = err
		}
	}
	s.events = append(s.events, event)
	return nil
}

func (s *eventSink) reported(kind sdk.SessionEventKind) []sdk.SessionEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(s.events), func(e sdk.SessionEvent) bool { return e.Kind != kind })
}

// shown is a row of an events frame.
type shown struct {
	id, message string
	count       int64
}

func text(f sdk.Field, row int) string { return string(f.Blob[f.Offsets[row]:f.Offsets[row+1]]) }

func rowsOf(frames []sdk.Frame) []shown {
	var out []shown
	for _, frame := range frames {
		var id, message, count sdk.Field
		for _, field := range frame.Fields {
			switch field.Name {
			case "id":
				id = field
			case "message":
				message = field
			case "count":
				count = field
			}
		}
		for row := range frame.Rows {
			out = append(out, shown{text(id, row), text(message, row), count.Ints[row]})
		}
	}
	return out
}

func (s *eventSink) rows() []shown {
	s.mu.Lock()
	defer s.mu.Unlock()
	return rowsOf(s.frames)
}

func messages(rows []shown) []string {
	out := make([]string, len(rows))
	for i := range rows {
		out[i] = rows[i].message
	}
	return out
}

func withEvents(t *testing.T) (*provider, *logCluster) {
	t.Helper()
	cluster := &logCluster{events: newEventsAPI()}
	p := newProvider(&metricsAPI{}, web())
	p.logs = logsOf(t, cluster)
	p.kube = cluster.borrow(t)
	return p, cluster
}

func openEventsOf(subject sdk.QuerySubject) sdk.OpenRequest {
	return sdk.OpenRequest{
		Connection: connection, Origin: subject, Signals: []string{signalEvents}, Follow: true,
		Since: at.Add(-time.Hour).UnixMicro(),
	}
}

func theConnection() sdk.QuerySubject {
	return sdk.QuerySubject{PluginID: pluginID, Subject: resourcev2.Subject{Route: resourcev2.AccessRoute{Connection: connection}}}
}

func rowsOfEvents(limit int, subjects ...sdk.QuerySubject) sdk.QueryRequest {
	request := rowsOfLogs(subjects...)
	request.Signals = []string{signalEvents}
	request.Window.Rows.Limit = limit
	return request
}

func webPodSubject() sdk.QuerySubject {
	return subject(resourcePods, "ns", "web-1-a", "uid-web-1-a")
}

func TestEventsOfAnEarlierObjectOfTheNameAreNotShown(t *testing.T) {
	p, cluster := withEvents(t)
	earlier := eventAbout("Pod", "web-1-a", "earlier", "of the earlier Pod", at.Add(-time.Minute))
	earlier.InvolvedObject.UID = "uid-before"
	cluster.events.put(earlier)
	cluster.events.put(eventAbout("Pod", "web-1-a", "now", "of this Pod", at.Add(-time.Minute)))

	for name, asked := range map[string]sdk.QuerySubject{
		"named with its UID": webPodSubject(),
		"named without one":  subject(resourcePods, "ns", "web-1-a", ""),
	} {
		response, err := p.Query(t.Context(), rowsOfEvents(10, asked))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"of this Pod"}) {
			t.Errorf("%s: %q", name, got)
		}
	}
	for _, selector := range cluster.events.selectors {
		if selector != "involvedObject.uid=uid-web-1-a" {
			t.Errorf("selector: %q", selector)
		}
	}
}

func TestNewestFirstInsideTheWindow(t *testing.T) {
	p, cluster := withEvents(t)
	for _, e := range []struct {
		id  string
		ago time.Duration
	}{{"before", 2 * time.Hour}, {"older", 10 * time.Minute}, {"newer", time.Minute}, {"after", -time.Minute}} {
		cluster.events.put(eventAbout("Pod", "web-1-a", e.id, e.id, at.Add(-e.ago)))
	}

	response, err := p.Query(t.Context(), rowsOfEvents(10, webPodSubject()))
	if err != nil {
		t.Fatal(err)
	}
	if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"newer", "older"}) {
		t.Errorf("rows: %q", got)
	}

	response, err = p.Query(t.Context(), rowsOfEvents(1, webPodSubject()))
	if err != nil {
		t.Fatal(err)
	}
	if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"newer"}) {
		t.Errorf("limited: %q", got)
	}
	if causes := response.Frames[0].Meta.Truncated.Causes; !slices.Contains(causes, sdk.CauseRows) {
		t.Errorf("truncation: %v", causes)
	}
}

func TestASeriesCountGrowsTheSameRow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		event := eventAbout("Pod", "web-1-a", "series", "restarting", at.Add(-time.Minute))
		cluster.events.put(event)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		event.Series = &corev1.EventSeries{Count: 4, LastObservedTime: metav1.NewMicroTime(at)}
		cluster.events.put(event)
		synctest.Wait()

		if got := sink.rows(); !slices.Equal(got, []shown{{"series", "restarting", 0}, {"series", "restarting", 4}}) {
			t.Errorf("rows: %+v", got)
		}
		if sink.invalid != nil {
			t.Error(sink.invalid)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestAForbiddenListIsDenied(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.forbidden = true
	response, err := p.Query(t.Context(), rowsOfEvents(10, webPodSubject()))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusDenied {
		t.Errorf("frames: %+v", response.Frames)
	}

	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.forbidden = true
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		ended := sink.reported(sdk.SessionEnded)
		if len(ended) != 1 || ended[0].Cause != sdk.EndFailed || ended[0].Message != reasonEventsDenied {
			t.Errorf("ended: %+v", ended)
		}
		if lists, watches, _ := cluster.events.requests(); lists != 0 || watches != 0 || len(cluster.events.selectors) != 1 {
			t.Errorf("asked again: %d", len(cluster.events.selectors))
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// Where one resource's events may not be read and another's may, the others are answered.
func TestEventsThatMayBeReadAreAnsweredBesideThoseThatMayNot(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.refusedSelector = "involvedObject.uid=uid-web-1-b"
	cluster.events.put(eventAbout("Pod", "web-1-a", "mine", "of a", at.Add(-time.Minute)))

	response, err := p.Query(t.Context(), rowsOfEvents(10, webPodSubject(), subject(resourcePods, "ns", "web-1-b", "uid-web-1-b")))
	if err != nil {
		t.Fatal(err)
	}
	if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"of a"}) {
		t.Errorf("rows: %q", got)
	}
}

func TestAConnectionStreamNamesEachObject(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "a Pod's", at.Add(-2*time.Minute)))
		cluster.events.put(eventAbout("Deployment", "web", "two", "a Deployment's", at.Add(-time.Minute)))
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "three", "the Pod's again", at))
		synctest.Wait()

		var named []string
		for _, frame := range sink.frames {
			for _, entry := range frame.Meta.Subjects {
				ref := entry.Subject.Reference
				named = append(named, strings.Join([]string{
					ref.Address.Type, ref.Address.Scope[0].Value, ref.Address.ID, *ref.Incarnation,
				}, " "))
			}
		}
		want := []string{"k8s:/pods ns web-1-a uid-web-1-a", "k8s:apps/deployments ns web uid-web"}
		if !slices.Equal(named, want) {
			t.Errorf("subjects: %q", named)
		}
		// The sender may take the list in one frame or in two, so the order of the two that were listed is not asked.
		got := messages(sink.rows())
		slices.Sort(got)
		if !slices.Equal(got, []string{"a Deployment's", "a Pod's", "the Pod's again"}) {
			t.Errorf("rows: %q", got)
		}
		if sink.invalid != nil {
			t.Error(sink.invalid)
		}
		if len(sink.reported(sdk.SessionReady)) != 1 {
			t.Error("not ready")
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// The table of a session is bounded: the objects that were named longest ago are retired.
func TestAConnectionStreamRetiresTheObjectsThatItNamedLongAgo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		for i := range 3 * maxEventSubjects {
			name := "pod-" + strconv.Itoa(i)
			cluster.events.put(eventAbout("Pod", name, name, name, at))
			if i%100 == 99 {
				synctest.Wait()
			}
		}
		synctest.Wait()
		if held, _ := sink.tables.Entries(); held > maxEventSubjects {
			t.Errorf("subjects held: %d", held)
		}
		if len(sink.reported(sdk.SessionRetired)) == 0 {
			t.Error("nothing retired")
		}
		if sink.invalid != nil {
			t.Error(sink.invalid)
		}
		if got := len(sink.rows()); got != 3*maxEventSubjects {
			t.Errorf("rows: %d", got)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestAConnectionRowsReadIsUnsupported(t *testing.T) {
	p, cluster := withEvents(t)
	response, err := p.Query(t.Context(), rowsOfEvents(10, theConnection()))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Frames) != 1 || response.Frames[0].Meta.Status != sdk.StatusUnsupported {
		t.Errorf("frames: %+v", response.Frames)
	}
	if len(cluster.events.selectors) != 0 {
		t.Error("events were read")
	}
}

func TestAnExpiredWatchRelists(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "one", at.Add(-time.Minute)))
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.events.expire()
		time.Sleep(time.Minute)
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "two", "two", at))
		synctest.Wait()

		if lists, watches, open := cluster.events.requests(); lists != 2 || watches != 2 || open != 1 {
			t.Errorf("%d lists, %d watches, %d open", lists, watches, open)
		}
		// What was sent and has not changed is not sent again.
		if got := messages(sink.rows()); !slices.Equal(got, []string{"one", "two"}) {
			t.Errorf("rows: %q", got)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestASlowConsumerKeepsTheNewestOfEachEvent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{gate: make(chan struct{})}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		event := eventAbout("Pod", "web-1-a", "series", "restarting", at.Add(-time.Minute))
		for i := range 50 {
			event.Series = &corev1.EventSeries{Count: int32(i + 1), LastObservedTime: metav1.NewMicroTime(at)}
			cluster.events.put(event)
			synctest.Wait()
		}
		close(sink.gate)
		synctest.Wait()

		got := sink.rows()
		if len(got) > 2 || got[len(got)-1].count != 50 {
			t.Errorf("rows: %+v", got)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// What waits to be sent is bounded: the oldest go, and the frame that follows says that some were left out.
func TestWhatWaitsToBeSentIsBounded(t *testing.T) {
	s := &eventSession{pending: map[string]waiting{}, sent: map[string]sdk.Event{}, changed: make(chan struct{}, 1)}
	for i := range maxPendingEvents + 1 {
		event := eventAbout("Pod", "web-1-a", strconv.Itoa(i), "m", at.Add(time.Duration(i)*time.Second))
		s.hold(&event)
	}
	batch, _, dropped, _ := s.take()
	if len(batch) > maxPendingEvents || !dropped {
		t.Fatalf("%d held, dropped %v", len(batch), dropped)
	}
	if newest := batch[len(batch)-1].ID; newest != strconv.Itoa(maxPendingEvents) {
		t.Errorf("newest: %s", newest)
	}
}

func TestCloseStopsTheWatchOfEvents(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), &eventSink{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if _, _, open := cluster.events.requests(); open != 1 {
			t.Fatalf("open: %d", open)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		_, leased := cluster.holding()
		if _, _, open := cluster.events.requests(); open != 0 || leased != 0 {
			t.Errorf("closed: %d watches, %d leases", open, leased)
		}
	})
}

// stalledEvents is a sink that takes no report of an end until its context ends.
type stalledEvents struct {
	eventSink
	over chan struct{}
}

func (s *stalledEvents) Report(ctx context.Context, event sdk.SessionEvent) error {
	if event.Kind == sdk.SessionEnded {
		select {
		case <-ctx.Done():
		case <-s.over:
		}
	}
	return s.eventSink.Report(ctx, event)
}

func TestAStalledEventsReportHoldsNoClient(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &stalledEvents{over: make(chan struct{})}
		defer close(sink.over)
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.retire()
		synctest.Wait()
		if _, leased := cluster.holding(); leased != 0 {
			t.Errorf("leases held while the report waits: %d", leased)
		}
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		if err := session.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
	})
}

func TestAnEventsSessionEndsWithItsConnectionGeneration(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.retire()
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "late", "late", at))
		time.Sleep(time.Minute)
		synctest.Wait()

		ended := sink.reported(sdk.SessionEnded)
		if len(ended) != 1 || ended[0].Cause != sdk.EndConnectionLost {
			t.Errorf("ended: %+v", ended)
		}
		lists, watches, open := cluster.events.requests()
		_, leased := cluster.holding()
		if lists != 1 || watches != 1 || open != 0 || leased != 0 || len(sink.rows()) != 0 {
			t.Errorf("after: %d lists, %d watches, %d open, %d leases, %d rows", lists, watches, open, leased, len(sink.rows()))
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}
