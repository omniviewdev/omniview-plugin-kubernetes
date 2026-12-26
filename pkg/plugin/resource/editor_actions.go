package resource

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	authenticationv1 "k8s.io/api/authentication/v1"
	certificatesv1 "k8s.io/api/certificates/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	kubejson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/utils/ptr"
)

const (
	editorReview        = "kubernetes.review.v1"
	editorTokenReview   = "k8s:authentication.k8s.io/tokenreviews"
	editorScaleRead     = "kubernetes.scale.v1"
	editorScaleUpdate   = "kubernetes.scale-update.v1"
	scaleReplicasAction = "kubernetes.scale-replicas.v1"
)

// certManagerApprovalAction approves or denies a cert-manager CertificateRequest.
const certManagerApprovalAction = "kubernetes.cert-manager-approval.v1"

func editorActionDescriptors(binding nativeType) []sdkaction.Descriptor {
	result := []sdkaction.Descriptor{}
	// Keep raw editor protocols in the catalog for exact direct lookup,
	// not automatic action placement.
	addProtocol := func(descriptor sdkaction.Descriptor) {
		descriptor.Hidden = true
		result = append(result, descriptor)
	}
	if verbSliceContains(binding.API.Verbs, "list") {
		addProtocol(sdkaction.Descriptor{
			ID: "kubernetes.references.v1", Label: "Reference lookup", Icon: "search",
			Group: "editor", Order: 10, Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead,
		})
	}
	// The Editor and the Data tab ask it of the object they show.
	if verbSliceContains(binding.API.Verbs, "get") && verbSliceContains(binding.API.Verbs, "update") {
		result = append(result, dataAccessDescriptor())
	}
	token := binding.Descriptor.Type
	switch token {
	case editorTokenReview, "k8s:authentication.k8s.io/selfsubjectreviews", "k8s:authorization.k8s.io/subjectaccessreviews", "k8s:authorization.k8s.io/selfsubjectaccessreviews", "k8s:authorization.k8s.io/localsubjectaccessreviews", "k8s:authorization.k8s.io/selfsubjectrulesreviews":
		if binding.GVR.Version == "v1" && verbSliceContains(binding.API.Verbs, "create") {
			review := sdkaction.Descriptor{
				ID: editorReview, Label: "Execute review", Icon: "shield-check",
				Group: "access", Order: 30, Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead,
			}
			if token == editorTokenReview {
				review.Presentation = &sdkaction.Presentation{Agent: ptr.To(false)}
			}
			addProtocol(review)
		}
	case "k8s:/serviceaccounts":
		if verbSliceContains(binding.Subresources["token"].Verbs, "create") {
			addProtocol(sdkaction.Descriptor{
				ID: "kubernetes.service-account-token.v1", Label: "Request token", Icon: "key-round",
				Group: "access", Order: 40, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite,
				Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
				Confirmation: &sdkaction.Confirmation{
					Title:   "Issue a token for ServiceAccount {name}?",
					Message: "The token grants access as this service account until it expires. Do not share it.",
					Label:   "Issue Token",
				},
			})
		}
	case "k8s:certificates.k8s.io/certificatesigningrequests":
		if verbSliceContains(binding.Subresources["approval"].Verbs, "update") {
			addProtocol(sdkaction.Descriptor{
				ID: "kubernetes.csr-approval.v1", Label: "Update approval", Icon: "clipboard-check",
				Group: "access", Order: 50, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite,
				Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
				Confirmation: &sdkaction.Confirmation{
					Title:   "Decide certificate request {name}?",
					Message: "This records the selected approval or denial. An approval can allow the certificate to be issued.",
					Label:   "Update Approval",
				},
			})
		}
	case "k8s:/nodes":
		if verbSliceContains(binding.API.Verbs, "get") {
			result = append(result, nodeShellCancelDescriptor(), nodeShellWaitingDescriptor())
		}
	case "k8s:/pods":
		if verbSliceContains(binding.API.Verbs, "get") {
			result = append(result, debugAccessDescriptor(), debugCancelDescriptor())
		}
		if verbSliceContains(binding.Subresources["eviction"].Verbs, "create") {
			addProtocol(sdkaction.Descriptor{
				ID: "kubernetes.pod-eviction.v1", Label: "Evict pod",
				Group: "editor", Order: 20, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive,
				Confirmation: &sdkaction.Confirmation{
					Title:   "Evict Pod {name}?",
					Message: "Evicting this pod terminates it. This may interrupt workloads that depend on it.",
					Label:   "Evict Pod",
				},
			})
		}
	case "k8s:/secrets":
		if verbSliceContains(binding.API.Verbs, "get") {
			result = append(result, secretValueDescriptor(), secretCopyDescriptor())
		}
		result = append(result, dataDescriptors(binding)...)
		result = append(result, dataInspectDescriptors(binding)...)
	case configMapsType:
		result = append(result, dataDescriptors(binding)...)
		result = append(result, dataInspectDescriptors(binding)...)
	case rbacRoleType, rbacClusterRoleType:
		if binding.GVR.Version == "v1" && verbSliceContains(binding.API.Verbs, "get") {
			result = append(result, rbacPermissionsDescriptor())
		}
	case namespaceType:
		if binding.GVR.Version == "v1" && verbSliceContains(binding.API.Verbs, "get") {
			result = append(result, namespaceSummaryDescriptor(), namespaceLimitsDescriptor())
		}
	case "k8s:cert-manager.io/certificates":
		if verbSliceContains(binding.Subresources["status"].Verbs, "update") {
			addProtocol(sdkaction.Descriptor{
				ID: "kubernetes.cert-manager.v1", Label: "cert-manager workflow", Icon: "shield",
				Group: "editor", Order: 30, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite,
				Confirmation: &sdkaction.Confirmation{
					Title:   "Run cert-manager workflow for {name}?",
					Message: "This requests certificate renewal.",
					Label:   "Run Workflow",
				},
			})
		}
	case "k8s:cert-manager.io/certificaterequests":
		// Approving decides who gets a certificate: it is in the access group, which the host asks about apart from editing.
		if verbSliceContains(binding.Subresources["status"].Verbs, "update") {
			addProtocol(sdkaction.Descriptor{
				ID: certManagerApprovalAction, Label: "Update approval", Icon: "clipboard-check",
				Group: "access", Order: 60, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite,
				Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
				Confirmation: &sdkaction.Confirmation{
					Title:   "Decide certificate request {name}?",
					Message: "This records the selected approval or denial. An approval can allow the certificate to be issued.",
					Label:   "Update Approval",
				},
			})
		}
	case "k8s:pkg.crossplane.io/providerrevisions", "k8s:pkg.crossplane.io/configurationrevisions", "k8s:pkg.crossplane.io/functionrevisions":
		if verbSliceContains(binding.API.Verbs, "get") && verbSliceContains(binding.API.Verbs, "list") && verbSliceContains(binding.API.Verbs, "patch") {
			addProtocol(sdkaction.Descriptor{
				ID: crossplaneActivationProtocol, Label: "Review revision activation", Icon: "clipboard-check",
				Group: "editor", Order: 40, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
			})
			addProtocol(sdkaction.Descriptor{
				ID: crossplaneApplyProtocol, Label: "Apply revision activation", Icon: "check",
				Group: "editor", Order: 50, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive,
				Confirmation: &sdkaction.Confirmation{
					Title:   "Activate Crossplane revision {name}?",
					Message: "This deactivates the reviewed competing revisions and then activates the selected revision. The changes are not atomic.",
					Label:   "Apply Activation",
				},
			})
		}
	}
	if supportsWorkloadRBAC(binding) {
		result = append(result, workloadRBACDescriptor())
	}
	if verbSliceContains(binding.API.Verbs, "get") {
		result = append(result, serviceEndpointsDescriptors(token, binding.API.Namespaced)...)
	}
	if forwardedTypes[token] {
		result = append(result, localPortDescriptor())
	}
	if binding.GVR.Group == "metrics.k8s.io" || binding.GVR.Group == "custom.metrics.k8s.io" || binding.GVR.Group == "external.metrics.k8s.io" {
		addProtocol(sdkaction.Descriptor{
			ID: "kubernetes.metrics.v1", Label: "Query metrics", Icon: "activity",
			Group: "inspection", Order: 10, Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead,
		})
	}
	verbs := binding.Subresources["scale"].Verbs
	if verbSliceContains(verbs, "get") {
		result = append(result, sdkaction.Descriptor{
			ID: scaleReplicasAction, Label: "Read scale", Icon: "layers",
			Group: "inspection", Order: 20, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: ptr.To(false)},
			OutputSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"currentReplicas": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("0"), Maximum: sdkaction.Number("2147483647"), Description: "The number of replicas Kubernetes currently observes."},
					"desiredReplicas": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("0"), Maximum: sdkaction.Number("2147483647"), Description: "The number of replicas Kubernetes is configured to run."},
				},
				Required:             []string{"currentReplicas", "desiredReplicas"},
				AdditionalProperties: ptr.To(false),
			},
		})
		addProtocol(sdkaction.Descriptor{
			ID: editorScaleRead, Label: "Read Scale resource", Icon: "layers",
			Group: "editor", Order: 50, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: ptr.To(false)},
		})
		if verbSliceContains(verbs, "update") {
			addProtocol(sdkaction.Descriptor{
				ID: editorScaleUpdate, Label: "Update scale", Icon: "layers",
				Group: "editor", Order: 60, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite,
			})
		}
	}
	return result
}

// Never return API diagnostic bodies: review and token input may contain credentials. What says that the outcome of a
// write is not known keeps saying it.
func editorSafeError(err error) error {
	if err == nil {
		return nil
	}
	var unknown interface{ ActionOutcomeUnknown() bool }
	if errors.As(err, &unknown) && unknown.ActionOutcomeUnknown() {
		const unsure = "It is not known whether this was done. Check before you try again."
		// One that was cut short may have been made like any other, and says it in the same words.
		for cut, code := range map[error]string{context.Canceled: "CANCELLED", context.DeadlineExceeded: "TIMEOUT"} {
			var safe *resourcev2.ResourceOperationError
			if errors.Is(err, cut) && !errors.As(err, &safe) {
				return writeoutcome.Unknown(resourcev2.NewError(code, unsure))
			}
		}
		return writeoutcome.Unknown(editorErrorText(err, unsure))
	}
	safe := editorErrorText(err, "Kubernetes rejected or could not complete this operation")
	// The words change and the proof that nothing was written stays.
	if resourcev2.IsWriteRefused(err) {
		return resourcev2.WriteRefused(safe)
	}
	return safe
}

// editorErrorText is the error without what the server said: its class, and says where the plugin has no sentence.
func editorErrorText(err error, says string) error {
	var safe *resourcev2.ResourceOperationError
	if errors.As(err, &safe) {
		return safe
	}
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	code := "UNAVAILABLE"
	if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
		code = "FORBIDDEN"
	}
	if apierrors.IsNotFound(err) {
		code = "NOT_FOUND"
	}
	if apierrors.IsConflict(err) {
		code = "CONFLICT"
	}
	if apierrors.IsInvalid(err) || apierrors.IsBadRequest(err) {
		code = "INVALID_REQUEST"
	}
	return resourcev2.NewError(code, says)
}

func editorAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	// written is set once a write was accepted: what fails after it, in reading or wording its answer, does not say that
	// nothing changed.
	written := false
	defer func() {
		if written {
			err = writeoutcome.Unknown(err)
		}
	}()
	if err = ctx.Err(); err != nil {
		return
	}
	var scope sdkaction.Scope
	for _, descriptor := range editorActionDescriptors(binding) {
		if descriptor.ID == request.Action {
			scope = descriptor.Scope
			break
		}
	}
	switch {
	case scope == "":
		return result, resourcev2.NewError("UNSUPPORTED", "Unsupported editor protocol")
	case scope == sdkaction.ScopeInstance && request.TypeTarget != nil:
		return result, resourcev2.NewError("INVALID_REQUEST", "Action requires an exact object target")
	case scope == sdkaction.ScopeType && request.TypeTarget == nil:
		return result, resourcev2.NewError("INVALID_REQUEST", "Action requires a resource type target")
	}
	if request.Action == debugCancelAction {
		// It ends a wait of this process and asks the cluster nothing.
		return debugCancel(request)
	}
	if request.Action == nodeShellCancelAction || request.Action == nodeShellWaitingAction {
		// They ask this process and not the cluster.
		return nodeShellWait(request)
	}
	if request.Action == localPortAction {
		// It asks this computer and not the cluster.
		return localPort(request)
	}
	if client == nil {
		return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes client is unavailable")
	}
	switch request.Action {
	case editorReview, "kubernetes.service-account-token.v1", "kubernetes.csr-approval.v1", "kubernetes.pod-eviction.v1", secretValueAction, secretCopyAction, dataUpdateAction, dataAccessAction, dataInspectAction, serviceEndpointsAction, debugAccessAction:
		if client.KubeClient == nil {
			return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes typed client is unavailable")
		}
	case scaleReplicasAction, editorScaleRead, editorScaleUpdate, "kubernetes.metrics.v1", "kubernetes.cert-manager.v1", certManagerApprovalAction, crossplaneActivationProtocol, crossplaneApplyProtocol:
		if client.DynamicClient == nil {
			return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes dynamic client is unavailable")
		}
	}
	if (request.Action == crossplaneActivationProtocol || request.Action == crossplaneApplyProtocol) && client.KubeClient == nil {
		return result, resourcev2.NewError("UNAVAILABLE", "Kubernetes authorization client is unavailable")
	}
	namespace := ""
	if request.TypeTarget != nil {
		selection, scopeErr := nativeQuerySelection(request.TypeTarget.Scope, binding.API.Namespaced)
		if scopeErr != nil {
			return result, scopeErr
		}
		if selection.names != nil {
			return result, resourcev2.NewError("INVALID_REQUEST", "A type-level action selects no object: it cannot be narrowed by name")
		}
		if len(selection.namespaces) != 1 {
			return result, resourcev2.NewError("INVALID_REQUEST", "Select exactly one namespace")
		}
		namespace = selection.namespaces[0]
	} else {
		namespace, err = nativeIdentityNamespace(request.Reference.Address.Scope, binding.API.Namespaced)
		if err != nil {
			return
		}
	}
	if binding.API.Namespaced && namespace == "" && request.Action == editorReview {
		return result, resourcev2.NewError("INVALID_REQUEST", "Namespaced reviews require a namespace")
	}
	switch request.Action {
	case "kubernetes.references.v1":
		return editorReferences(ctx, client, binding, namespace, request.Input)
	case secretValueAction, secretCopyAction:
		return secretValue(ctx, client, binding, request, namespace)
	case dataUpdateAction:
		return dataUpdate(ctx, client, binding, request, namespace)
	case dataAccessAction:
		return dataAccess(ctx, client, binding, request, namespace)
	case dataInspectAction:
		return dataInspect(ctx, client, binding, request, namespace)
	case serviceEndpointsAction:
		return serviceEndpoints(ctx, client, request, namespace)
	case debugAccessAction:
		return debugAccess(ctx, client, request, namespace)
	case "kubernetes.cert-manager.v1", certManagerApprovalAction:
		return editorCertManager(ctx, client, binding, request, namespace)
	case crossplaneActivationProtocol:
		return editorCrossplaneReview(ctx, client, binding, request)
	case crossplaneApplyProtocol:
		return editorCrossplaneApply(ctx, client, binding, request)
	case scaleReplicasAction, editorScaleRead, editorScaleUpdate:
		return editorScale(ctx, client, binding, request, namespace)
	}
	object, err := editorRequestObject(request.Input)
	if err != nil {
		return result, err
	}
	data, err := json.Marshal(object.Object)
	if err != nil {
		return result, err
	}
	name := request.Reference.Address.ID
	if object.GetNamespace() != "" && object.GetNamespace() != namespace {
		return result, resourcev2.NewError("INVALID_REQUEST", "Request namespace differs from target")
	}
	object.SetNamespace(namespace)
	var output any
	switch request.Action {
	case editorReview:
		if !verbSliceContains(binding.API.Verbs, "create") || object.GetKind() != binding.API.Kind || object.GetAPIVersion() != binding.GVR.GroupVersion().String() {
			return result, resourcev2.NewError("INVALID_REQUEST", "Review must match discovered target")
		}
		if object.GetName() != "" {
			return result, resourcev2.NewError("INVALID_REQUEST", "Reviews do not have object names")
		}
		if binding.GVR.Version != "v1" {
			return result, resourcev2.NewError("UNSUPPORTED", "Review client requires discovered v1 API")
		}
		output, err = editorCreateReview(ctx, client, binding.API.Kind, namespace, data)
	case "kubernetes.service-account-token.v1":
		var body authenticationv1.TokenRequest
		if err = json.Unmarshal(data, &body); err != nil {
			return result, err
		}
		if body.Name != "" && body.Name != name {
			return result, resourcev2.NewError("INVALID_REQUEST", "Token request name differs from target")
		}
		current, getErr := client.KubeClient.CoreV1().ServiceAccounts(namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return result, getErr
		}
		if request.Reference.Incarnation != nil && string(current.UID) != *request.Reference.Incarnation {
			return result, resourcev2.NewError("CONFLICT", "Service account changed")
		}
		if current.UID == "" {
			return result, resourcev2.NewError("UNAVAILABLE", "Service account identity is unavailable")
		}
		if body.UID != "" && body.UID != current.UID {
			return result, resourcev2.NewError("INVALID_REQUEST", "Token request UID differs from target")
		}
		// v1.35 TokenREST compares metadata.uid before minting. Its
		// TokenRequestServiceAccountUIDValidation gate is default-on since v1.34.
		// Never retry without this identity binding when the account is replaced.
		body.UID = current.UID
		body.Name = name
		body.Namespace = namespace
		response, tokenErr := client.KubeClient.CoreV1().ServiceAccounts(namespace).CreateToken(ctx, name, &body, metav1.CreateOptions{})
		if tokenErr != nil {
			return result, writeoutcome.Mark(tokenErr, tokenErr)
		}
		written = true
		if bindingErr := validateReturnedServiceAccountToken(response, name, namespace, current.UID); bindingErr != nil {
			if response != nil {
				response.Status.Token = ""
			}
			return result, bindingErr
		}
		output = response
	case "kubernetes.csr-approval.v1":
		var body certificatesv1.CertificateSigningRequest
		if err = json.Unmarshal(data, &body); err != nil {
			return result, err
		}
		if body.Name != name || body.ResourceVersion == "" {
			return result, resourcev2.NewError("INVALID_REQUEST", "Approval requires exact name and observed resourceVersion")
		}
		current, getErr := client.KubeClient.CertificatesV1().CertificateSigningRequests().Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return result, getErr
		}
		if current.ResourceVersion != body.ResourceVersion || (request.Reference.Incarnation != nil && string(current.UID) != *request.Reference.Incarnation) {
			return result, resourcev2.NewError("CONFLICT", "Certificate request changed")
		}
		if len(body.Status.Conditions) != 1 {
			return result, resourcev2.NewError("INVALID_REQUEST", "Choose one approval or denial condition")
		}
		condition := body.Status.Conditions[0]
		if (condition.Type != certificatesv1.CertificateApproved && condition.Type != certificatesv1.CertificateDenied) || condition.Status != "True" {
			return result, resourcev2.NewError("INVALID_REQUEST", "Invalid approval condition")
		}
		for _, existing := range current.Status.Conditions {
			if existing.Type == certificatesv1.CertificateApproved || existing.Type == certificatesv1.CertificateDenied || existing.Type == certificatesv1.CertificateFailed {
				return result, resourcev2.NewError("CONFLICT", "Certificate request already decided")
			}
		}
		if len(current.Status.Certificate) != 0 {
			return result, resourcev2.NewError("CONFLICT", "Certificate request already issued")
		}
		current.Status.Conditions = append(current.Status.Conditions, condition)
		output, err = client.KubeClient.CertificatesV1().CertificateSigningRequests().UpdateApproval(ctx, name, current, metav1.UpdateOptions{})
		written, err = err == nil, writeoutcome.Mark(err, err)
	case "kubernetes.pod-eviction.v1":
		var body policyv1.Eviction
		if err = json.Unmarshal(data, &body); err != nil {
			return result, err
		}
		if body.Name != name {
			return result, resourcev2.NewError("INVALID_REQUEST", "Eviction name differs from target")
		}
		pod, getErr := client.KubeClient.CoreV1().Pods(namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return result, getErr
		}
		if request.Reference.Incarnation != nil && string(pod.UID) != *request.Reference.Incarnation {
			return result, resourcev2.NewError("CONFLICT", "Pod changed")
		}
		body.Namespace = namespace
		if body.DeleteOptions == nil {
			body.DeleteOptions = &metav1.DeleteOptions{}
		}
		body.DeleteOptions.Preconditions = &metav1.Preconditions{UID: &pod.UID, ResourceVersion: &pod.ResourceVersion}
		err = client.KubeClient.PolicyV1().Evictions(namespace).Evict(ctx, &body)
		written, err = err == nil, writeoutcome.Mark(err, err)
		output = map[string]any{"accepted": written}
	case "kubernetes.metrics.v1":
		if !strings.HasSuffix(binding.GVR.Group, "metrics.k8s.io") {
			return result, resourcev2.NewError("INVALID_REQUEST", "Not a metrics API")
		}
		resource := nativeResourceClient(client.DynamicClient, binding.GVR, binding.API.Namespaced, namespace)
		selector, _, _ := unstructured.NestedString(object.Object, "selector")
		output, err = resource.List(ctx, metav1.ListOptions{LabelSelector: selector, Limit: 500})
	default:
		return result, resourcev2.NewError("UNSUPPORTED", "Unsupported editor protocol")
	}
	if err != nil {
		return result, err
	}
	bytes, err := json.Marshal(output)
	if err != nil {
		return result, err
	}
	// Kubernetes JSON decoder preserves int64, unlike encoding/json's any decoder.
	var decodedMap map[string]any
	if err = kubejson.Unmarshal(bytes, &decodedMap); err != nil || decodedMap == nil {
		return result, resourcev2.NewError("UNAVAILABLE", "Invalid Kubernetes action response")
	}
	decoded := &unstructured.Unstructured{Object: decodedMap}
	if request.Action == editorReview {
		// Return review status only; never echo the bearer token or identity spec.
		status, _, _ := unstructured.NestedMap(decoded.Object, "status")
		decoded.Object = map[string]any{"apiVersion": decoded.GetAPIVersion(), "kind": decoded.GetKind(), "status": status}
	}
	return resourcev2.ValueFromNative(decoded.Object)
}

func editorRequestObject(input resourcev2.Value) (*unstructured.Unstructured, error) {
	native, err := resourcev2.NativeFromValue(input)
	if err != nil {
		return nil, err
	}
	native, err = nativeMutationJSON(native)
	if err != nil {
		return nil, err
	}
	object, ok := native.(map[string]any)
	if !ok {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Expected a Kubernetes request object")
	}
	return &unstructured.Unstructured{Object: object}, nil
}

func editorScale(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	ref := request.Reference
	name := ref.Address.ID
	if name == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Scale requires an exact object name")
	}
	var body *unstructured.Unstructured
	var err error
	if request.Action == editorScaleUpdate {
		body, err = editorRequestObject(request.Input)
		if err != nil {
			return resourcev2.Value{}, err
		}
		if body.GetName() != name || body.GetKind() != "Scale" || body.GetResourceVersion() == "" {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Scale update requires exact name and observed resourceVersion")
		}
		if body.GetNamespace() != "" && body.GetNamespace() != namespace {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Request namespace differs from target")
		}
		body.SetNamespace(namespace)
	} else if request.Input.Kind != "map" || len(request.Input.Map) != 0 {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Scale read takes no parameters")
	}

	resource := nativeResourceClient(client.DynamicClient, binding.GVR, binding.API.Namespaced, namespace)
	if ref.Incarnation != nil {
		parent, err := resource.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return resourcev2.Value{}, err
		}
		if string(parent.GetUID()) != *ref.Incarnation {
			return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Scale target changed")
		}
	}
	var scale *unstructured.Unstructured
	if request.Action == editorScaleUpdate {
		if scale, err = resource.Update(ctx, body, metav1.UpdateOptions{}, "scale"); err != nil {
			return resourcev2.Value{}, writeoutcome.Mark(err, err)
		}
		value, err := resourcev2.ValueFromNative(scale.Object)
		return value, writeoutcome.Unknown(err)
	}
	if scale, err = resource.Get(ctx, name, metav1.GetOptions{}, "scale"); err != nil {
		return resourcev2.Value{}, err
	}
	if request.Action == scaleReplicasAction {
		// A replacement can appear between the parent and Scale reads.
		if ref.Incarnation != nil && string(scale.GetUID()) != *ref.Incarnation {
			return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Scale target changed")
		}
		return scaleReplicaCounts(scale.Object)
	}
	return resourcev2.ValueFromNative(scale.Object)
}

func scaleReplicaCounts(scale map[string]any) (resourcev2.Value, error) {
	spec, hasSpec := scale["spec"].(map[string]any)
	status, _ := scale["status"].(map[string]any)
	current, hasCurrent := status["replicas"].(int64)
	// Kubernetes omits spec.replicas when it is zero, but always emits status.replicas.
	desiredValue, hasDesired := spec["replicas"]
	desired, desiredIsInteger := desiredValue.(int64)
	if !hasSpec || !hasCurrent || (hasDesired && !desiredIsInteger) ||
		current < 0 || current > math.MaxInt32 || desired < 0 || desired > math.MaxInt32 {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes did not return valid replica counts")
	}
	return resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
		"currentReplicas": {Kind: "int64", Int: strconv.FormatInt(current, 10)},
		"desiredReplicas": {Kind: "int64", Int: strconv.FormatInt(desired, 10)},
	}}, nil
}
