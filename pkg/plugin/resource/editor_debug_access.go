package resource

import (
	"context"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

// What the Pod page's debug form asks before it offers to add a container: whether the cluster lets the person add one to
// this Pod and open a shell in it (two SelfSubjectAccessReviews). The cluster stays the judge of both.
const debugAccessAction = "kubernetes.debug-access.v1"

func debugAccessDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID: debugAccessAction, Label: "Check debug access", Description: "Asks the cluster whether the person may add a debug container to this Pod and open a shell in it.", Icon: "shield-check",
		Group: "access", Order: 70, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Hidden: true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		ParamsSchema: &sdkaction.Schema{AdditionalProperties: ptr.To(false)},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"add":   {Type: sdkaction.SchemaBoolean, Description: "Whether the person may add an ephemeral container."},
				"shell": {Type: sdkaction.SchemaBoolean, Description: "Whether the person may run a command in the Pod."},
			},
			Required:             []string{"add", "shell"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

func debugAccess(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	name := request.Reference.Address.ID
	if name == "" || request.Input.Kind != "map" || len(request.Input.Map) != 0 {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The access check takes the name of the Pod and no parameters")
	}
	allowed := func(verb, subresource string) (bool, error) {
		review, err := client.KubeClient.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
			Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &authorizationv1.ResourceAttributes{
				Namespace: namespace, Verb: verb, Version: "v1", Resource: "pods", Subresource: subresource, Name: name,
			}},
		}, metav1.CreateOptions{})
		if err != nil {
			return false, err
		}
		return review.Status.Allowed && !review.Status.Denied, nil
	}
	add, err := allowed("update", "ephemeralcontainers")
	if err != nil {
		return resourcev2.Value{}, err
	}
	shell, err := allowed("create", "exec")
	if err != nil {
		return resourcev2.Value{}, err
	}
	return resourcev2.ValueFromNative(map[string]any{"add": add, "shell": shell})
}
