package resource

import (
	"context"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/apimachinery/pkg/watch"
)

// scriptedDefinitions is a definition watch whose every open the test answers, with a stream or an error.
type scriptedDefinitions struct {
	t       *testing.T
	ctx     context.Context
	opens   chan metav1.ListOptions
	answers chan any
}

func (s *scriptedDefinitions) Watch(_ context.Context, options metav1.ListOptions) (watch.Interface, error) {
	select {
	case s.opens <- options:
	case <-s.ctx.Done():
		return nil, s.ctx.Err()
	}
	select {
	case answer := <-s.answers:
		if stream, ok := answer.(watch.Interface); ok {
			return stream, nil
		}
		err, _ := answer.(error)
		return nil, err
	case <-s.ctx.Done():
		return nil, s.ctx.Err()
	}
}

func (s *scriptedDefinitions) open() metav1.ListOptions { return <-s.opens }

func (s *scriptedDefinitions) stream() *watch.FakeWatcher {
	stream := watch.NewFakeWithChanSize(8, false)
	s.answers <- stream
	return stream
}

func definitionBookmark(revision string, initialEnd bool) *unstructured.Unstructured {
	bookmark := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition"}}
	bookmark.SetResourceVersion(revision)
	if initialEnd {
		bookmark.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
	}
	return bookmark
}

func scriptedDefinitionWatch(t *testing.T, script func(watched *scriptedDefinitions, holds func() []string, signals func() int32)) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		watched := &scriptedDefinitions{t: t, ctx: ctx, opens: make(chan metav1.ListOptions), answers: make(chan any)}
		hints := &nativeCRDHints{}
		var signalled atomic.Int32
		done := make(chan struct{})
		go func() {
			defer close(done)
			watchNativeRegistration(ctx, watched, func(bool) { signalled.Add(1) }, hints)
		}()
		defer func() { stop(); <-done }()
		script(watched, func() []string {
			held := []string{}
			for _, plural := range []string{"widgets", "gadgets"} {
				if hints.of(schema.GroupVersionResource{Group: "refresh.example", Version: "v1", Resource: plural}) != nil {
					held = append(held, plural)
				}
			}
			return held
		}, signalled.Load)
	})
}

func requireSnapshotRequest(t testing.TB, options metav1.ListOptions) {
	t.Helper()
	require.Empty(t, options.ResourceVersion)
	require.NotNil(t, options.SendInitialEvents)
	require.True(t, *options.SendInitialEvents)
	require.Equal(t, metav1.ResourceVersionMatchNotOlderThan, options.ResourceVersionMatch)
	require.True(t, options.AllowWatchBookmarks)
}

func TestNativeDefinitionWatchHoldsOnlyWhatItCanVouchFor(t *testing.T) {
	widgets := definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"}))
	gadgets := definitionObject(t, refreshDefinition("gadgets", map[string]string{"v1": "Two"}))
	scriptedDefinitionWatch(t, func(watched *scriptedDefinitions, holds func() []string, signals func() int32) {
		requireSnapshotRequest(t, watched.open())
		first := watched.stream()
		first.Add(widgets.DeepCopy())
		first.Add(gadgets.DeepCopy())
		first.Action(watch.Bookmark, definitionBookmark("10", true))
		synctest.Wait()
		require.Equal(t, []string{"widgets", "gadgets"}, holds())
		first.Stop()

		// A completed snapshot is resumed, not read again.
		resumed := watched.open()
		require.Equal(t, "10", resumed.ResourceVersion)
		require.Nil(t, resumed.SendInitialEvents)
		require.Empty(t, resumed.ResourceVersionMatch)
		watched.stream().Error(&apierrors.NewResourceExpired("too old").ErrStatus)

		// After a gap the widgets' deletion was never sent: a new snapshot says what there is, and replaces the old one only when it is complete.
		requireSnapshotRequest(t, watched.open())
		again := watched.stream()
		again.Add(gadgets.DeepCopy())
		synctest.Wait()
		require.Equal(t, []string{"widgets", "gadgets"}, holds())
		before := signals()
		again.Action(watch.Bookmark, definitionBookmark("11", true))
		synctest.Wait()
		require.Equal(t, []string{"gadgets"}, holds())
		require.Greater(t, signals(), before)
		again.Stop()

		// A refusal takes away what the watch said, and says the catalog changed.
		require.Equal(t, "11", watched.open().ResourceVersion)
		before = signals()
		watched.answers <- apierrors.NewForbidden(schema.GroupResource{Resource: "customresourcedefinitions"}, "", nil)
		synctest.Wait()
		require.Empty(t, holds())
		require.Greater(t, signals(), before)

		// A snapshot that did not complete is not resumed, and what it alone said does not outlive the next complete one.
		requireSnapshotRequest(t, watched.open())
		cut := watched.stream()
		cut.Add(widgets.DeepCopy())
		cut.Stop()
		requireSnapshotRequest(t, watched.open())
		whole := watched.stream()
		whole.Add(gadgets.DeepCopy())
		whole.Action(watch.Bookmark, definitionBookmark("20", true))
		synctest.Wait()
		require.Equal(t, []string{"gadgets"}, holds())

		// A refusal in the stream is a refusal too.
		whole.Error(&apierrors.NewForbidden(schema.GroupResource{Resource: "customresourcedefinitions"}, "", nil).ErrStatus)
		synctest.Wait()
		require.Empty(t, holds())
	})
}

// A definition that appears or goes is a change of the catalog whether or not any snapshot ever completes: publishing hints and saying so are apart.
func TestNativeDefinitionWatchSignalsWithoutBookmarks(t *testing.T) {
	widgets := definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"}))
	scriptedDefinitionWatch(t, func(watched *scriptedDefinitions, holds func() []string, signals func() int32) {
		watched.open()
		stream := watched.stream()
		synctest.Wait()
		for _, change := range []func(){
			func() { stream.Add(widgets.DeepCopy()) },
			func() { stream.Modify(widgets.DeepCopy()) },
			func() { stream.Delete(widgets.DeepCopy()) },
		} {
			before := signals()
			change()
			synctest.Wait()
			require.Greater(t, signals(), before)
			require.Empty(t, holds())
		}
		stream.Stop()
		requireSnapshotRequest(t, watched.open())
		watched.stream().Stop()
	})
}

// What was held before a gap goes when the snapshot that should replace it fails or ends without completing.
func TestNativeDefinitionWatchForgetsWhatItCannotResynchronise(t *testing.T) {
	widgets := definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"}))
	for name, fail := range map[string]func(*scriptedDefinitions){
		"the watch does not open": func(watched *scriptedDefinitions) {
			watched.answers <- apierrors.NewServiceUnavailable("not now")
		},
		"the watch ends first": func(watched *scriptedDefinitions) {
			stream := watched.stream()
			stream.Add(widgets.DeepCopy())
			stream.Stop()
		},
		"the watch reports an error": func(watched *scriptedDefinitions) {
			watched.stream().Error(&apierrors.NewInternalError(context.DeadlineExceeded).ErrStatus)
		},
		"the watch never completes": func(watched *scriptedDefinitions) {
			watched.stream() // the attempt's own deadline ends it
		},
	} {
		t.Run(name, func(t *testing.T) {
			scriptedDefinitionWatch(t, func(watched *scriptedDefinitions, holds func() []string, signals func() int32) {
				watched.open()
				first := watched.stream()
				first.Add(widgets.DeepCopy())
				first.Action(watch.Bookmark, definitionBookmark("10", true))
				synctest.Wait()
				first.Error(&apierrors.NewResourceExpired("too old").ErrStatus)
				requireSnapshotRequest(t, watched.open())
				require.Equal(t, []string{"widgets"}, holds())
				before := signals()
				fail(watched)
				requireSnapshotRequest(t, watched.open())
				require.Empty(t, holds())
				require.Greater(t, signals(), before)
				watched.stream()
			})
		})
	}
}

// A server without initial events answers a watch from now with what there is and then its bookmarks: the first one ends the snapshot.
func TestNativeDefinitionWatchWithoutInitialEvents(t *testing.T) {
	widgets := definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"}))
	scriptedDefinitionWatch(t, func(watched *scriptedDefinitions, holds func() []string, _ func() int32) {
		requireSnapshotRequest(t, watched.open())
		watched.answers <- apierrors.NewInvalid(schema.GroupKind{Kind: "ListOptions"}, "", field.ErrorList{field.Forbidden(field.NewPath("sendInitialEvents"), "forbidden")})
		plain := watched.open()
		require.Empty(t, plain.ResourceVersion)
		require.Nil(t, plain.SendInitialEvents)
		require.Empty(t, plain.ResourceVersionMatch)
		stream := watched.stream()
		stream.Add(widgets.DeepCopy())
		stream.Action(watch.Bookmark, definitionBookmark("5", false))
		synctest.Wait()
		require.Equal(t, []string{"widgets"}, holds())
		stream.Stop()
		require.Equal(t, "5", watched.open().ResourceVersion)
		watched.stream().Error(&apierrors.NewResourceExpired("too old").ErrStatus)
		fresh := watched.open()
		require.Empty(t, fresh.ResourceVersion)
		require.Nil(t, fresh.SendInitialEvents, "a server that refused initial events is not asked again")
		watched.stream().Stop()
	})
}
