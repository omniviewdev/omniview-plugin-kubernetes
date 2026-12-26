package resource

import (
	"context"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
	"slices"
	"testing"
)

func TestEditorCertificateRenewPreservesOtherStatusConditions(t *testing.T) {
	binding := editorTestBinding("cert-manager.io", "v1", "certificates", "Certificate", true)
	object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "cert-manager.io/v1", "kind": "Certificate", "metadata": map[string]any{"name": "tls", "namespace": "team", "resourceVersion": "7", "generation": int64(3)}, "status": map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "True", "reason": "Ready"}}, "revision": int64(2)}}}
	dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), object)
	request := resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "tls"}}, Input: editorTestValue(t, map[string]any{"operation": "renew", "resourceVersion": "7"})}
	_, err := editorCertManager(context.Background(), &clients.ClientSet{DynamicClient: dynamic}, binding, request, "team")
	if err != nil {
		t.Fatal(err)
	}
	result, err := dynamic.Resource(binding.GVR).Namespace("team").Get(context.Background(), "tls", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	conditions, _, _ := unstructured.NestedSlice(result.Object, "status", "conditions")
	revision, _, _ := unstructured.NestedInt64(result.Object, "status", "revision")
	if len(conditions) != 2 || conditions[0].(map[string]any)["type"] != "Ready" || conditions[1].(map[string]any)["reason"] != "ManuallyTriggered" || revision != 2 {
		t.Fatal("renewal erased existing status or did not trigger issuance")
	}
	for _, action := range dynamic.Actions() {
		if action.GetVerb() == "update" && action.GetSubresource() != "status" {
			t.Fatal("renewal bypassed status subresource")
		}
	}
}

func TestApprovingACertificateRequestIsNotTheWorkflowThatRenews(t *testing.T) {
	binding := editorTestBinding("cert-manager.io", "v1", "certificaterequests", "CertificateRequest", true)
	binding.Subresources["status"] = metav1.APIResource{Verbs: metav1.Verbs{"update"}}
	object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "cert-manager.io/v1", "kind": "CertificateRequest", "metadata": map[string]any{"name": "tls-1", "namespace": "team", "resourceVersion": "7"}, "spec": map[string]any{"issuerRef": map[string]any{"name": "ca"}}}}
	dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), object)
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
		review := action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = true
		return true, review, nil
	})
	client := &clients.ClientSet{DynamicClient: dynamic, KubeClient: kube}
	ask := func(action string) error {
		_, err := editorAction(context.Background(), client, binding, resourcev2.ActionRequest{Action: action, Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "tls-1", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}}}, Input: editorTestValue(t, map[string]any{"operation": "approve", "resourceVersion": "7"})})
		return err
	}

	// The host asks about it in its own window for a person only where it is access and no agent's: both are read, hidden or not.
	declared := editorActionDescriptors(binding)
	at := slices.IndexFunc(declared, func(d sdkaction.Descriptor) bool { return d.ID == "kubernetes.cert-manager-approval.v1" })
	require.GreaterOrEqual(t, at, 0)
	require.Equal(t, "access", declared[at].Group)
	require.NotNil(t, declared[at].Presentation)
	require.Equal(t, ptr.To(false), declared[at].Presentation.Agent)

	require.ErrorContains(t, ask("kubernetes.cert-manager.v1"), "Unsupported")
	require.NoError(t, ask("kubernetes.cert-manager-approval.v1"))

	result, err := dynamic.Resource(binding.GVR).Namespace("team").Get(context.Background(), "tls-1", metav1.GetOptions{})
	require.NoError(t, err)
	conditions, _, _ := unstructured.NestedSlice(result.Object, "status", "conditions")
	require.Len(t, conditions, 1)
	require.Equal(t, "Approved", conditions[0].(map[string]any)["type"])
}
