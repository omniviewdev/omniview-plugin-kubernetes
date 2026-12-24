package signals

import (
	"slices"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

// The warnings of a connection are selected by the server, and each row names the object that it is about in its id,
// which is all of it that a page is told.
func TestTheWarningsOfAConnectionAreSelectedByTheServerAndNameTheirObject(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		normal := eventAbout("Pod", "web-1-a", "pulled", "a Normal one", at.Add(-time.Minute))
		normal.Type = "Normal"
		cluster.events.put(normal)
		cluster.events.put(eventAbout("Deployment", "web", "two", "a Deployment's", at.Add(-time.Minute)))
		request := openEventsOf(theConnection())
		request.Signals = []string{signalWarnings}
		sink := &eventSink{}
		session, err := p.Open(t.Context(), request, sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()

		rows := sink.rows()
		if got := messages(rows); !slices.Equal(got, []string{"a Deployment's"}) {
			t.Fatalf("rows: %q", got)
		}
		if want := "two\napps/v1\nDeployment\nns\nweb"; rows[0].id != want {
			t.Errorf("id: %q, want %q", rows[0].id, want)
		}
		for _, selector := range cluster.events.selectors {
			if selector != "" && selector != "type=Warning" {
				t.Errorf("selector: %q", selector)
			}
		}
		if !slices.Contains(cluster.events.selectors, "type=Warning") {
			t.Errorf("the server was not asked for the warnings alone: %q", cluster.events.selectors)
		}
		if sink.invalid != nil {
			t.Error(sink.invalid)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// The warnings are of a connection or of one namespace of it: an object's events are the signal of events.
func TestTheWarningsOfAnObjectAreNotOpened(t *testing.T) {
	p, _ := withEvents(t)
	request := openEventsOf(webPodSubject())
	request.Signals = []string{signalWarnings}
	if _, err := p.Open(t.Context(), request, &eventSink{}); err == nil {
		t.Error("opened")
	}
	described, err := p.Describe(t.Context(), sdk.DescribeRequest{Connection: connection})
	if err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(described.Descriptors, func(d sdk.Descriptor) bool { return d.ID == signalWarnings })
	if i < 0 || !described.Descriptors[i].Applies.Connection ||
		!slices.Equal(described.Descriptors[i].Applies.Targets, []sdk.Target{{Provider: resourceProvider, Type: "k8s:/namespaces"}}) {
		t.Errorf("descriptors: %+v", described.Descriptors)
	}
}

// A row of an object's events names the container that the event is about, where its fieldPath names one.
func TestAnEventOfAContainerNamesItInItsID(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		for id, path := range map[string]string{
			"app": "spec.containers{app}", "init": "spec.initContainers{setup}", "debug": "spec.ephemeralContainers{shell}",
			"volume": "spec.volumes{data}", "none": "", "unnamed": "spec.containers[0]",
		} {
			event := eventAbout("Pod", "web-1-a", id, id, at.Add(-time.Minute))
			event.InvolvedObject.FieldPath = path
			cluster.events.put(event)
		}
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()

		var ids []string
		for _, row := range sink.rows() {
			ids = append(ids, row.id)
		}
		slices.Sort(ids)
		if want := []string{"app\napp", "debug\nshell", "init\nsetup", "none", "unnamed", "volume"}; !slices.Equal(ids, want) {
			t.Errorf("ids: %q, want %q", ids, want)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// The events are read of the core API: the built-in roles `view`, `edit` and `admin` allow `events` of it and not of
// events.k8s.io.
func TestEventsAreReadOfTheCoreAPI(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "a Pod's", at.Add(-time.Minute)))
		response, err := p.Query(t.Context(), rowsOfEvents(10, webPodSubject()))
		if err != nil {
			t.Fatal(err)
		}
		if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"a Pod's"}) {
			t.Fatalf("rows: %q", got)
		}
		session, err := p.Open(t.Context(), openEventsOf(webPodSubject()), &eventSink{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		for _, path := range cluster.events.paths {
			if path != "/api/v1/namespaces/ns/events" {
				t.Errorf("asked: %q", path)
			}
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// The warnings of one namespace are asked of that namespace alone, which a person whose rights are in it may read.
func TestTheWarningsOfANamespaceAreAskedOfIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.only = "/api/v1/namespaces/ns/events"
		cluster.events.put(eventAbout("Pod", "web-1-a", "one", "a Pod's", at.Add(-time.Minute)))
		request := openEventsOf(subject("k8s:/namespaces", "", "ns", ""))
		request.Signals = []string{signalWarnings}
		sink := &eventSink{}
		session, err := p.Open(t.Context(), request, sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		rows := sink.rows()
		if len(rows) != 1 || rows[0].id != "one\nv1\nPod\nns\nweb-1-a" {
			t.Errorf("rows: %+v", rows)
		}
		for _, selector := range cluster.events.selectors {
			if selector != "type=Warning" {
				t.Errorf("selector: %q", selector)
			}
		}
		if sink.invalid != nil || len(sink.reported(sdk.SessionReady)) != 1 {
			t.Error(sink.invalid, len(sink.reported(sdk.SessionReady)))
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// The events of a resource of the cluster are in the namespace `default`: a person who may not read them everywhere is
// asked for there.
func TestTheEventsOfAClusterResourceAreReadInDefaultWhenTheRestIsRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, cluster := withEvents(t)
		cluster.events.only = "/api/v1/namespaces/default/events"
		event := eventAbout("Node", "n1", "one", "a Node's", at.Add(-time.Minute))
		event.InvolvedObject.Namespace, event.InvolvedObject.UID = "", "n1"
		cluster.events.put(event)
		node := subject(resourceNodes, "", "n1", "uid-n1")

		response, err := p.Query(t.Context(), rowsOfEvents(10, node))
		if err != nil {
			t.Fatal(err)
		}
		if got := messages(rowsOf(response.Frames)); !slices.Equal(got, []string{"a Node's"}) {
			t.Errorf("read: %q", got)
		}
		sink := &eventSink{}
		session, err := p.Open(t.Context(), openEventsOf(node), sink)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if got := messages(sink.rows()); !slices.Equal(got, []string{"a Node's"}) {
			t.Errorf("followed: %q", got)
		}
		if _, watches, open := cluster.events.requests(); watches != 1 || open != 1 {
			t.Errorf("watches: %d, open: %d", watches, open)
		}
		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

// A session that can no longer follow says so in a row, which the page reads and does not list, and takes it back when
// it follows again: a host tells a page nothing of the state of a session's source.
func TestASessionThatStoppedFollowingSaysSoInARow(t *testing.T) {
	for name, asked := range map[string]struct {
		subject sdk.QuerySubject
		signal  string
	}{
		"an object's events": {webPodSubject(), signalEvents},
		"the warnings":       {theConnection(), signalWarnings},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				p, cluster := withEvents(t)
				request := openEventsOf(asked.subject)
				request.Signals = []string{asked.signal}
				sink := &eventSink{}
				session, err := p.Open(t.Context(), request, sink)
				if err != nil {
					t.Fatal(err)
				}
				synctest.Wait()
				states := func() []string {
					var out []string
					for _, row := range sink.rows() {
						if row.id == "stream-state" {
							out = append(out, row.message)
						}
					}
					return out
				}
				if got := states(); len(got) != 0 {
					t.Fatalf("says a state while it follows: %q", got)
				}
				cluster.events.mu.Lock()
				cluster.events.broken = "no"
				cluster.events.mu.Unlock()
				cluster.events.expire()
				time.Sleep(time.Minute)
				synctest.Wait()
				if got := states(); !slices.Equal(got, []string{"stopped"}) {
					t.Errorf("stopped: %q", got)
				}
				cluster.events.mu.Lock()
				cluster.events.broken = ""
				cluster.events.mu.Unlock()
				time.Sleep(time.Minute)
				synctest.Wait()
				if got := states(); !slices.Equal(got, []string{"stopped", "following"}) {
					t.Errorf("healed: %q", got)
				}
				if sink.invalid != nil {
					t.Error(sink.invalid)
				}
				if err := session.Close(t.Context()); err != nil {
					t.Fatal(err)
				}
			})
		})
	}
}
