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

// The warnings are of a whole connection: an object's events are the signal of events.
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
	if i < 0 || !described.Descriptors[i].Applies.Connection || len(described.Descriptors[i].Applies.Targets) != 0 {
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
			event.Regarding.FieldPath = path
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
