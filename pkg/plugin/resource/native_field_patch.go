package resource

import (
	"context"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
)

// A field patch of a native object is one read and one update. Neither of Kubernetes' patch
// types means what the SDK means by a patch: a merge patch removes what is set to null and can
// expect nothing, and a JSON patch can neither expect a place to be absent nor add under a
// parent that is missing. So the plugin reads the object, checks every expectation against it,
// changes it in memory, and replaces it under the resourceVersion it read. The cluster refuses
// that update as a conflict when the object has changed since, and nothing tries again: a
// second try would apply the changes over what another writer just wrote.
//
// It takes the access rules' get and update, as the update of a whole object takes update. A
// user who may patch and may not update is refused by the cluster.
//
// A server can store something else than it was sent and answer success: it keeps a member a
// client does not write, gives a default in place of what was removed, or a webhook changes a
// value. A patch that was so stored is a CONFLICT that names the places (checkStored): the
// SDK has no outcome of its own for it.

// The sentences of a refused patch. Each is the plugin's own and none holds a value.
const (
	patchMoved        = "This value is not what the change expects."
	patchUnreadValue  = "No read sends the value held here, so a change cannot expect one."
	patchNotVersioned = "The cluster gave this object no version, so a change to it cannot be guarded."
	patchPinned       = "A patch cannot change what names the object or what the cluster writes of it: apiVersion, kind, and the metadata of its name, version, deletion and field owners."
	patchPinnedPlace  = "A patch cannot change this."
	patchKept         = "The cluster keeps this as it was, so a change of it would be ignored."
	patchNull         = "The cluster may not keep a null here. Remove the field instead."
	patchDifferently  = "The cluster stored this change, but not as it was sent. Read the object again."
	patchOtherValue   = "The cluster stored another value here."
	patchOtherObject  = "The cluster answered another object than the one asked."
)

// patchPinnedPaths are the places a patch leaves as they are: what names the object, and what
// the cluster writes of its version, its deletion and its field owners. A change of
// metadata.resourceVersion would take the condition off the update, and the server ignores or
// restores a change of the others while it stores the rest.
var patchPinnedPaths = [...]resourcev2.FieldPath{
	{"apiVersion"}, {"kind"},
	{"metadata", "name"}, {"metadata", "namespace"}, {"metadata", "uid"},
	{"metadata", "resourceVersion"}, {"metadata", "generation"}, {"metadata", "creationTimestamp"},
	{"metadata", "deletionTimestamp"}, {"metadata", "deletionGracePeriodSeconds"}, {"metadata", "managedFields"},
}

// nativeKeptMembers are the members of an object of the kind that its update ignores: a status
// with a subresource of its own, and the spec of a CertificateSigningRequest.
func nativeKeptMembers(binding nativeType) []string {
	var kept []string
	if _, ok := binding.Subresources["status"]; ok {
		kept = append(kept, "status")
	}
	if binding.GVR.Group == "certificates.k8s.io" && binding.GVR.Resource == "certificatesigningrequests" {
		kept = append(kept, "spec")
	}
	return kept
}

// checkPatchOfKeptMembers refuses a change the server would leave out while it stores the rest:
// a patch is all or none.
func checkPatchOfKeptMembers(kept []string, patch []resourcev2.FieldChange) error {
	var refused []resourcev2.FieldPath
	for _, change := range patch {
		if slices.Contains(kept, change.Path[0]) {
			refused = append(refused, change.Path)
		}
	}
	return refusedPlaces(patchKept, patchKept, refused)
}

// refusedPlaces is the refusal of the places of a patch, nil for none.
func refusedPlaces(message, place string, paths []resourcev2.FieldPath) error {
	if len(paths) == 0 {
		return nil
	}
	return &resourcev2.ResourceOperationError{Code: "INVALID_REQUEST", Message: message, Fields: resourcev2.ConflictFields(place, paths...)}
}

// nativePatch is a patch made on what was read: the object to send, and what each place held
// before.
type nativePatch struct {
	object  *unstructured.Unstructured
	changes []resourcev2.FieldChange
	before  []any
}

// nativePatched reads the object a patch names and returns it with the changes made, carrying
// the resourceVersion it was read at. It writes nothing.
func nativePatched(ctx context.Context, client dynamic.Interface, resource dynamic.ResourceInterface, gvr schema.GroupVersionResource, kind, namespace string, request resourcev2.MutationRequest) (nativePatch, error) {
	var none nativePatch
	// Before the read, so that no answer depends on what the object holds.
	if err := checkPatchExpectationsReadable(gvr, request.Patch); err != nil {
		return none, err
	}
	if err := checkPatchNulls(ctx, client, gvr, request.Patch); err != nil {
		return none, err
	}
	object, err := resource.Get(ctx, request.Reference.Address.ID, metav1.GetOptions{})
	if err != nil {
		return none, err
	}
	// The update names its object by what the read answered.
	if object.GetAPIVersion() != gvr.GroupVersion().String() || object.GetKind() != kind ||
		object.GetName() != request.Reference.Address.ID || object.GetNamespace() != namespace {
		return none, resourcev2.NewError("PROVIDER_ERROR", patchOtherObject)
	}
	if request.Reference.Incarnation != nil && string(object.GetUID()) != *request.Reference.Incarnation {
		return none, resourcev2.NewError("RESET_REQUIRED", "Kubernetes object incarnation changed")
	}
	version := object.GetResourceVersion()
	if version == "" {
		return none, resourcev2.NewError("UNSUPPORTED", patchNotVersioned)
	}
	if request.ExpectedRevision != nil && version != *request.ExpectedRevision {
		return none, resourcev2.NewError("CONFLICT", "Kubernetes object revision changed")
	}
	// The cluster accepts a change under the data of an immutable object only where it changes nothing.
	if unread, _ := resourcers.ProjectionLimits(gvr); object.Object["immutable"] == true &&
		slices.ContainsFunc(request.Patch, func(change resourcev2.FieldChange) bool { return underUnread(change.Path, unread) }) {
		return none, resourcev2.NewError("INVALID_REQUEST", immutableUnread)
	}
	before := make([]any, len(request.Patch))
	for i, change := range request.Patch {
		before[i], _, _ = patchPlace(object.Object, change.Path)
	}
	if err := applyFieldPatch(object.Object, request.Patch); err != nil {
		return none, err
	}
	return nativePatch{object: object, changes: request.Patch, before: before}, nil
}

// underUnread reports whether a path is under what no read sends, or holds some of it.
func underUnread(path resourcev2.FieldPath, unread []string) bool {
	place := path.Pointer() + "/"
	return slices.ContainsFunc(unread, func(limit string) bool {
		limit += "/"
		return strings.HasPrefix(place, limit) || strings.HasPrefix(limit, place)
	})
}

// checkPatchExpectationsReadable refuses an expected value of a place whose value no read sends
// (resourcers.ProjectionLimits: what a Secret holds). Whether the expectation holds would say
// what the object holds, one guess at a time. An expected absence says only what a read shows:
// which keys there are.
func checkPatchExpectationsReadable(gvr schema.GroupVersionResource, patch []resourcev2.FieldChange) error {
	unread, _ := resourcers.ProjectionLimits(gvr)
	if len(unread) == 0 {
		return nil
	}
	var refused []resourcev2.FieldPath
	for _, change := range patch {
		if change.Expected != nil && underUnread(change.Path, unread) {
			refused = append(refused, change.Path)
		}
	}
	return refusedPlaces(patchUnreadValue, patchUnreadValue, refused)
}

// checkPatchNulls refuses a Set of a null the cluster would not store: it leaves a null of a
// built-in kind out or puts its default there, and keeps one of a custom resource only where the
// definition says nullable. A definition that cannot be read says nothing.
func checkPatchNulls(ctx context.Context, client dynamic.Interface, gvr schema.GroupVersionResource, patch []resourcev2.FieldChange) error {
	var nulls []resourcev2.FieldChange
	for _, change := range patch {
		if change.Value != nil && holdsNull(*change.Value) {
			nulls = append(nulls, change)
		}
	}
	if len(nulls) == 0 {
		return nil
	}
	var root map[string]any
	if !nativeBuiltinGroup(gvr.Group) {
		definition, err := client.Resource(nativeRegistrationResources[0]).Get(ctx, gvr.Resource+"."+gvr.Group, metav1.GetOptions{})
		switch {
		case apierrors.IsNotFound(err), apierrors.IsForbidden(err):
		case err != nil:
			return err
		default:
			root = definitionSchema(definition.Object, gvr.Version)
		}
	}
	var refused []resourcev2.FieldPath
	for _, change := range nulls {
		node := root
		for _, key := range change.Path {
			node = schemaMember(node, key)
		}
		if !nullsKept(node, *change.Value) {
			refused = append(refused, change.Path)
		}
	}
	return refusedPlaces(patchNull, patchNull, refused)
}

func holdsNull(value resourcev2.Value) bool {
	switch value.Kind {
	case "null":
		return true
	case "list":
		return slices.ContainsFunc(value.List, holdsNull)
	case "map":
		for _, member := range value.Map {
			if holdsNull(member) {
				return true
			}
		}
	}
	return false
}

// definitionSchema is the schema a CustomResourceDefinition gives a version, nil for none.
func definitionSchema(definition map[string]any, version string) map[string]any {
	versions, _, _ := unstructured.NestedFieldNoCopy(definition, "spec", "versions")
	list, _ := versions.([]any)
	for _, entry := range list {
		if served, _ := entry.(map[string]any); served["name"] == version {
			described, _ := served["schema"].(map[string]any)
			root, _ := described["openAPIV3Schema"].(map[string]any)
			return root
		}
	}
	return nil
}

// schemaMember is the schema of a member of an object schema, nil for one it does not describe.
func schemaMember(node map[string]any, key string) map[string]any {
	properties, _ := node["properties"].(map[string]any)
	member, ok := properties[key].(map[string]any)
	if !ok {
		member, _ = node["additionalProperties"].(map[string]any)
	}
	return member
}

// nullsKept reports whether the schema says nullable for every null of value.
func nullsKept(node map[string]any, value resourcev2.Value) bool {
	switch value.Kind {
	case "null":
		return node["nullable"] == true
	case "list":
		items, _ := node["items"].(map[string]any)
		return !slices.ContainsFunc(value.List, func(member resourcev2.Value) bool { return !nullsKept(items, member) })
	case "map":
		for key, member := range value.Map {
			if !nullsKept(schemaMember(node, key), member) {
				return false
			}
		}
	}
	return true
}

// checkStored compares what the cluster stored with what was sent, at each place the patch
// changed.
func (p nativePatch) checkStored(gvr schema.GroupVersionResource, stored map[string]any) error {
	unread, _ := resourcers.ProjectionLimits(gvr)
	var differs []resourcev2.FieldPath
	for i, change := range p.changes {
		// A Secret's stringData is written into data and never answered.
		if change.Path[0] == "stringData" && len(unread) != 0 {
			continue
		}
		sent, sentFound, _ := patchPlace(p.object.Object, change.Path)
		got, found, _ := patchPlace(stored, change.Path)
		if !storedAsSent(p.before[i], sent, sentFound, got, found) {
			differs = append(differs, change.Path)
		}
	}
	if len(differs) == 0 {
		return nil
	}
	return &resourcev2.ResourceOperationError{Code: "CONFLICT", Message: patchDifferently, Fields: resourcev2.ConflictFields(patchOtherValue, differs...)}
}

// storedAsSent reports whether a place holds what was sent. The cluster leaves a false, a zero
// and an empty text, map or list out of what it answers, and fills a map with defaults: neither
// is a difference. A member it keeps that was there before and was not sent is one.
func storedAsSent(before, sent any, sentFound bool, stored any, found bool) bool {
	if !sentFound || !found {
		return sentFound == found || (sentFound && isZero(sent)) || (found && isZero(stored))
	}
	switch sent := sent.(type) {
	case map[string]any:
		held, ok := stored.(map[string]any)
		if !ok {
			return false
		}
		was, _ := before.(map[string]any)
		for key, member := range sent {
			got, found := held[key]
			if !storedAsSent(was[key], member, true, got, found) {
				return false
			}
		}
		for key, got := range held {
			if _, ok := sent[key]; ok {
				continue
			}
			if _, restored := was[key]; restored && !isZero(got) {
				return false
			}
		}
		return true
	case []any:
		held, ok := stored.([]any)
		if !ok || len(held) != len(sent) {
			return false
		}
		was, _ := before.([]any)
		for i := range sent {
			var old any
			if len(was) == len(sent) {
				old = was[i]
			}
			if !storedAsSent(old, sent[i], true, held[i], true) {
				return false
			}
		}
		return true
	case int64:
		if held, ok := stored.(float64); ok {
			return held == float64(sent)
		}
	case float64:
		if held, ok := stored.(int64); ok {
			return float64(held) == sent
		}
	case string:
		if held, ok := stored.(string); ok && held != sent {
			a, errA := time.Parse(time.RFC3339Nano, sent)
			b, errB := time.Parse(time.RFC3339Nano, held)
			return errA == nil && errB == nil && a.Equal(b)
		}
	}
	return reflect.DeepEqual(sent, stored)
}

func isZero(value any) bool {
	switch value := value.(type) {
	case bool:
		return !value
	case int64:
		return value == 0
	case float64:
		return value == 0
	case string:
		return value == ""
	case map[string]any:
		return len(value) == 0
	case []any:
		return len(value) == 0
	}
	return false
}

// applyFieldPatch makes the changes of a valid patch to object, all or none as far as its
// caller is concerned: on an error object is to be discarded. The meaning is the SDK's
// (resourcev2.FieldChange).
func applyFieldPatch(object map[string]any, patch []resourcev2.FieldChange) error {
	var conflicts []resourcev2.FieldPath
	for _, change := range patch {
		if !patchHolds(object, change) {
			conflicts = append(conflicts, change.Path)
		}
	}
	if len(conflicts) != 0 {
		return &resourcev2.ResourceOperationError{Code: "CONFLICT", Message: "The Kubernetes object is not as the change expects.", Fields: resourcev2.ConflictFields(patchMoved, conflicts...)}
	}
	var pinned [len(patchPinnedPaths)]any
	for i, path := range patchPinnedPaths {
		pinned[i], _, _ = patchPlace(object, path)
	}
	for _, change := range patch {
		last := len(change.Path) - 1
		parent := object
		for _, key := range change.Path[:last] {
			next, ok := parent[key].(map[string]any)
			if !ok {
				if change.Remove {
					parent = nil
					break
				}
				next = map[string]any{}
				parent[key] = next
			}
			parent = next
		}
		if change.Remove {
			delete(parent, change.Path[last])
			continue
		}
		value, err := resourcev2.NativeFromValue(*change.Value)
		if err != nil {
			return err
		}
		if parent[change.Path[last]], err = nativeMutationJSON(value); err != nil {
			return err
		}
	}
	var refused []resourcev2.FieldPath
	for i, path := range patchPinnedPaths {
		if now, _, _ := patchPlace(object, path); reflect.DeepEqual(now, pinned[i]) {
			continue
		}
		for _, change := range patch {
			if n := min(len(change.Path), len(path)); slices.Equal(change.Path[:n], path[:n]) {
				refused = append(refused, change.Path)
			}
		}
	}
	return refusedPlaces(patchPinned, patchPinnedPlace, refused)
}

// patchPlace is what object holds at path. mapped is false when a parent of the place exists
// and is not a map.
func patchPlace(object map[string]any, path resourcev2.FieldPath) (value any, found, mapped bool) {
	for i, key := range path {
		member, ok := object[key]
		if !ok {
			return nil, false, true
		}
		if i == len(path)-1 {
			return member, true, true
		}
		if object, ok = member.(map[string]any); !ok {
			return nil, false, false
		}
	}
	return nil, false, true
}

func patchHolds(object map[string]any, change resourcev2.FieldChange) bool {
	value, found, mapped := patchPlace(object, change.Path)
	switch {
	case !mapped:
		return false
	case change.ExpectAbsent:
		return !found
	case change.Expected != nil:
		return found && sameAsExpected(value, *change.Expected)
	}
	return true
}

// sameAsExpected reports whether a value of an object, as its JSON was decoded, is the value
// the change expects. Kinds match: an integer is no double. A time is the exception JSON
// forces: the cluster holds it as text, which is equal when it names the same instant.
func sameAsExpected(held any, expected resourcev2.Value) bool {
	switch held := held.(type) {
	case nil:
		return expected.Kind == "null"
	case bool:
		return expected.Kind == "bool" && expected.Bool == held
	case int64:
		return expected.Kind == "int64" && expected.Int == strconv.FormatInt(held, 10)
	case float64:
		return expected.Kind == "double" && expected.Double == held
	case string:
		if expected.Kind == "timestamp" {
			a, errA := time.Parse(time.RFC3339Nano, held)
			b, errB := time.Parse(time.RFC3339Nano, expected.Timestamp)
			return errA == nil && errB == nil && a.Equal(b)
		}
		return expected.Kind == "string" && expected.String == held
	case []any:
		if expected.Kind != "list" || len(expected.List) != len(held) {
			return false
		}
		for i := range held {
			if !sameAsExpected(held[i], expected.List[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		if expected.Kind != "map" || len(expected.Map) != len(held) {
			return false
		}
		for key, member := range held {
			other, ok := expected.Map[key]
			if !ok || !sameAsExpected(member, other) {
				return false
			}
		}
		return true
	}
	return false
}
