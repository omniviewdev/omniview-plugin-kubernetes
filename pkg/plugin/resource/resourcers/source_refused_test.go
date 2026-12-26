package resourcers

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

// A watch that runs is not asked about rights again until it is opened again, after a cut. A read that is refused then ends the follow with the refusal, for a list and for the page of
// one object, which reads the list of its name: client-go would ask for ever and tell nobody, and the page would be said to be live over what nobody keeps current.
func TestAFollowWhoseReadsAreRefusedAfterItBeganEndsWithTheRefusal(t *testing.T) {
	for name, scope := range map[string]resource.QueryScope{
		"a list":              selection(oneOf("checkout"), nil),
		"the page of one Pod": selection(oneOf("checkout"), oneOf("cart-api")),
	} {
		t.Run(name, func(t *testing.T) {
			cs, _ := podsClient(t, checkoutPods()...)
			native, ok := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
			require.True(t, ok)
			var refused atomic.Bool
			streams := make(chan *watch.FakeWatcher, 8)
			native.PrependReactor("list", testGVR.Resource, func(k8stesting.Action) (bool, runtime.Object, error) {
				if refused.Load() {
					return true, nil, forbidden(testGVR, "")
				}
				return false, nil, nil
			})
			native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
				if refused.Load() {
					return true, nil, forbidden(testGVR, "")
				}
				stream := watch.NewFake()
				streams <- stream
				return true, stream, nil
			})
			target := testWatchTarget()
			target.Scope = scope
			emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 64)}
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			ended := make(chan error, 1)
			go func() {
				ended <- newBaseResourcer().Source(ctx, cs, resource.SourceRequest{Target: target, Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}}, emitter)
			}()
			for !nextSourceTestEvent(t, emitter).boundary {
			}
			stream := <-streams

			// The cut: the stream ends, and whatever is asked after it is refused.
			refused.Store(true)
			stream.Stop()

			err := <-ended
			require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
		})
	}
}

// One who may list and not watch goes on reading by LIST: the follow of a list does not end for the refused watch.
func TestAFollowOfOneWhoMayNotWatchGoesOn(t *testing.T) {
	cs, _ := podsClient(t, checkoutPods()...)
	native, ok := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	require.True(t, ok)
	var refused atomic.Bool
	streams := make(chan *watch.FakeWatcher, 8)
	native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
		if refused.Load() {
			return true, nil, forbidden(testGVR, "")
		}
		stream := watch.NewFake()
		streams <- stream
		return true, stream, nil
	})
	opened := openSource(t, newBaseResourcer(), cs, selection(oneOf("checkout"), nil))
	stream := <-streams

	refused.Store(true)
	updatePod(t, cs, "checkout", checkoutPods()[0], "2")
	stream.Stop()

	event := nextSourceTestEvent(t, opened.emitter)
	require.Equal(t, "2", *event.changes[0].Observation.Record.SourceRevision, "what the LIST reads again is told")
}
