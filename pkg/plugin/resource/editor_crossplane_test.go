package resource

import (
	"context"
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

func activationFixture(t *testing.T, allowed bool) (*clients.ClientSet, nativeType, resourcev2.ActionRequest) {
	t.Helper()
	binding := editorTestBinding("pkg.crossplane.io", "v1", "providerrevisions", "ProviderRevision", false)
	binding.API.Verbs = metav1.Verbs{"get", "list", "patch"}
	controller := true
	owner := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "pkg.crossplane.io/v1", "kind": "Provider", "metadata": map[string]any{"name": "provider", "uid": "owner-uid", "resourceVersion": "owner-1"}, "spec": map[string]any{"revisionActivationPolicy": "Manual"}}}
	revision := func(name, uid, state string) *unstructured.Unstructured {
		object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "pkg.crossplane.io/v1", "kind": "ProviderRevision", "metadata": map[string]any{"name": name, "uid": uid, "resourceVersion": "1"}, "spec": map[string]any{"desiredState": state, "package": "private-registry/credential-sensitive-package"}}}
		object.SetOwnerReferences([]metav1.OwnerReference{{APIVersion: "pkg.crossplane.io/v1", Kind: "Provider", Name: "provider", UID: "owner-uid", Controller: &controller}})
		return object
	}
	dynamic := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{binding.GVR: "ProviderRevisionList"}, owner, revision("next", "next-uid", "Inactive"), revision("previous", "previous-uid", "Active"))
	kube := kubefake.NewSimpleClientset()
	kube.PrependReactor("create", "selfsubjectaccessreviews", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, &authorizationv1.SelfSubjectAccessReview{Status: authorizationv1.SubjectAccessReviewStatus{Allowed: allowed}}, nil
	})
	request := resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "next"}}, Action: crossplaneActivationProtocol, Input: editorTestValue(t, map[string]any{"phase": "preview"})}
	return &clients.ClientSet{DynamicClient: dynamic, KubeClient: kube}, binding, request
}

func reviewedActivationRequest(t *testing.T, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) resourcev2.ActionRequest {
	t.Helper()
	plan, err := editorAction(t.Context(), client, binding, request)
	require.NoError(t, err)
	changes := plan.Map["changes"].List
	confirmed := make([]resourcev2.Value, 0, len(changes))
	for _, change := range changes {
		confirmed = append(confirmed, resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"name":            change.Map["name"],
			"uid":             change.Map["uid"],
			"resourceVersion": change.Map["resourceVersion"],
		}})
	}
	request.Action = "kubernetes.crossplane-apply.v1"
	request.Input = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
		"phase":     {Kind: "string", String: "execute"},
		"plan":      plan,
		"confirmed": {Kind: "list", List: confirmed},
	}}
	return request
}

func activationPatchNames(client *clients.ClientSet) []string {
	var names []string
	for _, call := range client.DynamicClient.(*dynamicfake.FakeDynamicClient).Actions() {
		if patch, ok := call.(clienttesting.PatchAction); ok {
			names = append(names, patch.GetName())
		}
	}
	return names
}

func TestCrossplaneActivationReviewsEveryChangeAndTransitionsSiblingFirst(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	plan := request.Input.Map["plan"].Map
	changes := plan["changes"].List
	require.Len(t, changes, 2)
	require.Equal(t, "previous", changes[0].Map["name"].String)
	require.Equal(t, "Inactive", changes[0].Map["to"].String)
	require.Equal(t, "next", changes[1].Map["name"].String)
	require.False(t, plan["atomic"].Bool)
	require.Empty(t, activationPatchNames(client), "review must not apply a patch")
	reviews := client.KubeClient.(*kubefake.Clientset).Actions()
	require.Len(t, reviews, 2)
	for i, name := range []string{"previous", "next"} {
		require.True(t, reviews[i].Matches("create", "selfsubjectaccessreviews"))
		review := reviews[i].(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		require.Equal(t, &authorizationv1.ResourceAttributes{Group: "pkg.crossplane.io", Version: "v1", Resource: "providerrevisions", Name: name, Verb: "patch"}, review.Spec.ResourceAttributes)
	}

	result, err := editorAction(t.Context(), client, binding, request)
	if err != nil {
		t.Fatal(err)
	}
	if result.Map["status"].String != "completed" || len(result.Map["applied"].List) != 2 || len(result.Map["pending"].List) != 0 {
		t.Fatal("activation transition incomplete")
	}
	require.Equal(t, []string{"previous", "next"}, activationPatchNames(client))
	for name, want := range map[string]string{"next": "Active", "previous": "Inactive"} {
		object, getErr := client.DynamicClient.Resource(binding.GVR).Get(context.Background(), name, metav1.GetOptions{})
		if getErr != nil || activationState(object) != want {
			t.Fatal("wrong revision state")
		}
	}
}

func TestCrossplaneActivationRejectsOwnerPolicyRaceBeforeAnyPatch(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	owners := client.DynamicClient.Resource(binding.GVR.GroupVersion().WithResource("providers"))
	owner, err := owners.Get(context.Background(), "provider", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	owner.SetResourceVersion("owner-2")
	_ = unstructured.SetNestedField(owner.Object, "Automatic", "spec", "revisionActivationPolicy")
	if _, err = owners.Update(context.Background(), owner, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	_, err = editorAction(t.Context(), client, binding, request)
	require.Error(t, err, "activation must reject an owner policy race")
	require.Empty(t, activationPatchNames(client), "stale plan must not patch any revision")
}

func TestCrossplaneActivationDeniedPreviewNeverMutates(t *testing.T) {
	client, binding, request := activationFixture(t, false)
	_, err := editorAction(t.Context(), client, binding, request)
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	require.Empty(t, activationPatchNames(client), "denied review must not patch any revision")
}

func TestCrossplaneActivationReportsPartialFailureWithoutSuccessOrDiagnostics(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("patch", "providerrevisions", func(action clienttesting.Action) (bool, runtime.Object, error) {
		if action.(clienttesting.PatchAction).GetName() == "next" {
			return true, nil, apierrors.NewForbidden(binding.GVR.GroupResource(), "next", errors.New("private diagnostic"))
		}
		return false, nil, nil
	})
	_, err := editorAction(t.Context(), client, binding, request)
	requireHalfActivated(t, err, "Stopped half way. Now inactive: previous. Not changed: next. Kubernetes rejected or could not complete this operation. Review the revisions again before you go on.")
	require.False(t, unknownOutcome(err), "what was done is known")
	require.NotContains(t, err.Error(), "private diagnostic")
}

// requireHalfActivated holds an activation that did a part to an error that says which, and that never claims that nothing was written.
func requireHalfActivated(t *testing.T, err error, message string) {
	t.Helper()
	var failure *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &failure)
	require.Equal(t, "PARTIAL_RESULT", resourcev2.ErrorCode(err))
	require.Equal(t, message, failure.Message)
	require.False(t, resourcev2.IsWriteRefused(err))
}

func TestCrossplaneActivationSaysWhatWasDoneWhereItCannotTellTheRest(t *testing.T) {
	for name, tc := range map[string]struct {
		patch   func(client *clients.ClientSet, name string) (bool, runtime.Object, error)
		message string
		unknown bool
	}{
		"the answer of the second change is lost": {func(_ *clients.ClientSet, name string) (bool, runtime.Object, error) {
			return name == "next", nil, context.DeadlineExceeded
		}, "Stopped half way. Now inactive: previous. It is not known whether next was changed. Review the revisions again before you go on.", true},
		"another change comes in between": {func(client *clients.ClientSet, _ string) (bool, runtime.Object, error) {
			client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("get", "providers", func(clienttesting.Action) (bool, runtime.Object, error) {
				return true, &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"uid": "another"}}}, nil
			})
			return false, nil, nil
		}, "Stopped half way. Now inactive: previous. Not changed: next. Package owner or activation policy changed. Review the revisions again before you go on.", false},
		"the check after the last change fails": {func(client *clients.ClientSet, name string) (bool, runtime.Object, error) {
			if name == "next" {
				client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("list", "providerrevisions", func(clienttesting.Action) (bool, runtime.Object, error) {
					return true, nil, errors.New("private diagnostic")
				})
			}
			return false, nil, nil
		}, "Every change was made, but the check after them failed. Now inactive: previous. Now active: next. Kubernetes rejected or could not complete this operation. Review the revisions again before you go on.", false},
	} {
		t.Run(name, func(t *testing.T) {
			client, binding, request := activationFixture(t, true)
			request = reviewedActivationRequest(t, client, binding, request)
			client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("patch", "providerrevisions", func(action clienttesting.Action) (bool, runtime.Object, error) {
				return tc.patch(client, action.(clienttesting.PatchAction).GetName())
			})
			_, err := editorAction(t.Context(), client, binding, request)
			requireHalfActivated(t, err, tc.message)
			require.Equal(t, tc.unknown, unknownOutcome(err))
		})
	}
}

func TestCrossplaneActivationThatChangedNothingEndsAsItsCause(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("patch", "providerrevisions", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(binding.GVR.GroupResource(), "previous", errors.New("private diagnostic"))
	})
	_, err := editorAction(t.Context(), client, binding, request)
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	require.True(t, resourcev2.IsWriteRefused(err), "nothing was written")
	require.NotContains(t, err.Error(), "private diagnostic")
}

func TestCrossplaneActivationRetainsUncertainRevisionWithoutRetry(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("patch", "providerrevisions", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("lost patch response")
	})

	_, err := editorAction(t.Context(), client, binding, request)
	require.True(t, unknownOutcome(err), "%v", err)
	require.NotContains(t, err.Error(), "lost patch response")
	require.Equal(t, []string{"previous"}, activationPatchNames(client))
}

func TestCrossplaneActivationRequiresEveryUIDRevisionConfirmation(t *testing.T) {
	for _, tc := range []struct {
		name string
		key  string
		code string
	}{
		{"missing confirmation", "", "CONFLICT"},
		{"wrong UID", "uid", "INVALID_REQUEST"},
		{"wrong resourceVersion", "resourceVersion", "INVALID_REQUEST"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, binding, request := activationFixture(t, true)
			request = reviewedActivationRequest(t, client, binding, request)
			confirmations := request.Input.Map["confirmed"]
			if tc.key == "" {
				confirmations.List = confirmations.List[:1]
			} else {
				confirmations.List[0].Map[tc.key] = resourcev2.Value{Kind: "string", String: "stale"}
			}
			request.Input.Map["confirmed"] = confirmations
			_, err := editorAction(t.Context(), client, binding, request)
			require.Equal(t, tc.code, resourcev2.ErrorCode(err))
			require.Empty(t, activationPatchNames(client), "unconfirmed plan must not patch any revision")
		})
	}
}

func TestCrossplaneActivationProtocolsRejectOtherLaneBeforeAPICalls(t *testing.T) {
	client, binding, review := activationFixture(t, true)
	apply := reviewedActivationRequest(t, client, binding, review)
	dynamic := client.DynamicClient.(*dynamicfake.FakeDynamicClient)
	kube := client.KubeClient.(*kubefake.Clientset)
	dynamic.ClearActions()
	kube.ClearActions()

	reviewWithApply, applyWithReview := review, apply
	reviewWithApply.Input, applyWithReview.Input = apply.Input, review.Input
	for _, request := range []resourcev2.ActionRequest{reviewWithApply, applyWithReview} {
		_, err := editorAction(t.Context(), client, binding, request)
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), request.Action)
		require.Empty(t, dynamic.Actions())
		require.Empty(t, kube.Actions())
	}

	// A vanished patch endpoint invalidates both activation protocols.
	binding.API.Verbs = metav1.Verbs{"get", "list"}
	for _, request := range []resourcev2.ActionRequest{review, apply} {
		_, err := editorAction(t.Context(), client, binding, request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), request.Action)
		require.Empty(t, dynamic.Actions())
		require.Empty(t, kube.Actions())
	}
}

func TestCrossplaneActivationChecksPatchAuthorizationAgainOnApply(t *testing.T) {
	client, binding, request := activationFixture(t, true)
	request = reviewedActivationRequest(t, client, binding, request)
	client.KubeClient.(*kubefake.Clientset).PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
		review := action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		// Permission to patch one revision is not permission to apply the plan.
		review.Status.Allowed = review.Spec.ResourceAttributes.Name != "next"
		return true, review, nil
	})

	_, err := editorAction(t.Context(), client, binding, request)
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	require.Empty(t, activationPatchNames(client), "denied apply must not patch any revision")
}
