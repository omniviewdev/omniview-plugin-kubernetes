package signals

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	eventsv1 "k8s.io/api/events/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

func nodeSubject(uid string) sdk.QuerySubject {
	s := subject(resourceNodes, "", "n1", uid)
	s.Subject.Reference.Address.Scope = []resourcev2.ScopeEntry{}
	return s
}

// nodeEvent is what a kubelet writes about its Node: the name for a UID and no apiVersion until 1.34, and from 1.35 no
// UID.
func nodeEvent(id, uid string) eventsv1.Event {
	event := eventAbout("Node", "n1", id, id, at.Add(-time.Minute))
	event.Namespace = "default"
	event.Regarding.APIVersion, event.Regarding.Namespace, event.Regarding.UID = "", "", k8stypes.UID(uid)
	return event
}

func readEvents(t *testing.T, p *provider, limit int, subjects ...sdk.QuerySubject) []sdk.Frame {
	t.Helper()
	response, err := p.Query(t.Context(), rowsOfEvents(limit, subjects...))
	if err != nil {
		t.Fatal(err)
	}
	if err := response.Validate(); err != nil {
		t.Fatal(err)
	}
	return response.Frames
}

func sorted(rows []shown) []string {
	out := messages(rows)
	slices.Sort(out)
	return out
}

func TestANodesEventsAreReadByItsName(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.put(nodeEvent("by name", "n1"))
	cluster.events.put(nodeEvent("by none", ""))
	cluster.events.put(nodeEvent("by uid", "uid-n1"))
	cluster.events.put(nodeEvent("of the Node before", "uid-old"))

	for name, asked := range map[string]sdk.QuerySubject{"with its UID": nodeSubject("uid-n1"), "without one": nodeSubject("")} {
		got := sorted(rowsOf(readEvents(t, p, 10, asked)))
		if !slices.Equal(got, []string{"by name", "by none", "by uid"}) {
			t.Errorf("%s: %q", name, got)
		}
	}
	for _, selector := range cluster.events.selectors {
		if selector != "regarding.kind=Node,regarding.name=n1" {
			t.Errorf("selector: %q", selector)
		}
	}
}

func TestANodesEventsOfAConnectionNameTheNode(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.put(nodeEvent("by name", "n1"))
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if got := messages(sink.rows()); !slices.Equal(got, []string{"by name"}) {
			t.Fatalf("rows: %q", got)
		}
		ref := sink.frames[0].Meta.Subjects[0].Subject.Reference
		if ref.Address.Type != resourceNodes || ref.Incarnation != nil {
			t.Errorf("subject: %+v %v", ref.Address, ref.Incarnation)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// A kubelet knows a static Pod by a UID of its own, which the mirror Pod is annotated with.
func TestAStaticPodsEventsAreReadByItsMirrorUIDToo(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.mirror = "mirror-hash"
	cluster.events.put(eventAbout("Pod", "web-1-a", "real", "real", at.Add(-time.Minute)))
	mirrored := eventAbout("Pod", "web-1-a", "kubelet", "kubelet", at.Add(-time.Minute))
	mirrored.Regarding.UID = "mirror-hash"
	cluster.events.put(mirrored)
	other := eventAbout("Pod", "web-1-a", "before", "before", at.Add(-time.Minute))
	other.Regarding.UID = "uid-before"
	cluster.events.put(other)

	got := sorted(rowsOf(readEvents(t, p, 10, webPodSubject())))
	if !slices.Equal(got, []string{"kubelet", "real"}) {
		t.Errorf("rows: %q", got)
	}
}

// A reference is of the object that its address names: the UID of another does not make its events this one's.
func TestEventsOfAReferenceThatNamesAnotherObjectAreNotShown(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.put(eventAbout("Pod", "web-1-a", "a", "of a", at.Add(-time.Minute)))
	wrong := []sdk.QuerySubject{
		subject(resourcePods, "ns", "web-1-b", "uid-web-1-a"),
		subject(resourcePods, "other", "web-1-a", "uid-web-1-a"),
		subject(resourceDeployments, "ns", "web-1-a", "uid-web-1-a"),
	}
	for i, asked := range wrong {
		if got := messages(rowsOf(readEvents(t, p, 10, asked))); len(got) != 0 {
			t.Errorf("%d: %q", i, got)
		}
	}
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(wrong[0]), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "a", "of a", at))
		synctest.Wait()
		if got := messages(sink.rows()); len(got) != 0 {
			t.Errorf("live: %q", got)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func truncated(frame sdk.Frame) bool { return len(frame.Meta.Truncated.Causes) != 0 }

// A kind that could not be looked up is asked again, and its events are sent then.
func TestEventsOfAKindThatCouldNotBeLookedUpAreSentLater(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.downs = 1
		cluster.events.put(eventAbout("Deployment", "web", "two", "a Deployment's", at.Add(-time.Minute)))
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if got := messages(sink.rows()); !slices.Equal(got, []string{"a Deployment's"}) {
			t.Errorf("rows: %q", got)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// A kind that no server serves cannot be named: the next frame says that something was left out.
func TestEventsThatCannotBeNamedMarkTheFrameAsCut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		unknown := eventAbout("Widget", "w", "widget", "a Widget's", at.Add(-time.Minute))
		unknown.Regarding.APIVersion = "apps/v1"
		cluster.events.put(unknown)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "a Pod's", at))
		synctest.Wait()
		if len(sink.frames) != 1 || !truncated(sink.frames[0]) {
			t.Errorf("frames: %+v", sink.frames)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// Where some of a read may be read and some may not, the rows are of the ones that may, the frame says that it is cut,
// and another says which were refused.
func TestPartlyRefusedRowsSayWhichSubjectsWereRefused(t *testing.T) {
	for name, message := range map[string]string{"rows beside": "of a", "nothing to read": ""} {
		p, cluster := withEvents(t)
		cluster.events.refusedSelector = "regarding.uid=uid-web-1-b"
		if message != "" {
			cluster.events.put(eventAbout("Pod", "web-1-a", "mine", message, at.Add(-time.Minute)))
		}
		refused := subject(resourcePods, "ns", "web-1-b", "uid-web-1-b")
		frames := readEvents(t, p, 10, webPodSubject(), refused)
		if len(frames) != 2 {
			t.Fatalf("%s: %+v", name, frames)
		}
		if frames[0].Meta.Status != sdk.StatusOK || !truncated(frames[0]) || frames[0].Rows != min(len(message), 1) {
			t.Errorf("%s, read: %+v", name, frames[0].Meta)
		}
		denied := frames[1].Meta
		if denied.Status != sdk.StatusDenied || len(denied.Subjects) != 1 || denied.Subjects[0].Subject.Reference.Address.ID != "web-1-b" {
			t.Errorf("%s, refused: %+v", name, denied)
		}
	}
}

func seen(event eventsv1.Event, last time.Time) eventsv1.Event {
	event.Series = &eventsv1.EventSeries{Count: 2, LastObservedTime: metav1.NewMicroTime(last)}
	return event
}

// The window holds an event by when it last happened, as the order does.
func TestTheWindowIsOfWhenAnEventLastHappened(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.put(seen(eventAbout("Pod", "web-1-a", "long", "long", at.Add(-2*time.Hour)), at.Add(-time.Minute)))
	cluster.events.put(seen(eventAbout("Pod", "web-1-a", "later", "later", at.Add(-10*time.Minute)), at.Add(time.Minute)))
	cluster.events.put(eventAbout("Pod", "web-1-a", "before", "before", at.Add(-2*time.Hour)))

	if got := messages(rowsOf(readEvents(t, p, 10, webPodSubject()))); !slices.Equal(got, []string{"long"}) {
		t.Errorf("rows: %q", got)
	}
}

// Two subjects of one object give each of its events once, and a copy takes no other's place under the limit.
func TestACopyOfAnEventTakesNoPlaceUnderTheLimit(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.put(eventAbout("Pod", "web-1-a", "one", "one", at.Add(-2*time.Minute)))
	cluster.events.put(eventAbout("Pod", "web-1-a", "two", "two", at.Add(-time.Minute)))

	frames := readEvents(t, p, 2, webPodSubject(), subject(resourcePods, "ns", "web-1-a", ""))
	if got := messages(rowsOf(frames)); !slices.Equal(got, []string{"two", "one"}) {
		t.Errorf("rows: %q", got)
	}
	if truncated(frames[0]) {
		t.Errorf("cut: %v", frames[0].Meta.Truncated)
	}
}

func TestARefusedWatchEndsTheSessionAsDenied(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.refusedWatch = true
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		ended := sink.reported(sdk.SessionEnded)
		if len(ended) != 1 || ended[0].Message != reasonEventsDenied {
			t.Errorf("ended: %+v", ended)
		}
		if _, watches, _ := cluster.events.requests(); watches != 1 {
			t.Errorf("watches: %d", watches)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// What asks the server what it serves ends with what asked: a read's deadline, and a session's close.
func TestDiscoveryEndsWithWhatAskedIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.stalled = true
		cluster.events.put(eventAbout("Deployment", "web", "two", "two", at))

		request := rowsOfEvents(10, subject(resourceDeployments, "ns", "web", ""))
		request.Deadline = time.Second
		started := time.Now()
		_, err := p.Query(t.Context(), request)
		if err == nil || time.Since(started) > time.Minute {
			t.Errorf("read: %v after %v", err, time.Since(started))
		}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), &eventSink{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		if err := session.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
		synctest.Wait()
		if _, leased := cluster.holding(); leased != 0 {
			t.Errorf("leases: %d", leased)
		}
	})
}

// After a watch that worked, what must be listed again waits no longer than the first time.
func TestTheRelistWaitStartsOverAfterAHealthyWatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		for i := range 4 {
			synctest.Wait()
			cluster.events.put(eventAbout("Pod", "web-1-a", strconv.Itoa(i), "m", at))
			synctest.Wait()
			cluster.events.expire()
			time.Sleep(firstRetry)
			synctest.Wait()
			if lists, _, _ := cluster.events.requests(); lists != i+2 {
				t.Fatalf("after %d expiries: %d lists", i+1, lists)
			}
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestOnlyTheMetadataOfAnObjectIsAskedFor(t *testing.T) {
	p, cluster := withEvents(t)
	readEvents(t, p, 10, subject(resourcePods, "ns", "web-1-a", ""))
	if len(cluster.accepted) == 0 || !strings.Contains(cluster.accepted[0], "as=PartialObjectMetadata") {
		t.Errorf("accept: %q", cluster.accepted)
	}
}

// An object with no UID has no events: an empty UID selects nothing, and not everything of the namespace.
func TestAnEmptyUIDSelectsNothing(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.unnamed = true
	cluster.events.put(eventAbout("Pod", "web-1-b", "b", "of b", at.Add(-time.Minute)))
	if got := messages(rowsOf(readEvents(t, p, 10, subject(resourcePods, "ns", "web-1-a", "")))); len(got) != 0 {
		t.Errorf("rows: %q", got)
	}
	if len(cluster.events.selectors) != 0 {
		t.Errorf("events were listed: %q", cluster.events.selectors)
	}
}

func TestTheTimesAndCountOfAnEventOfTheOldKindAreRead(t *testing.T) {
	event := eventAbout("Pod", "web-1-a", "old", "old", at)
	event.EventTime = metav1.MicroTime{}
	event.DeprecatedFirstTimestamp = metav1.NewTime(at.Add(-time.Hour))
	event.DeprecatedLastTimestamp = metav1.NewTime(at)
	event.DeprecatedCount = 7
	event.ReportingController, event.DeprecatedSource.Component = "", "kubelet"
	got := row(&event)
	if got.Time != at.Add(-time.Hour).UnixMicro() || got.Last != at.UnixMicro() || got.Count != 7 || got.Origin != "kubelet" {
		t.Errorf("row: %+v", got)
	}
}

func TestEveryPageOfAListIsReadUpToTheBound(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.page = 1
	for i := range 3 {
		cluster.events.put(eventAbout("Pod", "web-1-a", strconv.Itoa(i), strconv.Itoa(i), at.Add(-time.Minute)))
	}
	if got := sorted(rowsOf(readEvents(t, p, 10, webPodSubject()))); !slices.Equal(got, []string{"0", "1", "2"}) {
		t.Errorf("rows: %q", got)
	}
	cluster.events.endless = true
	before, _, _ := cluster.events.requests()
	frames := readEvents(t, p, 10, webPodSubject())
	if after, _, _ := cluster.events.requests(); after-before != eventPages {
		t.Errorf("lists: %d", after-before)
	}
	if !truncated(frames[0]) {
		t.Error("not said to be cut")
	}
}

func TestAWatchThatIsGoneAsItIsAskedRelists(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.gone = 1
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if lists, watches, open := cluster.events.requests(); lists != 2 || watches != 2 || open != 1 {
			t.Errorf("%d lists, %d watches, %d open", lists, watches, open)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestANameThatWouldLeaveItsPathIsNotRead(t *testing.T) {
	p, cluster := withEvents(t)
	for _, name := range []string{"..", "a/b", "a%2fb"} {
		_, err := p.Query(t.Context(), rowsOfEvents(10, subject(resourcePods, "ns", name, "")))
		if sdk.ProviderErrorKindOf(err) != sdk.FailUnsupported {
			t.Errorf("%q: %v", name, err)
		}
	}
	if len(cluster.accepted) != 0 {
		t.Error("an object was asked for")
	}
}

func TestACursorThatWasNotIssuedIsRefused(t *testing.T) {
	p, _ := withEvents(t)
	request := rowsOfEvents(10, webPodSubject())
	request.Window.Rows.Cursor = "next"
	if _, err := p.Query(t.Context(), request); sdk.ProviderErrorKindOf(err) != sdk.FailInvalid {
		t.Errorf("err: %v", err)
	}
}

func TestTheClustersWordsAreNotPassedOn(t *testing.T) {
	p, cluster := withEvents(t)
	cluster.events.broken = "secret words"
	_, err := p.Query(t.Context(), rowsOfEvents(10, webPodSubject()))
	if err == nil {
		t.Fatal("no error")
	}
	for ; err != nil; err = errors.Unwrap(err) {
		if strings.Contains(err.Error(), "secret") {
			t.Errorf("err: %v", err)
		}
	}
}

func TestAWatchResumesFromTheLastVersionAndAQuietOneWaits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "one", at))
		cluster.events.quiet = true
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), &eventSink{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if _, watches, _ := cluster.events.requests(); watches != 1 {
			t.Errorf("watches at once: %d", watches)
		}
		time.Sleep(firstRetry)
		synctest.Wait()
		cluster.events.mu.Lock()
		from := slices.Clone(cluster.events.from)
		cluster.events.mu.Unlock()
		if !slices.Equal(from, []string{"1", "1"}) {
			t.Errorf("from: %q", from)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestAWatchThatEndsGoesOnFromTheLastThatItSaid(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.ending = true
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), &eventSink{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "one", at))
		time.Sleep(firstRetry)
		synctest.Wait()
		time.Sleep(lastRetry)
		synctest.Wait()
		cluster.events.mu.Lock()
		from := slices.Clone(cluster.events.from)
		cluster.events.mu.Unlock()
		if len(from) < 2 || from[0] != "0" || from[len(from)-1] != "1" {
			t.Errorf("from: %q", from)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestTheVersionsThatWereSentAreBounded(t *testing.T) {
	s := &eventSession{pending: map[string]waiting{}, sent: map[string]sdk.Event{}, changed: make(chan struct{}, 1)}
	for i := range 4 * maxPendingEvents {
		event := eventAbout("Pod", "web-1-a", strconv.Itoa(i), "m", at)
		s.hold(&event)
		if i%100 == 0 {
			s.take()
		}
	}
	s.take()
	if len(s.sent) > 3*maxPendingEvents {
		t.Errorf("held: %d", len(s.sent))
	}
}

func TestTheKindsOfAVersionAreAskedOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(theConnection()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		for _, name := range []string{"one", "two", "three"} {
			cluster.events.put(eventAbout("Pod", name, name, name, at))
			synctest.Wait()
		}
		if cluster.discoveries != 1 {
			t.Errorf("discoveries: %d", cluster.discoveries)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestEventsOfAnothersSubjectAreNotServed(t *testing.T) {
	p, cluster := withEvents(t)
	foreign := webPodSubject()
	foreign.PluginID = "another"
	part := webPodSubject()
	part.Subject.Part = &resourcev2.Part{Kind: "container", Name: "app"}
	for name, asked := range map[string]sdk.QuerySubject{"another plugin's": foreign, "a part": part} {
		frames := readEvents(t, p, 10, asked)
		if len(frames) != 1 || frames[0].Meta.Status != sdk.StatusUnsupported {
			t.Errorf("%s: %+v", name, frames)
		}
		session, err := p.Open(t.Context(), openEventsOf(asked), &eventSink{})
		if err == nil {
			_ = session.Close(t.Context())
		}
		if sdk.ProviderErrorKindOf(err) != sdk.FailUnsupported {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(cluster.events.selectors) != 0 {
		t.Error("events were read")
	}
}
