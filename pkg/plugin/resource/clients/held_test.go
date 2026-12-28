package clients

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/tools/cache"
)

func heldClient(names ...string) (*ClientSet, *dynamicfake.FakeDynamicClient) {
	objects := make([]runtime.Object, len(names))
	for i, name := range names {
		pod := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"namespace": "team-a", "name": name}}}
		objects[i] = pod
	}
	backend := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{podsGVR: "PodList"}, objects...)
	return &ClientSet{DynamicClient: backend}, backend
}

func TestACoveredInterestJoinsTheSourceOfEveryNamespace(t *testing.T) {
	client, backend := heldClient("one")
	t.Cleanup(client.ShutdownInformers)
	require.False(t, client.Holds("team-a", podsGVR))
	wide, err := client.AcquireInformer(t.Context(), metav1.NamespaceAll, podsGVR, cache.ResourceEventHandlerFuncs{}, WithListProbe(passClassifier))
	require.NoError(t, err)
	require.True(t, wide.WaitForSync(t.Context()))
	require.Eventually(t, func() bool { return client.Holds("team-a", podsGVR) }, 5*time.Second, time.Millisecond)

	before := len(backend.Actions())
	covered, err := client.AcquireInformer(t.Context(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{}, WithListProbe(passClassifier), Covered())
	require.NoError(t, err)
	require.True(t, covered.WaitForSync(t.Context()))
	object, held := client.HeldObject("team-a", podsGVR, "one")
	require.True(t, held)
	require.Equal(t, "one", object.GetName())
	object, held = client.HeldObject("team-a", podsGVR, "two")
	require.True(t, held)
	require.Nil(t, object)
	require.Len(t, backend.Actions(), before, "the cluster was asked for what is held")

	// It is a lease like any other: the source stays when the wider reader leaves.
	require.NoError(t, wide.Close())
	require.True(t, client.Holds("team-a", podsGVR))
	require.NoError(t, covered.Close())
	require.False(t, client.Holds("team-a", podsGVR))
}

func TestAGuestHearsASourceAndNeverKeepsIt(t *testing.T) {
	client, _ := heldClient("one")
	t.Cleanup(client.ShutdownInformers)
	guest, err := client.JoinInformer("team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	require.Nil(t, guest, "nobody holds the pods")
	lease, err := client.AcquireInformer(t.Context(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{}, WithListProbe(passClassifier))
	require.NoError(t, err)
	require.Eventually(t, func() bool { return client.Holds("team-a", podsGVR) }, 5*time.Second, time.Millisecond)
	heard := make(chan string, 1)
	guest, err = client.JoinInformer("team-a", podsGVR, cache.ResourceEventHandlerFuncs{AddFunc: func(object any) { heard <- object.(*unstructured.Unstructured).GetName() }})
	require.NoError(t, err)
	require.True(t, guest.WaitForSync(t.Context()))
	require.Equal(t, "one", <-heard)
	require.NoError(t, lease.Close())
	<-guest.Ended()
	require.False(t, client.Holds("team-a", podsGVR))
}
