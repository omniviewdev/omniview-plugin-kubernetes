package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

// The cluster answers a dry run with the next generation and stores nothing: the next change that is stored has that generation too, and must not find what was
// said of the template that was only tried.
func TestDryRunLeavesNoPodSecurityVerdict(t *testing.T) {
	gvr := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	deployment := func(generation int64, privileged bool) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{"apiVersion": "apps/v1", "kind": "Deployment",
			"metadata": map[string]any{"name": "web", "namespace": "selected", "uid": "uid-1", "resourceVersion": "opaque:9", "generation": generation},
			"spec": map[string]any{"template": map[string]any{"spec": map[string]any{"containers": []any{
				map[string]any{"name": "app", "image": "i", "securityContext": map[string]any{"privileged": privileged}},
			}}}}}}
	}
	backend := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{gvr: "DeploymentList"}, deployment(5, true))
	native := facts.NewNative("apps", "deployments", "Deployment", facts.NewKinds(0))
	backend.PrependReactor("update", "deployments", func(clienttesting.Action) (bool, runtime.Object, error) { return true, deployment(6, false), nil })
	// What the cluster writes of the metadata is not sent back.
	tried := deployment(5, false)
	unstructured.RemoveNestedField(tried.Object, "metadata", "generation")
	body, err := resourcev2.ValueFromNative(tried.Object)
	require.NoError(t, err)
	request := boundaryMutation(t, "update")
	request.Reference.Address.Type, request.Reference.Address.ID, request.Input, request.DryRun = "k8s:apps/deployments", "web", body, true

	_, err = NativeMutate(context.Background(), native, backend, gvr, "Deployment", true, []string{"update"}, request, boundaryRepresentation())
	require.NoError(t, err)

	stored := resourcev2.Derive[*unstructured.Unstructured](native.For("kubernetes", "host-authority"), deployment(6, true))
	require.Equal(t, "privileged", stored.Facts[facts.PodSecurity].StringMap["baseline"])
}
