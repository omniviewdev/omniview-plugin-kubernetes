package resourcers

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

type sourceTestEvent struct {
	observations []resource.SourceObservation
	changes      []resource.SourceChange
	coverage     resource.SourceCoverage
	continuity   string
	reset        *resource.SourceReset
	boundary     bool
}

type sourceTestEmitter struct {
	events chan sourceTestEvent
}

func (e *sourceTestEmitter) send(ctx context.Context, event sourceTestEvent) error {
	select {
	case e.events <- event:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (e *sourceTestEmitter) Snapshot(ctx context.Context, observations []resource.SourceObservation) error {
	return e.send(ctx, sourceTestEvent{observations: append([]resource.SourceObservation(nil), observations...)})
}
func (e *sourceTestEmitter) EndSnapshot(ctx context.Context, coverage resource.SourceCoverage, continuity string) error {
	return e.send(ctx, sourceTestEvent{boundary: true, coverage: coverage, continuity: continuity})
}
func (e *sourceTestEmitter) Changes(ctx context.Context, changes []resource.SourceChange, _ *resource.SourceCoverage) error {
	return e.send(ctx, sourceTestEvent{changes: append([]resource.SourceChange(nil), changes...)})
}
func (e *sourceTestEmitter) Reset(ctx context.Context, reason, message string) error {
	return e.send(ctx, sourceTestEvent{reset: &resource.SourceReset{Reason: reason, Message: message}})
}

func nextSourceTestEvent(t *testing.T, e *sourceTestEmitter) sourceTestEvent {
	t.Helper()
	select {
	case event := <-e.events:
		return event
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for source event")
		return sourceTestEvent{}
	}
}

func TestSourceSnapshotSpanEndsBeforeLiveStream(t *testing.T) {
	previous := otel.GetTracerProvider()
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		otel.SetTracerProvider(previous)
		require.NoError(t, provider.Shutdown(context.Background()))
	})

	client := newFakeClientSet(defaultGVRListKinds(), newTestPod("initial", "default"))
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 32)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- newBaseResourcer().Source(ctx, client, resource.SourceRequest{
			Target: testWatchTarget(), Representation: testWatchRepresentation(),
			Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems},
		}, emitter)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("source did not stop")
		}
	})

	for !nextSourceTestEvent(t, emitter).boundary {
	}
	require.Eventually(t, func() bool {
		for _, span := range exporter.GetSpans() {
			if span.Name == "kubernetes.source.snapshot" {
				return true
			}
		}
		return false
	}, time.Second, time.Millisecond)
	select {
	case <-done:
		t.Fatal("source ended before snapshot span was exported")
	default:
	}
}

func TestSourceSnapshotAndOrderedChanges(t *testing.T) {
	initial := newTestPodWithLabels("initial", "default", map[string]string{"app": "test"})
	initial.SetUID("initial-uid")
	initial.SetResourceVersion("1")
	cs := newFakeClientSet(defaultGVRListKinds(), initial)
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 32)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{Target: testWatchTarget(), Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}}, emitter)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("source did not stop")
		}
	})

	var snapshot []resource.SourceObservation
	for {
		event := nextSourceTestEvent(t, emitter)
		if event.boundary {
			require.Equal(t, resource.EnumerationExhausted, event.coverage.Enumeration)
			require.Equal(t, resource.ConsistencyBestEffort, event.coverage.Consistency)
			require.Equal(t, []string{"informer cache readiness is not a point-in-time snapshot", "startup events are reconciled by key, not by native revision handoff"}, event.coverage.Limitations)
			require.Equal(t, resource.ContinuityBestEffort, event.continuity)
			break
		}
		require.LessOrEqual(t, len(event.observations), resource.MaxSourceBatchItems)
		snapshot = append(snapshot, event.observations...)
	}
	require.Len(t, snapshot, 1)
	require.Equal(t, "initial", snapshot[0].Record.Reference.Address.ID)
	require.Equal(t, "initial-uid", *snapshot[0].Record.Reference.Incarnation)
	require.Equal(t, "1", *snapshot[0].Record.SourceRevision)
	record, err := watchRecord(testGVR, testWatchTarget(), testWatchRepresentation(), initial)
	require.NoError(t, err)
	require.Equal(t, resource.CompactSourceRecord(record), snapshot[0].Record)
	encoded, err := json.Marshal(snapshot[0].Record)
	require.NoError(t, err)
	require.NotContains(t, string(encoded), `"schema":`)
	require.NotNil(t, snapshot[0].Metadata)
	require.Equal(t, map[string]string{"app": "test"}, snapshot[0].Metadata.Labels)

	pods := cs.DynamicClient.Resource(testGVR).Namespace("default")
	created := newTestPod("created", "default")
	created.SetUID("created-uid")
	created.SetResourceVersion("10")
	_, err = pods.Create(ctx, created, metav1.CreateOptions{})
	require.NoError(t, err)
	first := nextSourceTestEvent(t, emitter)
	require.Len(t, first.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, first.changes[0].Kind)
	require.Equal(t, "10", *first.changes[0].Observation.Record.SourceRevision)
	// A replay with unchanged identity and resource version must not emit an update.
	_, err = pods.Update(ctx, created.DeepCopy(), metav1.UpdateOptions{})
	require.NoError(t, err)
	changed := created.DeepCopy()
	changed.SetResourceVersion("11")
	_, err = pods.Update(ctx, changed, metav1.UpdateOptions{})
	require.NoError(t, err)
	second := nextSourceTestEvent(t, emitter)
	require.Len(t, second.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, second.changes[0].Kind)
	require.Equal(t, "11", *second.changes[0].Observation.Record.SourceRevision)
	require.NoError(t, pods.Delete(ctx, "created", metav1.DeleteOptions{}))
	third := nextSourceTestEvent(t, emitter)
	require.Len(t, third.changes, 1)
	require.Equal(t, resource.SourceChangeRemove, third.changes[0].Kind)
	require.Equal(t, "created", third.changes[0].Reference.Address.ID)
	require.Equal(t, "created-uid", *third.changes[0].Reference.Incarnation)
	require.Equal(t, "11", *third.changes[0].SourceRevision)
}

// TestSourceInitialInventoryExceedsLiveQueue verifies every initial Pod identity
// survives the handoff without consuming live-change queue capacity.
func TestSourceInitialInventoryExceedsLiveQueue(t *testing.T) {
	objects := make([]runtime.Object, 20000)
	want := make(map[string]string, len(objects))
	namespaces := []string{"default", "other"}
	for i := range objects {
		name := fmt.Sprintf("pod-%05d", i)
		namespace := namespaces[i%len(namespaces)]
		objects[i] = newTestPod(name, namespace)
		want[name] = namespace
	}
	cs := newFakeClientSet(defaultGVRListKinds(), objects...)
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 32)}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	done := make(chan error, 1)
	target := testWatchTarget()
	target.Scope = resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &namespaces}}
	go func() {
		done <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{Target: target, Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}}, emitter)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("source did not stop")
		}
	})
	for {
		event := nextSourceTestEvent(t, emitter)
		require.Nil(t, event.reset, "initial inventory must not consume live-change queue capacity")
		for _, item := range event.observations {
			name := item.Record.Reference.Address.ID
			namespace, ok := want[name]
			require.True(t, ok, "unexpected or repeated Pod %q", name)
			require.Contains(t, item.Record.Reference.Address.Scope, resource.ScopeEntry{Dimension: "namespace", Value: namespace})
			delete(want, name)
		}
		if event.boundary {
			require.Empty(t, want, "snapshot must include every initial Pod exactly once")
			require.Equal(t, resource.EnumerationExhausted, event.coverage.Enumeration)
			break
		}
	}
	created := newTestPod("after-snapshot", "default")
	created.SetResourceVersion("2")
	_, err := cs.DynamicClient.Resource(testGVR).Namespace("default").Create(ctx, created, metav1.CreateOptions{})
	require.NoError(t, err)
	event := nextSourceTestEvent(t, emitter)
	require.Nil(t, event.reset)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind)
	require.Equal(t, "after-snapshot", event.changes[0].Observation.Record.Reference.Address.ID)
}

// An initial add that races with the snapshot is in the snapshot or in the live queue, and never ends the plugin.
func TestInitialAddsThatRaceWithTheSnapshotAreNotLost(t *testing.T) {
	const count = 500
	queue := newSourceQueue(sourceQueueCapacity)
	initial := &initialAdds{objects: make(map[string]*unstructured.Unstructured)}
	handler := initial.handler(t.Context(), makeSourceHandler(t.Context(), queue))
	half, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for i := range count {
			if i == count/2 {
				close(half)
			}
			handler.OnAdd(newTestPod(fmt.Sprintf("pod-%d", i), "default"), true)
		}
	}()
	<-half
	staging := initial.take()
	<-done
	handler.OnAdd(newTestPod("late", "default"), true)

	seen := make(map[string]int)
	for key := range staging {
		seen[key]++
	}
	live := queue.take()
	for _, event := range live {
		seen[event.object.GetNamespace()+"/"+event.object.GetName()]++
	}
	require.Len(t, seen, count+1)
	require.Len(t, live, count+1-len(staging), "each object comes once")
	require.Equal(t, "late", live[len(live)-1].object.GetName())
}

// TestSourceReconcilesQueuedStartupUpdate verifies that a queued informer update
// replaces the initial snapshot value before later live changes are published.
func TestSourceReconcilesQueuedStartupUpdate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		initial := newTestPodWithLabels("initial", "default", map[string]string{"phase": "initial"})
		initial.SetUID("initial-uid")
		initial.SetResourceVersion("1")
		cs := newFakeClientSet(defaultGVRListKinds(), initial)
		native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		probeBlocked := make(chan struct{})
		releaseProbe := make(chan struct{})
		native.PrependReactor("list", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
			if action.GetNamespace() != "other" {
				return false, nil, nil
			}
			select {
			case <-releaseProbe:
			default:
				close(probeBlocked)
				select {
				case <-releaseProbe:
				case <-ctx.Done():
					return true, nil, ctx.Err()
				}
			}
			return false, nil, nil
		})

		// Establish the first namespace's LIST/WATCH before the probe holds
		// the fake client's action mutex.
		lease, err := cs.AcquireInformer(ctx, "default", testGVR, cache.ResourceEventHandlerFuncs{})
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, lease.Close()) })
		synctest.Wait()
		require.True(t, lease.HasSynced())

		emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 32)}
		done := make(chan error, 1)
		target := testWatchTarget()
		namespaces := []string{"default", "other"}
		target.Scope = resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &namespaces}}
		go func() {
			done <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{Target: target, Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}}, emitter)
		}()
		t.Cleanup(func() {
			cancel()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Error("source did not stop")
			}
		})

		<-probeBlocked
		// Source has registered its first handler. Quiescence completes that
		// handler's initial ADD while the second probe prevents staging.
		synctest.Wait()
		require.Empty(t, emitter.events)
		updated := initial.DeepCopy()
		updated.SetResourceVersion("2")
		updated.SetLabels(map[string]string{"phase": "updated"})
		// Updating the tracker bypasses the blocked action mutex but still
		// delivers through the real fake watch, informer, and Source handler.
		require.NoError(t, native.Tracker().Update(testGVR, updated, "default"))
		// All watch and handler goroutines are now idle, so the update is
		// queued before Source can reach the staging drain.
		synctest.Wait()
		close(releaseProbe)

		var snapshot []resource.SourceObservation
		for {
			event := nextSourceTestEvent(t, emitter)
			require.Nil(t, event.reset)
			require.Empty(t, event.changes, "startup update must be reconciled into the snapshot")
			snapshot = append(snapshot, event.observations...)
			if event.boundary {
				require.Equal(t, resource.EnumerationExhausted, event.coverage.Enumeration)
				break
			}
		}
		require.Len(t, snapshot, 1)
		expected, err := watchRecord(testGVR, target, testWatchRepresentation(), updated)
		require.NoError(t, err)
		require.Equal(t, resource.CompactSourceRecord(expected), snapshot[0].Record)
		require.NotNil(t, snapshot[0].Metadata)
		require.Equal(t, updated.GetLabels(), snapshot[0].Metadata.Labels)

		created := newTestPod("after-snapshot", "default")
		created.SetResourceVersion("3")
		_, err = cs.DynamicClient.Resource(testGVR).Namespace("default").Create(ctx, created, metav1.CreateOptions{})
		require.NoError(t, err)
		event := nextSourceTestEvent(t, emitter)
		require.Nil(t, event.reset)
		require.Len(t, event.changes, 1)
		require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind)
		require.Equal(t, "after-snapshot", event.changes[0].Observation.Record.Reference.Address.ID)
		require.Equal(t, "3", *event.changes[0].Observation.Record.SourceRevision)
	})
}

func TestSourceForbidden(t *testing.T) {
	cs := newFakeClientSet(defaultGVRListKinds())
	cs.DynamicClient.(*fakedynamic.FakeDynamicClient).PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, k8serrors.NewForbidden(testGVR.GroupResource(), "", fmt.Errorf("denied"))
	})
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 1)}
	err := newBaseResourcer().Source(context.Background(), cs, resource.SourceRequest{Target: testWatchTarget(), Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}}, emitter)
	require.Equal(t, "FORBIDDEN", resource.ErrorCode(err))
	require.Empty(t, emitter.events)
}

func TestSourceCanonicalProbeErrors(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		code string
	}{
		{"method not allowed", k8serrors.NewMethodNotSupported(testGVR.GroupResource(), "list"), "UNSUPPORTED"},
		{"timeout", fmt.Errorf("list timed out: %w", context.DeadlineExceeded), "TIMEOUT"},
		{"unknown", fmt.Errorf("native failure"), "PROVIDER_ERROR"},
		{"classified", resource.NewError("RESOURCE_LIMIT", "too large"), "RESOURCE_LIMIT"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cs := newFakeClientSet(defaultGVRListKinds())
			cs.DynamicClient.(*fakedynamic.FakeDynamicClient).PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, nil, tc.err
			})
			emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 1)}
			err := newBaseResourcer().Source(context.Background(), cs, resource.SourceRequest{Target: testWatchTarget(), Representation: testWatchRepresentation()}, emitter)
			require.Equal(t, tc.code, resource.ErrorCode(err))
			require.Empty(t, emitter.events)
		})
	}
}

func TestSourceCanonicalConversionErrors(t *testing.T) {
	var nested any = "value"
	for range resource.MaxValueDepth + 1 {
		nested = []any{nested}
	}
	for _, tc := range []struct {
		name string
		body any
		code string
	}{
		{"oversized", nested, "RESOURCE_LIMIT"},
		{"unsupported", make(chan int), "UNSUPPORTED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cs := newFakeClientSet(defaultGVRListKinds())
			watcher := watch.NewRaceFreeFake()
			cs.DynamicClient.(*fakedynamic.FakeDynamicClient).PrependWatchReactor("pods", func(k8stesting.Action) (bool, watch.Interface, error) {
				return true, watcher, nil
			})
			emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 1)}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() {
				done <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{Target: testWatchTarget(), Representation: testWatchRepresentation()}, emitter)
			}()
			require.True(t, nextSourceTestEvent(t, emitter).boundary)
			pod := newTestPod("pod", "default")
			pod.Object["spec"] = tc.body
			watcher.Add(pod)
			select {
			case err := <-done:
				require.Equal(t, tc.code, resource.ErrorCode(err))
			case <-time.After(10 * time.Second):
				t.Fatal("source did not report conversion error")
			}
		})
	}
}

// liveSource runs a Source over the fake cluster until its snapshot ended, and
// returns the emitter that its changes arrive at.
func liveSource(t *testing.T, cs *clients.ClientSet) *sourceTestEmitter {
	t.Helper()
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 64)}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{
			Target: testWatchTarget(), Representation: testWatchRepresentation(),
			Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems},
		}, emitter)
	}()
	t.Cleanup(func() {
		cancel()
		require.ErrorIs(t, <-done, context.Canceled)
	})
	for !nextSourceTestEvent(t, emitter).boundary {
	}
	return emitter
}

// TestSourceSendsABurstOfChangesTogether verifies that more changes at once than
// the old queue held reach the host within one window, in order, with no reset.
func TestSourceSendsABurstOfChangesTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const burst = 5000
		cs := newFakeClientSet(defaultGVRListKinds())
		tracker := cs.DynamicClient.(*fakedynamic.FakeDynamicClient).Tracker()
		emitter := liveSource(t, cs)
		started := time.Now()
		for i := range burst {
			require.NoError(t, tracker.Create(testGVR, newTestPod(fmt.Sprintf("pod-%05d", i), "default"), "default"))
			if i%50 == 0 {
				synctest.Wait() // the fake watch holds 100 events
			}
		}
		messages, next := 0, 0
		for next < burst {
			event := nextSourceTestEvent(t, emitter)
			require.Nil(t, event.reset)
			messages++
			for _, change := range event.changes {
				require.Equal(t, fmt.Sprintf("pod-%05d", next), change.Observation.Record.Reference.Address.ID)
				next++
			}
		}
		require.LessOrEqual(t, time.Since(started), sourceChangeWindow)
		require.LessOrEqual(t, messages, 1+burst/resource.MaxSourceBatchItems+1)
	})
}

// TestSourceKeepsADeleteAndRecreateApart verifies what one window may merge: the
// states of one object, and never its creation or its deletion.
func TestSourceKeepsADeleteAndRecreateApart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pod := func(uid, version string) *unstructured.Unstructured {
			u := newTestPod("db-0", "default")
			u.SetUID(types.UID(uid))
			u.SetResourceVersion(version)
			return u
		}
		cs := newFakeClientSet(defaultGVRListKinds(), pod("first", "1"))
		tracker := cs.DynamicClient.(*fakedynamic.FakeDynamicClient).Tracker()
		emitter := liveSource(t, cs)
		// An isolated change is sent at once, and opens the window.
		require.NoError(t, tracker.Update(testGVR, pod("first", "2"), "default"))
		synctest.Wait()
		require.Len(t, emitter.events, 1)
		require.Equal(t, "2", *nextSourceTestEvent(t, emitter).changes[0].Observation.Record.SourceRevision)

		require.NoError(t, tracker.Update(testGVR, pod("first", "3"), "default"))
		require.NoError(t, tracker.Update(testGVR, pod("first", "4"), "default"))
		require.NoError(t, tracker.Delete(testGVR, "default", "db-0"))
		require.NoError(t, tracker.Create(testGVR, pod("second", "5"), "default"))
		require.NoError(t, tracker.Update(testGVR, pod("second", "6"), "default"))
		synctest.Wait()
		require.Empty(t, emitter.events, "the window is still open")

		changes := nextSourceTestEvent(t, emitter).changes
		require.Len(t, changes, 3)
		require.Equal(t, "4", *changes[0].Observation.Record.SourceRevision)
		require.Equal(t, resource.SourceChangeRemove, changes[1].Kind)
		require.Equal(t, "first", *changes[1].Reference.Incarnation)
		require.Equal(t, "second", *changes[2].Observation.Record.Reference.Incarnation)
		require.Equal(t, "6", *changes[2].Observation.Record.SourceRevision)
	})
}
