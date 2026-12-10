package resource

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	kubejson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

const nativeApplyManager = "omniview-manifest-editor"

func nativeCanApply(served nativeServedType) bool {
	return !(served.GVR.Group == "" && served.GVR.Resource == "secrets") &&
		verbSliceContains(served.API.Verbs, "get") && verbSliceContains(served.API.Verbs, "patch")
}

func nativeBindingCanApply(binding nativeType) bool {
	if len(binding.Served) == 0 {
		return nativeCanApply(nativeServedType{GVR: binding.GVR, API: binding.API})
	}
	if !verbSliceContains(binding.API.Verbs, "get") {
		return false
	}
	for _, served := range binding.Served {
		if nativeCanApply(served) {
			return true
		}
	}
	return false
}

func (p *kubernetesProvider) applyNativeManifest(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ApplyRequest) (resourcev2.ApplyResult, error) {
	if err := resourcev2.ValidateApplyRequest(request); err != nil {
		return resourcev2.ApplyResult{}, err
	}
	served, representation, err := nativeRepresentation(binding, request.Representation.ID, "patch")
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	if request.Representation != representation {
		return resourcev2.ApplyResult{}, resourcev2.NewError("RESET_REQUIRED", "The reviewed Kubernetes representation is no longer current")
	}
	gvr := served.GVR
	if !nativeCanApply(served) || resourcers.ProjectionCoverage(gvr, representation.ID).Kind != "complete" {
		return resourcev2.ApplyResult{}, resourcev2.NewError("UNSUPPORTED", "Kubernetes apply requires a complete representation that supports get and patch")
	}
	address := request.Reference.Address
	if address.Type != binding.Descriptor.Type {
		return resourcev2.ApplyResult{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes apply does not match the exact resource type")
	}
	namespace, err := nativeIdentityNamespace(address.Scope, served.API.Namespaced)
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	for _, segment := range []string{gvr.Group, gvr.Version, gvr.Resource, namespace, address.ID} {
		if len(rest.IsValidPathSegmentName(segment)) != 0 {
			return resourcev2.ApplyResult{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes apply contains an invalid API path segment")
		}
	}
	gvk := gvr.GroupVersion().WithKind(served.API.Kind)
	draft, err := nativeApplyDraft(request, gvk, namespace)
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	if err := nativeApplyLocalAPI(ctx, client.DynamicClient, gvk.GroupVersion()); err != nil {
		return resourcev2.ApplyResult{}, err
	}
	resource := nativeResourceClient(client.DynamicClient, gvr, served.API.Namespaced, namespace)
	live, err := resource.Get(ctx, address.ID, metav1.GetOptions{})
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	if !nativeApplyMatches(live, request, gvk, namespace) || live.GetResourceVersion() != request.ExpectedRevision || live.GetDeletionTimestamp() != nil {
		return resourcev2.ApplyResult{}, resourcev2.NewError("CONFLICT", "The reviewed Kubernetes object has changed, been replaced, or is deleting")
	}
	if nativeApplyHasProtectedAnnotations(live.Object) {
		return resourcev2.ApplyResult{}, nativeApplyProtectedAnnotationsUnsupported()
	}

	plan, err := p.nativeApplyIntent(ctx, client.DiscoveryClient.RESTClient(), live, draft, gvk)
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	digest := nativeApplyDigest(request, gvr, plan.topology, plan.patch)
	preview := request.Mode == resourcev2.ApplyPreview
	if !preview && request.IntentDigest != digest {
		return resourcev2.ApplyResult{}, resourcev2.NewError("CONFLICT", "The Kubernetes apply intent changed since preview")
	}

	updated, err := nativeApplyPatch(ctx, client, gvr, namespace, address.ID, plan.patch, preview)
	if err != nil {
		return resourcev2.ApplyResult{}, err
	}
	if !nativeApplyMatches(updated, request, gvk, namespace) || updated.GetResourceVersion() == "" {
		return resourcev2.ApplyResult{}, nativeApplyResultUnavailable()
	}
	if nativeApplyHasProtectedAnnotations(updated.Object) {
		if preview {
			return resourcev2.ApplyResult{}, nativeApplyProtectedAnnotationsUnsupported()
		}
		return resourcev2.ApplyResult{}, nativeApplyResultUnavailable()
	}
	if !nativeApplyOrderPreserved(plan.draft, updated.Object) {
		if preview {
			return resourcev2.ApplyResult{}, nativeApplyOrderUnsupported()
		}
		return resourcev2.ApplyResult{}, nativeApplyResultUnavailable()
	}
	if !plan.preservesPresence(updated.Object) {
		if preview {
			return resourcev2.ApplyResult{}, nativeApplyPresenceUnsupported()
		}
		return resourcev2.ApplyResult{}, nativeApplyResultUnavailable()
	}
	record, err := nativeRecord(updated, gvr, address, served.API.Namespaced, namespace, representation, binding.Facts.For(address.Provider, address.Authority))
	if err != nil {
		return resourcev2.ApplyResult{}, nativeApplyResultUnavailable()
	}
	result := resourcev2.ApplyResult{Record: record}
	if preview {
		result.IntentDigest = digest
	}
	return result, nil
}

// Mirror the annotation-name policy in ui/src/kinds/detail/metadata.ts.
var nativeApplyProtectedAnnotation = regexp.MustCompile(
	`(?i)^kubectl\.kubernetes\.io/last-applied-configuration$|` +
		`secret|token|pass(word|wd|phrase)|(^|[-_./])(pass|pwd)($|[-_./])|credential|` +
		`(api|private|access|encryption|signing|jwt|ssh|master)[-_.]?key|(^|[-_./])auth[-_.]?config$`)

func nativeApplyHasProtectedAnnotations(value any) bool {
	switch value := value.(type) {
	case map[string]any:
		metadata, _ := value["metadata"].(map[string]any)
		annotations, _ := metadata["annotations"].(map[string]any)
		for name := range annotations {
			if nativeApplyProtectedAnnotation.MatchString(name) {
				return true
			}
		}
		for _, child := range value {
			if nativeApplyHasProtectedAnnotations(child) {
				return true
			}
		}
	case []any:
		for _, child := range value {
			if nativeApplyHasProtectedAnnotations(child) {
				return true
			}
		}
	}
	return false
}

func nativeApplyProtectedAnnotationsUnsupported() error {
	return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot review a resource with protected annotations")
}

func nativeApplyMatches(object *unstructured.Unstructured, request resourcev2.ApplyRequest, gvk schema.GroupVersionKind, namespace string) bool {
	return object.GroupVersionKind() == gvk && object.GetName() == request.Reference.Address.ID &&
		object.GetNamespace() == namespace && string(object.GetUID()) == *request.Reference.Incarnation
}

// The aggregation proxy can serve an implementation that ignores dry-run or
// storage guards, including the legacy core path (APIService "v1."). Verify
// the exact registration; a named Kubernetes 404 leaves the path delegated.
// This reads desired registration state, not the handler installed in every
// apiserver process. Apply requires stable, converged control-plane routing.
// A target storage guard cannot pin routing during a registration transition.
func nativeApplyLocalAPI(ctx context.Context, client dynamic.Interface, gv schema.GroupVersion) error {
	if gv.Group == "" {
		gv.Version = "v1" // One legacy registration covers the entire /api prefix.
	}
	services := schema.GroupVersionResource{Group: "apiregistration.k8s.io", Version: "v1", Resource: "apiservices"}
	name := gv.Version + "." + gv.Group
	service, err := client.Resource(services).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		var status apierrors.APIStatus
		if apierrors.IsNotFound(err) && errors.As(err, &status) {
			details := status.Status().Details
			if details != nil && details.Group == services.Group && details.Kind == services.Resource && details.Name == name {
				return nil
			}
		}
		return nativeApplyPreparationError(ctx, err, "Kubernetes apply requires read access to verify the APIService registration")
	}
	group, _, groupErr := unstructured.NestedString(service.Object, "spec", "group")
	version, _, versionErr := unstructured.NestedString(service.Object, "spec", "version")
	backend, _, backendErr := unstructured.NestedFieldNoCopy(service.Object, "spec", "service")
	if service.GroupVersionKind() != services.GroupVersion().WithKind("APIService") || service.GetName() != name ||
		groupErr != nil || group != gv.Group || versionErr != nil || version != gv.Version || backendErr != nil || backend != nil {
		return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply is not supported by remote or unverified APIs")
	}
	return nil
}

func nativeApplyPreparationError(ctx context.Context, err error, unsupported string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		if errors.Is(err, errNativeSchemaRetention) {
			return resourcev2.NewError("UNAVAILABLE", "Kubernetes apply preparation is temporarily unavailable")
		}
		if classified := classifyResourceError(err); classified != nil {
			err = classified
		}
		switch resourcev2.ErrorCode(err) {
		case "UNAVAILABLE", "TIMEOUT", "PROVIDER_ERROR", "RESOURCE_LIMIT", "CONNECTION_ERROR", "CERTIFICATE_ERROR":
			return resourcev2.NewError("UNAVAILABLE", "Kubernetes apply preparation is temporarily unavailable")
		}
	}
	return resourcev2.NewError("UNSUPPORTED", unsupported)
}

// Bind the HTTP target, SSA interpretation and exact patch bytes, not the
// contents of the dry-run response. The digest is evidence, not authorization.
func nativeApplyDigest(request resourcev2.ApplyRequest, gvr schema.GroupVersionResource, topology string, patch []byte) string {
	h := sha256.New()
	encoder := json.NewEncoder(h)
	_ = encoder.Encode("omniview.kubernetes.apply-intent.v1")
	_ = encoder.Encode(struct {
		Route          resourcev2.AccessRoute
		Reference      resourcev2.ResourceReference
		Representation resourcev2.Representation
		Revision       string
		GVR            schema.GroupVersionResource
		Topology       string
		FieldManager   string
	}{request.Route, request.Reference, request.Representation, request.ExpectedRevision, gvr, topology, nativeApplyManager})
	_, _ = h.Write(patch)
	return hex.EncodeToString(h.Sum(nil))
}

// Reuse the generation's authenticated transport and budgets. Use one HTTP
// request directly: client-go PATCH can retry Retry-After responses or log raw
// bodies, and following an HTTP redirect can replay a write at another path.
func nativeApplyPatch(ctx context.Context, client *clients.ClientSet, gvr schema.GroupVersionResource, namespace, name string, patch []byte, preview bool) (*unstructured.Unstructured, error) {
	config := client.RESTConfig
	if config == nil || client.HTTPClient == nil {
		return nil, resourcev2.NewError("UNSUPPORTED", "The Kubernetes apply transport is unavailable")
	}
	base, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes apply endpoint is invalid")
	}
	prefix := "/apis"
	if gvr.Group == "" {
		prefix = "/api"
	}
	base = base.JoinPath(rest.DefaultVersionedAPIPath(prefix, gvr.GroupVersion()))
	if namespace != "" {
		base = base.JoinPath("namespaces", namespace)
	}
	base = base.JoinPath(gvr.Resource, name)
	query := url.Values{
		"fieldManager":    {nativeApplyManager},
		"fieldValidation": {metav1.FieldValidationStrict},
		"force":           {"false"},
	}
	if preview {
		query.Set("dryRun", metav1.DryRunAll)
	}
	base.RawQuery = query.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, base.String(), bytes.NewReader(patch))
	if err != nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes apply endpoint is invalid")
	}
	req.GetBody = nil
	req.Header.Set("Content-Type", string(types.ApplyPatchType))
	req.Header.Set("Accept", "application/json")
	if config.RateLimiter != nil {
		if err := config.RateLimiter.Wait(ctx); err != nil {
			return nil, resourcev2.NewError("RESOURCE_LIMIT", "The Kubernetes apply request could not acquire request capacity")
		}
	}
	transport := *client.HTTPClient
	transport.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	res, err := transport.Do(req)
	if err != nil {
		return nil, nativeApplyResultUnavailable()
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, kubeauth.ResourceResponseLimit+1))
	if err != nil || len(body) > kubeauth.ResourceResponseLimit {
		return nil, nativeApplyResultUnavailable()
	}
	if res.StatusCode != http.StatusOK {
		return nil, nativeApplyRejection(res.StatusCode, body)
	}
	var object unstructured.Unstructured
	if err := kubejson.Unmarshal(body, &object.Object); err != nil || object.Object == nil {
		return nil, nativeApplyResultUnavailable()
	}
	return &object, nil
}

func nativeApplyRejection(code int, body []byte) error {
	var status metav1.Status
	if code < 400 || code >= 500 || json.Unmarshal(body, &status) != nil ||
		status.Kind != "Status" || status.APIVersion != "v1" || status.Status != metav1.StatusFailure || int(status.Code) != code {
		return nativeApplyResultUnavailable()
	}
	switch code {
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		if status.Details != nil {
			for _, cause := range status.Details.Causes {
				if cause.Field == "metadata.uid" || cause.Field == "metadata.resourceVersion" {
					return resourcev2.NewError("CONFLICT", "The reviewed Kubernetes object identity or revision changed")
				}
			}
		}
		if strings.Contains(status.Message, "does not support dry run") {
			return resourcev2.NewError("UNSUPPORTED", "A Kubernetes admission webhook does not support dry run")
		}
		return resourcev2.NewError("INVALID_REQUEST", "Kubernetes rejected the manifest apply request")
	case http.StatusUnauthorized:
		return resourcev2.NewError("UNAUTHORIZED", "Kubernetes could not authenticate the apply request")
	case http.StatusForbidden:
		return resourcev2.NewError("FORBIDDEN", "Kubernetes did not authorize this apply request")
	case http.StatusNotFound:
		return resourcev2.NewError("NOT_FOUND", "The reviewed Kubernetes object was not found")
	case http.StatusMethodNotAllowed, http.StatusNotAcceptable, http.StatusUnsupportedMediaType:
		return resourcev2.NewError("UNSUPPORTED", "This served Kubernetes API does not support apply")
	case http.StatusConflict:
		return resourcev2.NewError("CONFLICT", "The Kubernetes apply conflicts with the object revision or field ownership")
	case http.StatusRequestEntityTooLarge, http.StatusTooManyRequests:
		return resourcev2.NewError("RESOURCE_LIMIT", "The apply request exceeded a Kubernetes resource or rate limit")
	default:
		return nativeApplyResultUnavailable()
	}
}

func nativeApplyResultUnavailable() error {
	return resourcev2.NewError("UNAVAILABLE", "The Kubernetes apply outcome could not be verified")
}
