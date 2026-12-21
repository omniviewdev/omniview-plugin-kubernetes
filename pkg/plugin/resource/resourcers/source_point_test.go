package resourcers

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

// A point read follows one object that the host names by its address (SourceRequest.Point). It reads the object by name (a GET) and follows it with
// a WATCH narrowed to its name, and it never LISTs: a person allowed to get and watch one object, and not to list its namespace, can follow it.

// pointRequest is the follow of one object: the scope that names it (its namespace, for a kind that has one, and its name) and its address.
func pointRequest(namespace, name string) resource.SourceRequest {
	target := testWatchTarget()
	address := resource.ResourceAddress{Provider: target.Provider, Authority: target.Authority, Type: target.Type, ID: name, Scope: []resource.ScopeEntry{}}
	if namespace != "" {
		target.Scope = append(target.Scope, resource.ScopeConstraint{Dimension: "namespace", Match: resource.ScopeOneOf, Values: oneOf(namespace)})
		address.Scope = append(address.Scope, resource.ScopeEntry{Dimension: "namespace", Value: namespace})
	}
	target.Scope = append(target.Scope, resource.ScopeConstraint{Dimension: "name", Match: resource.ScopeOneOf, Values: oneOf(name)})
	return resource.SourceRequest{Target: target, Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}, Point: &address}
}

func forbidden(gvr schema.GroupVersionResource, name string) error {
	return apierrors.NewForbidden(gvr.GroupResource(), name, errors.New("RBAC: access denied"))
}

// grantOnly makes the fake API server authorize as RBAC does for a role that names one object (resourceNames: [name]) with the verbs get and
// watch: a GET of that object, and a WATCH narrowed to it (the API server authorizes a WATCH whose field selector is metadata.name=<name> as a
// request for that name). Every LIST is refused, and so is every read of another object.
func grantOnly(t *testing.T, cs *clients.ClientSet, gvr schema.GroupVersionResource, name string) {
	t.Helper()
	native, ok := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	require.True(t, ok)
	native.PrependReactor("list", gvr.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, forbidden(gvr, "")
	})
	native.PrependReactor("get", gvr.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		if asked := action.(k8stesting.GetAction).GetName(); asked != name {
			return true, nil, forbidden(gvr, asked)
		}
		return false, nil, nil
	})
	native.PrependWatchReactor(gvr.Resource, func(action k8stesting.Action) (bool, watch.Interface, error) {
		if action.(k8stesting.WatchAction).GetWatchRestrictions().Fields.String() != "metadata.name="+name {
			return true, nil, forbidden(gvr, "")
		}
		return false, nil, nil
	})
}

// runSource runs a source that is expected to end by itself and returns what it emitted and how it ended.
func runSource(t *testing.T, base *KubernetesResourcerBase[MetaAccessor], cs *clients.ClientSet, request resource.SourceRequest) ([]sourceTestEvent, error) {
	t.Helper()
	emitter := &sourceTestEmitter{events: make(chan sourceTestEvent, 64)}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := base.Source(ctx, cs, request, emitter)
	close(emitter.events)
	var events []sourceTestEvent
	for event := range emitter.events {
		events = append(events, event)
	}
	return events, err
}

func TestPointFollowReadsItsObjectByGetAndFollowsItsNameWithoutListing(t *testing.T) {
	pods := checkoutPods()
	cs, traffic := podsClient(t, pods...)
	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, []string{"checkout/cart-api"}, opened.names())
	require.Equal(t, "cart-api-uid", *opened.snapshot[0].Record.Reference.Incarnation)
	traffic.awaitWatches(t, 1)

	lists, watches := traffic.asked()
	require.Empty(t, lists, "a point read never lists: not the namespace, and not the one name")
	require.Equal(t, []string{"metadata.name=cart-api"}, watches)
	require.Equal(t, []string{"checkout/cart-api"}, traffic.got(), "the object is read once, by name")

	updatePod(t, cs, "checkout", pods[1], "2")
	updatePod(t, cs, "staging", pods[3], "2")
	updatePod(t, cs, "checkout", pods[0], "2")
	event := nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1, "the namespace's other Pod and the namesake of another namespace are not followed")
	require.Equal(t, "cart-api", event.changes[0].Observation.Record.Reference.Address.ID)
	require.Equal(t, "2", *event.changes[0].Observation.Record.SourceRevision)
}

func TestPointFollowNeedsOnlyGetAndWatchOnItsName(t *testing.T) {
	pods := checkoutPods()
	cs, traffic := podsClient(t, pods...)
	grantOnly(t, cs, testGVR, "cart-api")

	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, []string{"checkout/cart-api"}, opened.names(), "a person who may not list the namespace still reads the object")
	traffic.awaitWatches(t, 1)
	updatePod(t, cs, "checkout", pods[0], "2")
	event := nextSourceTestEvent(t, opened.emitter)
	require.Equal(t, "2", *event.changes[0].Observation.Record.SourceRevision, "and follows it")

	// The same person's read of the collection of that name is a LIST, which the role does not grant.
	target := testWatchTarget()
	target.Scope = selection(oneOf("checkout"), oneOf("cart-api"))
	_, err := runSource(t, newBaseResourcer(), cs, resource.SourceRequest{Target: target, Representation: testWatchRepresentation(), Limits: resource.SourceLimits{MaxBatchItems: resource.MaxSourceBatchItems}})
	require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
}

// A person may get the object and not watch it. The page has the object, from a snapshot that the source then says it cannot follow: the source
// ends with the denial, once, and opens nothing more.
func TestPointFollowWhoseWatchIsRefusedDeliversItsSnapshotThenTheDenial(t *testing.T) {
	cs, traffic := podsClient(t, checkoutPods()...)
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	native.PrependReactor("list", testGVR.Resource, func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, forbidden(testGVR, "")
	})
	var refused atomic.Int32
	native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
		refused.Add(1)
		return true, nil, forbidden(testGVR, "cart-api")
	})

	events, err := runSource(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
	var snapshot []resource.SourceObservation
	boundaries := 0
	for _, event := range events {
		require.Nil(t, event.reset)
		require.Empty(t, event.changes)
		snapshot = append(snapshot, event.observations...)
		if event.boundary {
			boundaries++
			require.Equal(t, resource.EnumerationExhausted, event.coverage.Enumeration)
		}
	}
	require.Equal(t, 1, boundaries, "one complete snapshot")
	require.Len(t, snapshot, 1)
	require.Equal(t, "cart-api", snapshot[0].Record.Reference.Address.ID)
	require.Equal(t, "cart-api-uid", *snapshot[0].Record.Reference.Incarnation)

	lists, _ := traffic.asked()
	require.Empty(t, lists)
	require.Equal(t, []string{"checkout/cart-api"}, traffic.got(), "one read of the object")
	require.Equal(t, int32(1), refused.Load(), "one watch was asked for, and none again once it was refused")
}

func TestPointFollowWhoseGetIsRefusedIsDeniedBeforeAnySnapshot(t *testing.T) {
	cs, _ := podsClient(t, checkoutPods()...)
	grantOnly(t, cs, testGVR, "payment")
	events, err := runSource(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, "FORBIDDEN", resource.ErrorCode(err), "%v", err)
	require.Empty(t, events)
}

func TestPointFollowOfAnObjectThatIsNotThereYetStartsEmptyAndFollowsItsCreation(t *testing.T) {
	cs, traffic := podsClient(t, checkoutPods()...)
	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "ghost"))
	require.Empty(t, opened.snapshot, "a complete, empty snapshot: the object is not there")
	traffic.awaitWatches(t, 1)
	lists, _ := traffic.asked()
	require.Empty(t, lists)

	_, err := cs.DynamicClient.Resource(testGVR).Namespace("checkout").Create(context.Background(), withRevision(newTestPod("ghost", "checkout"), "ghost-uid", "1"), metav1.CreateOptions{})
	require.NoError(t, err)
	event := nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind)
	require.Equal(t, "ghost", event.changes[0].Observation.Record.Reference.Address.ID)
	require.Equal(t, "ghost-uid", *event.changes[0].Observation.Record.Reference.Incarnation)
}

func TestPointFollowSeesItsObjectDeletedAndMadeAgainUnderANewIncarnation(t *testing.T) {
	cs, traffic := podsClient(t, checkoutPods()...)
	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	traffic.awaitWatches(t, 1)

	require.NoError(t, cs.DynamicClient.Resource(testGVR).Namespace("checkout").Delete(context.Background(), "cart-api", metav1.DeleteOptions{}))
	event := nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeRemove, event.changes[0].Kind)
	require.Equal(t, "cart-api-uid", *event.changes[0].Reference.Incarnation)

	_, err := cs.DynamicClient.Resource(testGVR).Namespace("checkout").Create(context.Background(), withRevision(newTestPod("cart-api", "checkout"), "cart-api-uid-2", "3"), metav1.CreateOptions{})
	require.NoError(t, err)
	event = nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeUpsert, event.changes[0].Kind)
	require.Equal(t, "cart-api-uid-2", *event.changes[0].Observation.Record.Reference.Incarnation)
}

// A watch that ends with no revision to resume from is not opened again from nothing, which would miss what happened in between: the object is
// read again (a watch, then a GET), so a deletion made while no watch was open still reaches the page.
func TestPointFollowReadsItsObjectAgainWhenItsWatchEndsWithNoRevision(t *testing.T) {
	cs, traffic := podsClient(t, checkoutPods()...)
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	first := watch.NewFake()
	var watches atomic.Int32
	native.PrependWatchReactor(testGVR.Resource, func(k8stesting.Action) (bool, watch.Interface, error) {
		if watches.Add(1) == 1 {
			return true, first, nil
		}
		return false, nil, nil
	})
	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, []string{"checkout/cart-api"}, opened.names())

	// The first watch says what a watch from no revision says: the object as it is (an ADDED, which moves no revision forward), here a change made
	// after the GET.
	first.Add(withRevision(newTestPod("cart-api", "checkout"), "cart-api-uid", "2"))
	event := nextSourceTestEvent(t, opened.emitter)
	require.Equal(t, "2", *event.changes[0].Observation.Record.SourceRevision)
	// Deleted while the first watch is closing: no watch sees it.
	require.NoError(t, cs.DynamicClient.Resource(testGVR).Namespace("checkout").Delete(context.Background(), "cart-api", metav1.DeleteOptions{}))
	first.Stop()

	event = nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, resource.SourceChangeRemove, event.changes[0].Kind)
	require.Equal(t, "cart-api-uid", *event.changes[0].Reference.Incarnation)
	traffic.awaitWatches(t, 1)
	lists, narrowed := traffic.asked()
	require.Empty(t, lists, "the object was read again by name, not listed")
	require.Equal(t, []string{"metadata.name=cart-api"}, narrowed)
	require.Equal(t, []string{"checkout/cart-api", "checkout/cart-api"}, traffic.got())
}

func TestPointFollowOfAClusterScopedObject(t *testing.T) {
	nodes := []*unstructured.Unstructured{withRevision(newTestNode("worker-1"), "worker-1-uid", "1"), withRevision(newTestNode("worker-2"), "worker-2-uid", "1")}
	cs := newFakeClientSet(map[schema.GroupVersionResource]string{testNodesGVR: "NodeList"}, nodes[0], nodes[1])
	traffic := serveFieldSelectors(t, cs, testNodesGVR, "Node")
	grantOnly(t, cs, testNodesGVR, "worker-2")
	base := NewKubernetesResourcerBase[MetaAccessor](zap.NewNop().Sugar(), testNodesGVR)

	opened := openSourceRequest(t, base, cs, pointRequest("", "worker-2"))
	require.Equal(t, []string{"/worker-2"}, opened.names())
	traffic.awaitWatches(t, 1)
	lists, watches := traffic.asked()
	require.Empty(t, lists)
	require.Equal(t, []string{"metadata.name=worker-2"}, watches)
	require.Equal(t, []string{"/worker-2"}, traffic.got())

	_, err := cs.DynamicClient.Resource(testNodesGVR).Update(context.Background(), withRevision(nodes[0].DeepCopy(), "worker-1-uid", "2"), metav1.UpdateOptions{})
	require.NoError(t, err)
	_, err = cs.DynamicClient.Resource(testNodesGVR).Update(context.Background(), withRevision(nodes[1].DeepCopy(), "worker-2-uid", "2"), metav1.UpdateOptions{})
	require.NoError(t, err)
	event := nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, "worker-2", event.changes[0].Observation.Record.Reference.Address.ID)
}

// An API server that ignores the field selector of a watch (an aggregated API may) streams the namespace. The point read still forwards its object and no other.
func TestPointFollowForwardsOnlyItsObjectWhateverTheServerStreams(t *testing.T) {
	pods := checkoutPods()
	objects := make([]runtime.Object, 0, len(pods))
	for _, pod := range pods {
		objects = append(objects, pod)
	}
	cs := newFakeClientSet(defaultGVRListKinds(), objects...)
	established := make(chan struct{}, 1)
	native := cs.DynamicClient.(*fakedynamic.FakeDynamicClient)
	native.PrependWatchReactor(testGVR.Resource, func(action k8stesting.Action) (bool, watch.Interface, error) {
		upstream, err := native.Tracker().Watch(testGVR, action.GetNamespace())
		select {
		case established <- struct{}{}:
		default:
		}
		return true, upstream, err
	})
	opened := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, []string{"checkout/cart-api"}, opened.names())
	<-established

	updatePod(t, cs, "checkout", pods[1], "2")
	updatePod(t, cs, "checkout", pods[0], "2")
	event := nextSourceTestEvent(t, opened.emitter)
	require.Len(t, event.changes, 1)
	require.Equal(t, "cart-api", event.changes[0].Observation.Record.Reference.Address.ID)
}

func TestPointFollowsOfOneObjectShareOneNativeWatch(t *testing.T) {
	pods := checkoutPods()
	cs, traffic := podsClient(t, pods...)
	first := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	traffic.awaitWatches(t, 1)
	second := openSourceRequest(t, newBaseResourcer(), cs, pointRequest("checkout", "cart-api"))
	require.Equal(t, []string{"checkout/cart-api"}, second.names())
	_, watches := traffic.asked()
	require.Len(t, watches, 1, "two pages on one Pod are one watch on the API server")
	require.Equal(t, []string{"checkout/cart-api", "checkout/cart-api"}, traffic.got(), "each read asks whether the object may be read")

	updatePod(t, cs, "checkout", pods[0], "2")
	for _, source := range []openedSource{first, second} {
		event := nextSourceTestEvent(t, source.emitter)
		require.Equal(t, "2", *event.changes[0].Observation.Record.SourceRevision)
	}
}
