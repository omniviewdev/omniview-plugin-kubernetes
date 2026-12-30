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

	"github.com/omniview/kubernetes/pkg/diag"
)

// nativeRefusal adds to the cluster's refusal of a patch which places of the patch it refused
// and why. The cluster's messages quote values, so none of their text is sent: a place is
// named by the patch's own path, or by the cause's where that is inside it, and the reason is
// one of the words above. A refusal that names no place of the patch, and every other error,
// is returned as it is. A field that strict validation refuses is named for every write, a patch or not (strictlyRefused).
func nativeRefusal(err error, gvr schema.GroupVersionResource, patch []resourcev2.FieldChange) error {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return err
	}
	refusal := status.Status()
	// Where no name can be shown, the refusal is told in the general words.
	if causes, unshown := diag.StrictCauses(refusal.Message); len(causes) != 0 {
		return strictlyRefused(err, causes, unshown, patch)
	}
	if len(patch) == 0 {
		return err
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
		places[i] = diag.CausePath(cause.Field)
		// The server fills a Service's clusterIPs from its clusterIP and refuses a change of the one as of the other.
		if gvr.Group == "" && gvr.Resource == "services" && len(places[i]) > 1 && places[i][0] == "spec" && places[i][1] == "clusterIPs" &&
			!slices.ContainsFunc(patch, func(change resourcev2.FieldChange) bool { return touches(places[i], change.Path) }) {
			places[i] = []string{"spec", "clusterIP"}
		}
		// A cause above several changes says that one of them is wrong, not which, so it names only those the server's own check of one
		// member refuses. What cannot change, and what is too long or too many, is true of them together and is said of each.
		if holdsSeveral(places[i], patch) && !diag.SaysImmutable(cause.Message) && cause.Type != metav1.CauseTypeTooLong && cause.Type != metav1.CauseTypeTooMany {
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
			say(change.Path, diag.RefusedByPolicy)
			continue
		}
		// What is refused at or inside the change is said of its own place, and only then what holds the change.
		inside := false
		for i, place := range places {
			if len(place) >= len(change.Path) && touches(place, change.Path) {
				inside = true
				say(place, diag.CauseReason(causes[i]))
			}
		}
		if i := nearestPlace(places, change.Path); !inside && i >= 0 {
			say(change.Path, diag.CauseReason(causes[i]))
		}
	}
	if len(fields) == 0 {
		return err
	}
	// A rule's own words name what the words of a field's place do not.
	message := diag.ClusterRejected
	if !policy && slices.ContainsFunc(causes, func(cause metav1.StatusCause) bool { _, ok := diag.RuleWords(refusal.Details, cause); return ok }) {
		message = diag.InvalidSentence(refusal.Details)
	}
	return &resourcev2.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request", Message: message, Fields: fields}
}

// strictlyRefused is the refusal of a write that holds fields its kind does not have. The sentence names them, and counts the unshown. The map names those of a patch by the
// patch's own places, as nativeRefusal does: the object can hold one that the patch did not bring.
func strictlyRefused(err error, causes []metav1.StatusCause, unshown int, patch []resourcev2.FieldChange) error {
	fields := map[string]string{}
	for _, cause := range causes {
		place := resourcev2.FieldPath(diag.CausePath(cause.Field))
		if len(patch) != 0 {
			i := slices.IndexFunc(patch, func(change resourcev2.FieldChange) bool { return touches(place, change.Path) })
			if i < 0 {
				continue
			}
			if len(place) < len(patch[i].Path) {
				place = patch[i].Path
			}
		}
		pointer := place.Pointer()
		if _, said := fields[pointer]; !said && len(pointer) <= resourcev2.MaxConflictKeyBytes && len(fields) < resourcev2.MaxConflictFields {
			fields[pointer] = diag.CauseReason(cause)
		}
	}
	return &resourcev2.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request",
		Message: diag.StrictSentence(causes, unshown), Fields: fields}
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
