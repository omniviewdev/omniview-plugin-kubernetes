package resourcers

import (
	"context"
	"sync/atomic"
	"testing"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/tools/cache"
)

func droppedEvents(t *testing.T, reason string) float64 {
	t.Helper()
	metrics, _ := sdkdiag.Default().Snapshot()
	for _, m := range metrics {
		if m.GetName() != "omniview.plugin.self.source.events_dropped" {
			continue
		}
		for _, p := range m.GetPoints() {
			if len(p.GetAttrs()) == 1 && p.GetAttrs()[0].GetValue() == reason {
				return p.GetValue()
			}
		}
	}
	return 0
}

func TestSourceHandlerCountsWhatItDrops(t *testing.T) {
	pod := &unstructured.Unstructured{Object: map[string]any{"kind": "Pod", "metadata": map[string]any{"name": "a", "resourceVersion": "1"}}}
	before := map[string]float64{}
	reasons := []string{"unexpected_object_type", "unexpected_tombstone_type", "queue_overflow"}
	for _, r := range reasons {
		before[r] = droppedEvents(t, r)
	}
	expect := func(reason string, want float64) {
		t.Helper()
		if got := droppedEvents(t, reason) - before[reason]; got != want {
			t.Errorf("%s counted %v, want %v", reason, got, want)
		}
	}

	var overflow atomic.Bool
	events := make(chan sourceEvent, 1)
	handler := makeSourceHandler(context.Background(), events, &overflow)

	handler.OnAdd("not an object", false)                                            // unexpected object type
	handler.OnDelete(cache.DeletedFinalStateUnknown{Key: "a", Obj: "not an object"}) // unexpected tombstone type
	handler.OnUpdate(pod, "not an object")                                           // unexpected object type on update
	expect("unexpected_object_type", 2)
	expect("unexpected_tombstone_type", 1)
	expect("queue_overflow", 0)

	handler.OnAdd(pod, false) // fills the queue of one
	if overflow.Load() {
		t.Fatal("the queue overflowed before it was full")
	}
	handler.OnAdd(pod, false) // does not fit
	if !overflow.Load() {
		t.Fatal("overflow was not flagged")
	}
	expect("queue_overflow", 1)
	handler.OnAdd(pod, false) // after an overflow the source is resetting; further events are not counted again
	expect("queue_overflow", 1)
}
