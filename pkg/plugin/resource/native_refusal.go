package resource

import (
	"errors"
	"slices"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Why the cluster refused a place of a patch. A host reads these words, one for each place of
// ResourceOperationError.Fields, and shows no other text of the plugin's.
const (
	refusedImmutable  = "cannot be changed after creation"
	refusedRequired   = "required"
	refusedNotAllowed = "not one of the allowed values"
	refusedNotValid   = "not valid"
	refusedTooLong    = "too long or too many"
	refusedDuplicate  = "duplicate"
	refusedByPolicy   = "forbidden by a policy"
	refusedUnsaid     = "refused"
)

// nativeRefusal adds to the cluster's refusal of a patch which places of the patch it refused
// and why. The cluster's messages quote values, so none of their text is sent: a place is
// named by the patch's own path and the reason is one of the words above. A refusal that names
// no place of the patch, and every other error, is returned as it is.
func nativeRefusal(err error, gvr schema.GroupVersionResource, patch []resourcev2.FieldChange) error {
	var status apierrors.APIStatus
	if len(patch) == 0 || !errors.As(err, &status) {
		return err
	}
	refusal := status.Status()
	var causes []metav1.StatusCause
	if refusal.Details != nil {
		causes = refusal.Details.Causes
	}
	policy := deniedByPolicy(refusal.Message, causes)
	if !policy && !apierrors.IsInvalid(err) {
		return err
	}
	places := make([][]string, len(causes))
	for i, cause := range causes {
		places[i] = causePath(cause.Field)
		// The server fills a Service's clusterIPs from its clusterIP and refuses a change of the one as of the other.
		if gvr.Group == "" && gvr.Resource == "services" && len(places[i]) > 1 && places[i][0] == "spec" && places[i][1] == "clusterIPs" &&
			!slices.ContainsFunc(patch, func(change resourcev2.FieldChange) bool { return touches(places[i], change.Path) }) {
			places[i] = []string{"spec", "clusterIP"}
		}
	}
	fields := map[string]string{}
	for _, change := range patch {
		pointer := change.Path.Pointer()
		if len(pointer) > resourcev2.MaxConflictKeyBytes {
			continue
		}
		reason := refusedByPolicy
		if !policy {
			i := slices.IndexFunc(places, func(place []string) bool { return touches(place, change.Path) })
			if i < 0 {
				continue
			}
			reason = refusalReason(causes[i])
		}
		if fields[pointer] = reason; len(fields) == resourcev2.MaxConflictFields {
			break
		}
	}
	if len(fields) == 0 {
		return err
	}
	return &resourcev2.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request", Message: clusterRejected, Fields: fields}
}

// deniedByPolicy reports whether an admission webhook or an admission policy refused the write.
// The server says so only in its message, which it words itself; a refusal of a policy names no
// field in its causes, where the refusal of an object's fields names each.
func deniedByPolicy(message string, causes []metav1.StatusCause) bool {
	if strings.HasPrefix(message, `admission webhook "`) {
		return strings.Contains(message, `" denied the request`)
	}
	return strings.Contains(message, ` is forbidden: ValidatingAdmissionPolicy '`) &&
		!slices.ContainsFunc(causes, func(cause metav1.StatusCause) bool { return cause.Field != "" })
}

// causePath is the keys and indexes a cause's field names: "spec.ports[0].name" is spec, ports,
// 0 and name, and the dots of "metadata.labels[app.kubernetes.io/name]" are its key's.
func causePath(field string) []string {
	var path []string
	for field != "" {
		var segment string
		if inner, bracketed := strings.CutPrefix(field, "["); bracketed {
			segment, field, _ = strings.Cut(inner, "]")
		} else if end := strings.IndexAny(field, ".["); end >= 0 {
			segment, field = field[:end], field[end:]
		} else {
			segment, field = field, ""
		}
		path = append(path, segment)
		field = strings.TrimPrefix(field, ".")
	}
	return path
}

// touches reports whether the place of a cause is the place of a change, holds it, or is inside it.
func touches(place []string, path resourcev2.FieldPath) bool {
	n := min(len(place), len(path))
	return n > 0 && slices.Equal(place[:n], path[:n])
}

// refusalReason is why a cause refuses its field. The message is read only to know the server's
// words for a field that cannot change. It quotes the refused value before what it says of it,
// so only its end is read.
func refusalReason(cause metav1.StatusCause) string {
	for _, immutable := range [...]string{"field is immutable", "field is immutable when `immutable` is set", ": may not change once set"} {
		if strings.HasSuffix(cause.Message, immutable) {
			return refusedImmutable
		}
	}
	switch cause.Type {
	case metav1.CauseTypeFieldValueRequired:
		return refusedRequired
	case metav1.CauseTypeFieldValueNotSupported:
		return refusedNotAllowed
	case metav1.CauseTypeFieldValueInvalid, metav1.CauseTypeTypeInvalid, metav1.CauseTypeForbidden:
		return refusedNotValid
	case metav1.CauseTypeTooLong, metav1.CauseTypeTooMany:
		return refusedTooLong
	case metav1.CauseTypeFieldValueDuplicate:
		return refusedDuplicate
	default:
		return refusedUnsaid
	}
}
