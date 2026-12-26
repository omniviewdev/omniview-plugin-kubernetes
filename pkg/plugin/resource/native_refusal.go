package resource

import (
	"errors"
	"slices"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	apivalidation "k8s.io/apimachinery/pkg/api/validation"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	metavalidation "k8s.io/apimachinery/pkg/apis/meta/v1/validation"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"
)

// Why the cluster refused a place of a patch. A host reads these words, one for each place of
// ResourceOperationError.Fields, and shows no other text of the plugin's.
const (
	refusedImmutable  = "cannot be changed after creation"
	refusedFrozen     = "cannot be changed while the object is marked immutable"
	refusedRequired   = "required"
	refusedNotAllowed = "not one of the allowed values"
	refusedNotValid   = "not valid"
	refusedTooLong    = "too long or too many"
	refusedDuplicate  = "duplicate"
	refusedByPolicy   = "forbidden by a policy"
	refusedUnsaid     = "refused"
)

// The server's words for a field of an object that its `immutable` member freezes.
const saidFrozen = "field is immutable when `immutable` is set"

// nativeRefusal adds to the cluster's refusal of a patch which places of the patch it refused
// and why. The cluster's messages quote values, so none of their text is sent: a place is
// named by the patch's own path, or by the cause's where that is inside it, and the reason is
// one of the words above. A refusal that names no place of the patch, and every other error,
// is returned as it is.
func nativeRefusal(err error, gvr schema.GroupVersionResource, patch []resourcev2.FieldChange) error {
	var status apierrors.APIStatus
	if len(patch) == 0 || !errors.As(err, &status) {
		return err
	}
	refusal := status.Status()
	// What quotes a value that was sent is not repeated, here or where the error goes on as it is: what a person typed may be a secret.
	if quotesSent(refusal.Message, patch) {
		err = unrepeatable{err}
	}
	var causes []metav1.StatusCause
	if refusal.Details != nil {
		causes = refusal.Details.Causes
	}
	policy := deniedByPolicy(refusal.Message, causes)
	if !policy && !apierrors.IsInvalid(err) {
		return err
	}
	causes = slices.Clip(causes)
	places := make([][]string, len(causes))
	for i, cause := range causes {
		places[i] = causePath(cause.Field)
		// The server fills a Service's clusterIPs from its clusterIP and refuses a change of the one as of the other.
		if gvr.Group == "" && gvr.Resource == "services" && len(places[i]) > 1 && places[i][0] == "spec" && places[i][1] == "clusterIPs" &&
			!slices.ContainsFunc(patch, func(change resourcev2.FieldChange) bool { return touches(places[i], change.Path) }) {
			places[i] = []string{"spec", "clusterIP"}
		}
		// A cause above several changes says that one of them is wrong, not which, so it names only those the server's own check of one
		// member refuses. What cannot change, and what is too long or too many, is true of them together and is said of each.
		if holdsSeveral(places[i], patch) && !saysImmutable(cause.Message) && cause.Type != metav1.CauseTypeTooLong && cause.Type != metav1.CauseTypeTooMany {
			for _, bad := range badMembers(places[i], patch) {
				causes, places = append(causes, cause), append(places, []string(bad))
			}
			places[i] = nil
		}
	}
	fields := map[string]string{}
	say := func(path resourcev2.FieldPath, reason string) {
		pointer := path.Pointer()
		if _, said := fields[pointer]; !said && len(pointer) <= resourcev2.MaxConflictKeyBytes && len(fields) < resourcev2.MaxConflictFields {
			fields[pointer] = reason
		}
	}
	for _, change := range patch {
		if policy {
			say(change.Path, refusedByPolicy)
			continue
		}
		// What is refused at or inside the change is said of its own place, and only then what holds the change.
		inside := false
		for i, place := range places {
			if len(place) >= len(change.Path) && touches(place, change.Path) {
				inside = true
				say(place, refusalReason(causes[i]))
			}
		}
		if i := nearestPlace(places, change.Path); !inside && i >= 0 {
			say(change.Path, refusalReason(causes[i]))
		}
	}
	if len(fields) == 0 {
		return err
	}
	return &resourcev2.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request", Message: clusterRejected, Fields: fields}
}

// minQuoted is the shortest value looked for in a refusal: a shorter one is a word of the sentence as likely as a quote.
const minQuoted = 6

// quotesSent reports whether the message holds a text that the patch sets.
func quotesSent(message string, patch []resourcev2.FieldChange) bool {
	var quoted func(value resourcev2.Value) bool
	quoted = func(value resourcev2.Value) bool {
		if len(value.String) >= minQuoted && strings.Contains(message, value.String) {
			return true
		}
		for _, item := range value.List {
			if quoted(item) {
				return true
			}
		}
		for _, member := range value.Map {
			if quoted(member) {
				return true
			}
		}
		return false
	}
	return slices.ContainsFunc(patch, func(change resourcev2.FieldChange) bool { return change.Value != nil && quoted(*change.Value) })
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

// nearestPlace is the deepest of the places that touch a change, -1 for none.
func nearestPlace(places [][]string, path resourcev2.FieldPath) int {
	nearest := -1
	for i, place := range places {
		if touches(place, path) && (nearest < 0 || len(place) > len(places[nearest])) {
			nearest = i
		}
	}
	return nearest
}

// badMembers are the changes of a map of labels or annotations that the server's own check of one member refuses.
func badMembers(place []string, patch []resourcev2.FieldChange) []resourcev2.FieldPath {
	var check func(map[string]string, *field.Path) field.ErrorList
	switch place[len(place)-1] {
	case "labels", "matchLabels":
		check = metavalidation.ValidateLabels
	case "annotations":
		check = apivalidation.ValidateAnnotations
	default:
		return nil
	}
	var bad []resourcev2.FieldPath
	for _, change := range patch {
		if len(change.Path) == len(place)+1 && touches(place, change.Path) && change.Value != nil && change.Value.Kind == "string" &&
			len(check(map[string]string{change.Path[len(place)]: change.Value.String}, field.NewPath(place[0], place[1:]...))) != 0 {
			bad = append(bad, change.Path)
		}
	}
	return bad
}

// holdsSeveral reports whether more than one change of the patch is inside the place.
func holdsSeveral(place []string, patch []resourcev2.FieldChange) bool {
	held := 0
	for _, change := range patch {
		if len(place) < len(change.Path) && touches(place, change.Path) {
			held++
		}
	}
	return held > 1
}

// saysImmutable reports whether a cause's message ends in the server's words for a field that
// cannot change. A message quotes the refused value before what it says of it, so only its end
// is read.
func saysImmutable(message string) bool {
	return slices.ContainsFunc([]string{"field is immutable", saidFrozen, ": may not change once set"},
		func(words string) bool { return strings.HasSuffix(message, words) })
}

// refusalReason is why a cause refuses its field. The message is read only to know the server's
// words for what cannot change. A StatefulSet's are in the message of a forbidden field, which
// quotes no value and so is read from its start.
func refusalReason(cause metav1.StatusCause) string {
	if strings.HasSuffix(cause.Message, saidFrozen) {
		return refusedFrozen
	}
	if saysImmutable(cause.Message) || cause.Type == metav1.CauseTypeForbidden &&
		strings.HasPrefix(cause.Message, "Forbidden: updates to statefulset spec for fields other than ") &&
		strings.HasSuffix(cause.Message, " are forbidden") {
		return refusedImmutable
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
