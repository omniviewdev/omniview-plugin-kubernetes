package resource

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	authorizationv1 "k8s.io/api/authorization/v1"
	certificatesv1 "k8s.io/api/certificates/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/utils/ptr"
)

// The decision of a certificate request, a cluster's own CertificateSigningRequest or cert-manager's CertificateRequest: one action for each answer, so that the host's
// question says which it is. They are in the access group and closed to agents: who may approve a request decides who gets a certificate.
const (
	certificateApproveAction = "kubernetes.certificate-request-approve.v1"
	certificateDenyAction    = "kubernetes.certificate-request-deny.v1"
	certificateAccessAction  = "kubernetes.certificate-request-access.v1"
	certificateFactsAction   = "kubernetes.certificate-request-facts.v1"
)

func certificateApprovalDescriptors() []sdkaction.Descriptor {
	decide := func(id, label, icon string, order int32, title, message string) sdkaction.Descriptor {
		return sdkaction.Descriptor{
			ID: id, Label: label, Icon: icon,
			Group: "access", Order: order, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite, Hidden: true,
			Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
			Confirmation: &sdkaction.Confirmation{Title: title, Message: message, Label: label},
			ParamsSchema: decisionParams(),
		}
	}
	return []sdkaction.Descriptor{
		{
			ID: certificateFactsAction, Label: "Read the certificate request", Description: "Reads whom the requested certificate is for.", Icon: "file-search",
			Group: "access", Order: 80, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Hidden: true,
			Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		},
		decide(certificateApproveAction, "Approve", "check", 50, "Approve certificate request {name}?", "The certificate can then be issued."),
		decide(certificateDenyAction, "Deny", "close", 60, "Deny certificate request {name}?", "It cannot be approved afterwards."),
		{
			ID: certificateAccessAction, Label: "Check approval access", Description: "Asks the cluster whether the person may approve or deny this certificate request.", Icon: "shield-check",
			Group: "access", Order: 70, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
			Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		},
	}
}

// decisionParams are what a decision is given: the version the person saw, and what the request asks for, which the host's question lists under these names.
func decisionParams() *sdkaction.Schema {
	text := func(title string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Title: title}
	}
	properties := map[string]sdkaction.SchemaProperty{
		"resourceVersion": text("Version read"), "subject": text("Subject (CN)"), "groups": text("Groups (O)"), "names": text("Alternative names"), "requestor": text("Requested by"), "usages": text("Usages"), "duration": text("Duration"),
	}
	// The question lists parameters in the order of their names, which puts the warnings first. The titles differ and are plain ASCII: otherwise the window draws the name beside each.
	for i, title := range []string{"Warning", "Second warning", "Third warning", "Fourth warning", "Fifth warning", "Sixth warning"} {
		properties[warningParams[i]] = text(title)
	}
	return &sdkaction.Schema{
		Properties: properties, Required: []string{"resourceVersion", "subject", "groups", "names", "requestor", "usages", "duration"}, AdditionalProperties: ptr.To(false),
	}
}

// mayApprove says whether the person holds approve on one of the signers, each asked by its own name, as a rule names it: an exact signer, or all of a kind.
func mayApprove(ctx context.Context, client *clients.ClientSet, group string, signers []string) (bool, error) {
	for _, signer := range signers {
		allowed, err := mayDo(ctx, client, authorizationv1.ResourceAttributes{Group: group, Resource: "signers", Name: signer, Verb: "approve"})
		if err != nil || allowed {
			return allowed, err
		}
	}
	return len(signers) == 0, nil
}

func mayDo(ctx context.Context, client *clients.ClientSet, asked authorizationv1.ResourceAttributes) (bool, error) {
	review, err := client.KubeClient.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &asked}}, metav1.CreateOptions{})
	if err != nil {
		return false, err
	}
	return review.Status.Allowed && !review.Status.Denied, nil
}

// issuerSigners are the signer names cert-manager asks approve on for a request's issuer. None for an issuer of another group, whose names only its own controller knows: the cluster decides there.
func issuerSigners(request *unstructured.Unstructured, namespace string) ([]string, error) {
	name, _, _ := unstructured.NestedString(request.Object, "spec", "issuerRef", "name")
	kind, _, _ := unstructured.NestedString(request.Object, "spec", "issuerRef", "kind")
	group, _, _ := unstructured.NestedString(request.Object, "spec", "issuerRef", "group")
	switch {
	case group != "" && group != "cert-manager.io":
		return nil, nil
	case name == "":
		return nil, resourcev2.NewError("INVALID_REQUEST", "Issuer identity missing")
	case kind == "" || kind == "Issuer":
		return []string{"issuers.cert-manager.io/" + namespace + "." + name, "issuers.cert-manager.io/*"}, nil
	case kind == "ClusterIssuer":
		return []string{"clusterissuers.cert-manager.io/" + name, "clusterissuers.cert-manager.io/*"}, nil
	default:
		return nil, resourcev2.NewError("UNSUPPORTED", "Issuer kind is unsupported")
	}
}

func editorCertificateDecision(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	if binding.GVR.Group == certificatesv1.GroupName {
		return signingRequestDecision(ctx, client, request)
	}
	return issuerRequestDecision(ctx, client, binding, request, namespace)
}

// observed checks that the object is still the one the person saw when they pressed.
func observed(request resourcev2.ActionRequest, object metav1.Object) error {
	revision := request.Input.Map["resourceVersion"].String
	if revision == "" {
		return resourcev2.NewError("INVALID_REQUEST", "A decision requires the observed resourceVersion")
	}
	if object.GetResourceVersion() != revision || request.Reference.Incarnation != nil && string(object.GetUID()) != *request.Reference.Incarnation {
		return resourcev2.NewError("CONFLICT", "Certificate request changed")
	}
	return nil
}

var errDecided = resourcev2.NewError("CONFLICT", "Certificate request already decided")

func decision(action string) (condition, reason, message string) {
	if action == certificateDenyAction {
		return "Denied", "OmniviewDenial", "Certificate request denied"
	}
	return "Approved", "OmniviewApproval", "Certificate request approved"
}

func signingRequestDecision(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	requests := client.KubeClient.CertificatesV1().CertificateSigningRequests()
	name := request.Reference.Address.ID
	current, err := requests.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, err
	}
	if request.Action == certificateAccessAction {
		domain, _, _ := strings.Cut(current.Spec.SignerName, "/")
		write, err := mayDo(ctx, client, authorizationv1.ResourceAttributes{Group: certificatesv1.GroupName, Resource: "certificatesigningrequests", Subresource: "approval", Verb: "update"})
		if err != nil {
			return resourcev2.Value{}, err
		}
		sign, err := mayApprove(ctx, client, certificatesv1.GroupName, []string{current.Spec.SignerName, domain + "/*"})
		if err != nil {
			return resourcev2.Value{}, err
		}
		return resourcev2.ValueFromNative(map[string]any{"approve": write && sign})
	}
	if request.Action == certificateFactsAction {
		return factsValue(signingRequestFacts(current))
	}
	if err = observed(request, current); err != nil {
		return resourcev2.Value{}, err
	}
	if err = saidFacts(request, signingRequestFacts(current)); err != nil {
		return resourcev2.Value{}, err
	}
	if len(current.Status.Certificate) != 0 || slices.ContainsFunc(current.Status.Conditions, func(existing certificatesv1.CertificateSigningRequestCondition) bool {
		return existing.Type == certificatesv1.CertificateApproved || existing.Type == certificatesv1.CertificateDenied || existing.Type == certificatesv1.CertificateFailed
	}) {
		return resourcev2.Value{}, errDecided
	}
	condition, reason, message := decision(request.Action)
	current.Status.Conditions = append(current.Status.Conditions, certificatesv1.CertificateSigningRequestCondition{Type: certificatesv1.RequestConditionType(condition), Status: corev1.ConditionTrue, Reason: reason, Message: message})
	if _, err = requests.UpdateApproval(ctx, name, current, metav1.UpdateOptions{}); err != nil {
		return resourcev2.Value{}, writeoutcome.Mark(err, err)
	}
	return resourcev2.ValueFromNative(map[string]any{"accepted": true})
}

func issuerRequestDecision(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	if client.DynamicClient == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes dynamic client is unavailable")
	}
	requests := nativeResourceClient(client.DynamicClient, binding.GVR, true, namespace)
	current, err := requests.Get(ctx, request.Reference.Address.ID, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, err
	}
	if request.Action == certificateFactsAction {
		return factsValue(issuerRequestFacts(current))
	}
	if request.Action != certificateAccessAction {
		if err = observed(request, current); err != nil {
			return resourcev2.Value{}, err
		}
		if err = saidFacts(request, issuerRequestFacts(current)); err != nil {
			return resourcev2.Value{}, err
		}
	}
	signers, err := issuerSigners(current, namespace)
	if err != nil {
		return resourcev2.Value{}, err
	}
	sign, err := mayApprove(ctx, client, binding.GVR.Group, signers)
	if err != nil {
		return resourcev2.Value{}, err
	}
	if request.Action == certificateAccessAction {
		write, err := mayDo(ctx, client, authorizationv1.ResourceAttributes{Group: binding.GVR.Group, Resource: binding.GVR.Resource, Subresource: "status", Verb: "update", Namespace: namespace})
		if err != nil {
			return resourcev2.Value{}, err
		}
		return resourcev2.ValueFromNative(map[string]any{"approve": write && sign})
	}
	if !sign {
		return resourcev2.Value{}, resourcev2.NewError("FORBIDDEN", "Signer approval is not permitted")
	}
	conditions, _, err := unstructured.NestedSlice(current.Object, "status", "conditions")
	if err != nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid cert-manager conditions")
	}
	for _, raw := range conditions {
		existing, ok := raw.(map[string]any)
		if !ok {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid cert-manager condition")
		}
		if existing["type"] == "Approved" || existing["type"] == "Denied" {
			return resourcev2.Value{}, errDecided
		}
	}
	condition, reason, message := decision(request.Action)
	conditions = append(conditions, map[string]any{"type": condition, "status": "True", "reason": reason, "message": message, "lastTransitionTime": time.Now().UTC().Format(time.RFC3339), "observedGeneration": current.GetGeneration()})
	if err = unstructured.SetNestedSlice(current.Object, conditions, "status", "conditions"); err != nil {
		return resourcev2.Value{}, err
	}
	if _, err = requests.UpdateStatus(ctx, current, metav1.UpdateOptions{}); err != nil {
		return resourcev2.Value{}, writeoutcome.Mark(err, err)
	}
	return resourcev2.ValueFromNative(map[string]any{"accepted": true})
}
