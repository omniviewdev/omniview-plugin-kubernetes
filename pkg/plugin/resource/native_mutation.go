package resource

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

// NativeMutate admits the selected native verb independently. A type supporting
// create does not thereby promise update or delete. derive, when not nil,
// derives the facts of the object a create or update returns; a delete has none.
//
// It serves a write, its dry run and a field patch (nativePatched). A request with
// DryRun set sends every write with the cluster's dryRun=All, so that it takes the
// verb, the admission and the validation of the write and stores nothing.
//
// Of a kind that a read does not send whole (a Secret), the answer of a dry run or a
// patch holds nothing that says whether a value sent was the one already held
// (withholdComputed), and no dry run or patch of an immutable one changes what is not
// sent: the cluster accepts that only for the value it holds.
//
// Every write asks for strict field validation: a member the kind does not have is refused and named, not dropped while the
// rest is stored. A server from before the option drops it.
//
// An update of a whole object may not change what the cluster writes of its metadata, nor
// the members of kept (nativeKeptMembers), whatever a host was told of them.
func NativeMutate(ctx context.Context, derive *facts.Native, client dynamic.Interface, gvr schema.GroupVersionResource, kind string, namespaced bool, verbs []string, request resourcev2.MutationRequest, representation resourcev2.Representation, kept ...string) (result resourcev2.Record, retErr error) {
	ctx, crud := startNativeCRUD(ctx, nativeCRUDVerb(request.Operation), request.Reference.Address.Type, gvr, namespaced, nativeScopeNamespace(request.Reference.Address.Scope), request.Reference.Address.ID)
	defer func() { crud.end(retErr) }()
	if request.DryRun {
		crud.tried()
	}
	if err := resourcev2.ValidateMutationRequest(request); err != nil {
		return resourcev2.Record{}, err
	}
	if err := ctx.Err(); err != nil {
		return resourcev2.Record{}, err
	}
	if request.Operation != "create" && request.Operation != "update" && request.Operation != "delete" {
		return resourcev2.Record{}, resourcev2.NewError("UNSUPPORTED", "Unknown native Kubernetes mutation")
	}
	if !verbSliceContains(verbs, request.Operation) {
		return resourcev2.Record{}, resourcev2.NewError("UNSUPPORTED", "Kubernetes type does not support the selected native mutation")
	}
	namespace, err := nativeIdentityNamespace(request.Reference.Address.Scope, namespaced)
	if err != nil {
		return resourcev2.Record{}, err
	}
	resource := nativeResourceClient(client, gvr, namespaced, namespace)
	var dryRun []string
	if request.DryRun {
		dryRun = []string{metav1.DryRunAll}
	}
	unread, _ := resourcers.ProjectionLimits(gvr)
	withheld := len(unread) != 0 && (request.DryRun || request.Patch != nil)
	record := func(object *unstructured.Unstructured, err error) (resourcev2.Record, error) {
		if err != nil {
			err = nativeRefusal(err, gvr, request.Patch)
			if request.DryRun {
				err = nativeDryRunError(err)
			} else {
				err = writeoutcome.Mark(err, resourcers.CutWriteError(err))
			}
			return resourcev2.Record{}, err
		}
		// Facts are derived from the values too, a TLS Secret's from its certificate and key together.
		var extractor *facts.Extractor
		if withheld {
			withholdComputed(object)
		} else {
			extractor = derive.For(request.Reference.Address.Provider, request.Reference.Address.Authority)
			if request.DryRun {
				extractor = extractor.DryRun()
			}
		}
		result, err := nativeRecord(object, gvr, request.Reference.Address, namespaced, namespace, representation, extractor)
		if err == nil && withheld {
			result.Coverage = withheldCoverage(result.Coverage)
		}
		// The write is stored: a reply that cannot be read does not say that nothing changed.
		if err != nil && !request.DryRun {
			err = writeoutcome.Unknown(err)
		}
		return result, err
	}
	if request.Patch != nil {
		if !verbSliceContains(verbs, "get") {
			return resourcev2.Record{}, resourcev2.NewError("UNSUPPORTED", "Kubernetes type does not support a patch")
		}
		object, err := nativePatched(ctx, client, resource, gvr, kind, namespace, request)
		if err != nil {
			return resourcev2.Record{}, err
		}
		return record(resource.Update(ctx, object, metav1.UpdateOptions{DryRun: dryRun, FieldValidation: metav1.FieldValidationStrict}))
	}
	if request.Operation == "delete" {
		return nativeDelete(ctx, resource, gvr, namespaced, namespace, request, representation)
	}

	body, err := resourcev2.NativeFromValue(request.Input)
	if err != nil {
		return resourcev2.Record{}, err
	}
	body, err = nativeMutationJSON(body)
	if err != nil {
		return resourcev2.Record{}, err
	}
	objectMap, ok := body.(map[string]any)
	if !ok {
		return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes mutation body must be an object")
	}
	object := &unstructured.Unstructured{Object: objectMap}
	if object.GetName() != request.Reference.Address.ID {
		return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes body name does not match its exact address")
	}
	if object.GetNamespace() != "" && object.GetNamespace() != namespace {
		return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes body namespace does not match its exact address")
	}
	object.SetNamespace(namespace)
	if request.Operation == "create" {
		if request.Reference.Incarnation != nil || request.ExpectedRevision != nil {
			return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Create cannot require an existing incarnation or revision")
		}
		return record(resource.Create(ctx, object, metav1.CreateOptions{DryRun: dryRun, FieldValidation: metav1.FieldValidationStrict}))
	}
	if request.Reference.Incarnation != nil {
		if object.GetUID() != "" && string(object.GetUID()) != *request.Reference.Incarnation {
			return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes body UID does not match its incarnation precondition")
		}
		object.SetUID(types.UID(*request.Reference.Incarnation))
	}
	if request.ExpectedRevision != nil {
		if object.GetResourceVersion() != "" && object.GetResourceVersion() != *request.ExpectedRevision {
			return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", "Kubernetes body revision does not match its revision precondition")
		}
		object.SetResourceVersion(*request.ExpectedRevision)
	}
	places := updateGuardedPlaces(object.Object, kept)
	immutable := request.DryRun && len(unread) != 0
	var held *unstructured.Unstructured
	// A type that cannot be read says nothing to compare with.
	if immutable || len(places) != 0 && verbSliceContains(verbs, "get") {
		if held, err = resource.Get(ctx, request.Reference.Address.ID, metav1.GetOptions{}); err != nil {
			return resourcev2.Record{}, err
		}
		if immutable && held.Object["immutable"] == true {
			return resourcev2.Record{}, resourcev2.NewError("INVALID_REQUEST", immutableUnread)
		}
	}
	if err := guardUpdate(object, held, places); err != nil {
		return resourcev2.Record{}, err
	}
	return record(resource.Update(ctx, object, metav1.UpdateOptions{DryRun: dryRun, FieldValidation: metav1.FieldValidationStrict}))
}

// immutableUnread is the one answer to a change of what no read sends of an immutable
// object, whatever the change holds.
const immutableUnread = "This object is immutable, so a change under data that no read sends is neither tried nor made."

// nativeComputed are the members the cluster computes that differ with whether a write
// changed a value: the owners of the fields, and the versions.
var nativeComputed = [...]string{"managedFields", "resourceVersion", "generation"}

const withheldReason = "The cluster's version and field owners are not sent: they would say whether a value sent was the one held"

func withholdComputed(object *unstructured.Unstructured) {
	metadata, _ := object.Object["metadata"].(map[string]any)
	for _, member := range nativeComputed {
		delete(metadata, member)
	}
}

// withheldCoverage adds what withholdComputed took to what a record says it leaves out.
func withheldCoverage(coverage resourcev2.Coverage) resourcev2.Coverage {
	for _, member := range nativeComputed {
		if path := "/metadata/" + member; !slices.Contains(coverage.Paths, path) {
			coverage.Paths = append(coverage.Paths, path)
		}
	}
	coverage.Reason += "; " + withheldReason
	return coverage
}

// nativeDryRunUnsupported is what a dry run says when an admission webhook declares side
// effects it cannot leave out: the API server then refuses to try the change at all. The
// change itself may be fine, which "the cluster rejected the request" would deny.
const nativeDryRunUnsupported = "An admission webhook of the cluster does not support a dry run, so the cluster cannot check this change without making it."

// nativeDryRunError gives that refusal of a dry run its own class and the plugin's
// sentence, and leaves every other error to the classifier. The API server words it
// `admission webhook "<name>" does not support dry run`; the name is not repeated.
func nativeDryRunError(err error) error {
	var status apierrors.APIStatus
	if errors.As(err, &status) && apierrors.IsBadRequest(err) {
		message := status.Status().Message
		if strings.HasPrefix(message, `admission webhook "`) && strings.HasSuffix(message, `" does not support dry run`) {
			return &resourcev2.ResourceOperationError{Err: err, Code: "UNSUPPORTED", Title: "Dry run not supported", Message: nativeDryRunUnsupported}
		}
	}
	return err
}

// Kubernetes unstructured JSON has signed integers and date-time strings. This
// adapter rejects unsupported unsigned numbers rather than rounding them.
func nativeMutationJSON(value any) (any, error) {
	switch value := value.(type) {
	case uint64:
		return nil, resourcev2.NewError("UNSUPPORTED", "Kubernetes unstructured documents do not support uint64 values")
	case time.Time:
		return value.UTC().Format(time.RFC3339Nano), nil
	case map[string]any:
		for key, child := range value {
			converted, err := nativeMutationJSON(child)
			if err != nil {
				return nil, err
			}
			value[key] = converted
		}
	case []any:
		for index, child := range value {
			converted, err := nativeMutationJSON(child)
			if err != nil {
				return nil, err
			}
			value[index] = converted
		}
	}
	return value, nil
}
