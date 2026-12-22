package resource

import (
	"context"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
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

// The sentences of a refused patch. Each is the plugin's own and none holds a value.
const (
	patchMoved        = "This value is not what the change expects."
	patchUnreadValue  = "No read sends the value held here, so a change cannot expect one."
	patchNotVersioned = "The cluster gave this object no version, so a change to it cannot be guarded."
	patchPinned       = "A patch cannot change what names the object or its version: apiVersion, kind, and the name, namespace, uid, resourceVersion, generation and creationTimestamp of its metadata."
)

// patchPinnedPaths are the places a patch leaves as they are: what names the object, and what
// the cluster writes of its version. A change of metadata.resourceVersion would take the
// condition off the update, and the server ignores a change of some of the others.
var patchPinnedPaths = [...]resourcev2.FieldPath{
	{"apiVersion"}, {"kind"},
	{"metadata", "name"}, {"metadata", "namespace"}, {"metadata", "uid"},
	{"metadata", "resourceVersion"}, {"metadata", "generation"}, {"metadata", "creationTimestamp"},
}

// nativePatched reads the object a patch names and returns it with the changes made, carrying
// the resourceVersion it was read at. It writes nothing.
func nativePatched(ctx context.Context, resource dynamic.ResourceInterface, gvr schema.GroupVersionResource, request resourcev2.MutationRequest) (*unstructured.Unstructured, error) {
	// Before the read, so that no answer depends on what the object holds.
	if err := checkPatchExpectationsReadable(gvr, request.Patch); err != nil {
		return nil, err
	}
	object, err := resource.Get(ctx, request.Reference.Address.ID, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	if request.Reference.Incarnation != nil && string(object.GetUID()) != *request.Reference.Incarnation {
		return nil, resourcev2.NewError("RESET_REQUIRED", "Kubernetes object incarnation changed")
	}
	version := object.GetResourceVersion()
	if version == "" {
		return nil, resourcev2.NewError("UNSUPPORTED", patchNotVersioned)
	}
	if request.ExpectedRevision != nil && version != *request.ExpectedRevision {
		return nil, resourcev2.NewError("CONFLICT", "Kubernetes object revision changed")
	}
	if err := applyFieldPatch(object.Object, request.Patch); err != nil {
		return nil, err
	}
	return object, nil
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
		if change.Expected == nil {
			continue
		}
		place := change.Path.Pointer() + "/"
		for _, limit := range unread {
			if limit += "/"; strings.HasPrefix(place, limit) || strings.HasPrefix(limit, place) {
				refused = append(refused, change.Path)
				break
			}
		}
	}
	if len(refused) == 0 {
		return nil
	}
	return &resourcev2.ResourceOperationError{Code: "INVALID_REQUEST", Message: patchUnreadValue, Fields: resourcev2.ConflictFields(patchUnreadValue, refused...)}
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
	for i, path := range patchPinnedPaths {
		if now, _, _ := patchPlace(object, path); !reflect.DeepEqual(now, pinned[i]) {
			return resourcev2.NewError("INVALID_REQUEST", patchPinned)
		}
	}
	return nil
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
