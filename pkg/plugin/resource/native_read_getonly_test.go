package resource

import (
	"context"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

// A role may allow get on an object and no list of its kind (`kubectl get` then works). A read that names the object reads it by GET when its List is
// refused.

func getOnlyClient(refusedGet bool, objects ...runtime.Object) *dynamicfake.FakeDynamicClient {
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{nativeTestGVR: "WidgetList"}, objects...)
	forbidden := func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(nativeTestGVR.GroupResource(), "", nil)
	}
	client.PrependReactor("list", "*", forbidden)
	if refusedGet {
		client.PrependReactor("get", "*", forbidden)
	}
	return client
}

func getOnlyWidget(namespace, name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "sample.example/v1", "kind": "Widget",
		"metadata": map[string]any{"namespace": namespace, "name": name, "uid": namespace + name, "resourceVersion": "7"},
	}}
}

func askedVerbs(client *dynamicfake.FakeDynamicClient) []string {
	out := []string{}
	for _, action := range client.Actions() {
		out = append(out, action.GetVerb())
	}
	return out
}

func TestAReadOfOneNamedObjectGetsItWhereItsListIsRefused(t *testing.T) {
	read := func(client *dynamicfake.FakeDynamicClient, namespaced bool, scope resourcev2.QueryScope) (resourcev2.SourcePage, error) {
		return NativeEnumerate(context.Background(), nil, client, nativeTestGVR, namespaced, nativeNameEnumerate(scope, 10), nativeTestRepresentation())
	}
	one := nativeTestSelection(values("team-a"), values("alpha"))

	t.Run("the object", func(t *testing.T) {
		client := getOnlyClient(false, getOnlyWidget("team-a", "alpha"))
		page, err := read(client, true, one)
		require.NoError(t, err)
		require.Equal(t, []string{"team-a/alpha"}, nativeChunkRecordKeys(page.Records))
		require.Nil(t, page.NextCursor)
		require.Equal(t, resourcev2.Count{Kind: "exact", Value: page.Count.Value}, page.Count)
		require.Equal(t, []string{"list", "get"}, askedVerbs(client))
	})

	t.Run("a cluster-scoped object", func(t *testing.T) {
		client := getOnlyClient(false, getOnlyWidget("", "alpha"))
		page, err := read(client, false, resourcev2.QueryScope{{Dimension: "name", Match: resourcev2.ScopeOneOf, Values: values("alpha")}})
		require.NoError(t, err)
		require.Equal(t, []string{"/alpha"}, nativeChunkRecordKeys(page.Records))
	})

	t.Run("no such object", func(t *testing.T) {
		page, err := read(getOnlyClient(false), true, one)
		require.NoError(t, err)
		require.Empty(t, page.Records)
		require.Nil(t, page.NextCursor)
	})

	t.Run("the GET is refused too", func(t *testing.T) {
		_, err := read(getOnlyClient(true, getOnlyWidget("team-a", "alpha")), true, one)
		require.True(t, apierrors.IsForbidden(err), "%v", err)
	})

	for name, scope := range map[string]resourcev2.QueryScope{
		"no name":                     nativeTestSelection(values("team-a"), nil),
		"a name and no one namespace": nativeTestSelection(nil, values("alpha")),
	} {
		t.Run("nothing is got for "+name, func(t *testing.T) {
			client := getOnlyClient(false, getOnlyWidget("team-a", "alpha"))
			_, err := read(client, true, scope)
			require.True(t, apierrors.IsForbidden(err), "%v", err)
			require.Equal(t, []string{"list"}, askedVerbs(client))
		})
	}
}
