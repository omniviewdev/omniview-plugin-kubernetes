package diag

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/safetext"
)

// ClusterRejected is the sentence of a request the cluster did not take.
const ClusterRejected = "The cluster rejected the resource request."

// RefusedRequest is the sentence of a refusal that is no matter of a right, and whose own is not repeated.
const RefusedRequest = "The cluster refused this request."

// UnservedKind is the sentence of a request for a kind the cluster does not serve.
const UnservedKind = "The cluster does not serve this kind."

// Unserved reports whether the cluster answered that it has no such resource at all, which is not an object of it being absent. The answer
// is the one of the server's router, plain text and no Status, as for a definition or an API service that was removed.
func Unserved(err error) bool {
	return apierrors.IsNotFound(err) && apierrors.IsUnexpectedServerError(err)
}

// What a refusal says of why. A cluster's message can quote what was sent, and a webhook, an admission policy or a proxy writes what it likes, so no text of another's
// is repeated. A webhook and a policy are named; a refused object is told by the places and the kinds of its causes; and the API server's own sentence is repeated only
// in a known form that holds names and amounts.

const (
	// MaxServerSentence keeps a sentence inside what a host shows of the reason of a refused delete (300 runes).
	MaxServerSentence = 300
	maxRefuserName    = 128
	clusterSays       = "The cluster says: "
	// invalidObject begins the sentence of a refusal that names places of the object.
	invalidObject = "The cluster rejected the resource request: "
)

var (
	// KnownForbidden is the API server's own rules of a 403 whose words are names and amounts: a protected or a closing namespace, a quota, a limit range.
	KnownForbidden = regexp.MustCompile(`^[\w.-]+ "[\w.:-]*" is forbidden: (?:this namespace may not be deleted|unable to create new content in namespace [\w-]+ because it is being terminated|exceeded quota: [\w.-]+, requested: [\w.,=/-]+, used: [\w.,=/-]+, limited: [\w.,=/-]+|failed quota: [\w.-]+: must specify [\w.,;:/ -]+|\[?(?:minimum|maximum) [\w./-]+ usage per [A-Za-z]+ is [\w.,;:/ \[\]-]+)$`)
	// QuotaExceeded is the API server's refusal of what would pass a quota of the namespace.
	QuotaExceeded = regexp.MustCompile(`^[\w.-]+ "[\w.:-]*" is forbidden: exceeded quota: `)
	// PodSecurityForm is the level a Pod does not meet. What follows it quotes the Pod, so it is left out.
	PodSecurityForm = regexp.MustCompile(`^[\w.-]+ "[\w.:-]*" is forbidden: violates PodSecurity "[a-z]+:[\w.]+"`)
	// KnownConflict is the API server's own sentences of a 409.
	KnownConflict = regexp.MustCompile(`^(?:Operation cannot be fulfilled on [\w.-]+ "[\w.:-]*": (?:the object has been modified; please apply your changes to the latest version and try again|[Tt]he system is ensuring all content is removed from this namespace\.\s+Upon completion, this namespace will automatically be purged by the system\.)|(?:object is being deleted: )?[\w.-]+ "[\w.:-]*" already exists)$`)
	// secretMember is a member whose own members or keys may be secrets: the values of a map, or a name that says so.
	secretMember = regexp.MustCompile(`^(?:data|stringData|binaryData)$|(?i:secret|token|password|credential|key)`)
	// pathSegment is a member's name as a path can say it.
	pathSegment = regexp.MustCompile(`^[\w./-]{1,63}$`)
)

// Refuser is the sentence that names the webhook or the policy that denied the request.
func Refuser(message string) (string, bool) {
	kind, name, ok := AdmissionRefusal(message)
	if !ok {
		return "", false
	}
	return "Admission " + kind + ` "` + safetext.Limit(safetext.Printable(name), maxRefuserName) + `" denied the request.`, true
}

// OwnSentence is the sentence of a refusal with this message: who denied it, or the API server's own words where known finds them, or fixed.
func OwnSentence(message, fixed string, known ...*regexp.Regexp) string {
	if said, ok := Refuser(message); ok {
		return said
	}
	for _, form := range known {
		if found := form.FindString(message); found != "" {
			said := clusterSays + safetext.Printable(strings.Join(strings.Fields(found), " "))
			if len(said) > MaxServerSentence {
				return safetext.Limit(said, MaxServerSentence-len("…")) + "…"
			}
			return said
		}
	}
	return fixed
}

// maxRuleWords keeps room in a sentence for more places than one rule's.
const maxRuleWords = 200

// RuleWords is what a rule of a CustomResourceDefinition over an object or a list says of the cause it refuses, which often is all that names the field: such a
// cause's place is the object the rule stands on. The server quotes only the type of that value, and what follows is the sentence of the rule's author, or the rule.
// A rule can compose its sentence from the object (messageExpression), so it is kept to one line of maxRuleWords, and it is not read for a kind of the core group
// (a Secret, a ConfigMap), for a kind, a place or words that name a secret, or for a value that the server quotes. A host scrubs what looks like a credential
// besides, and refuses the whole sentence, place and all.
func RuleWords(details *metav1.StatusDetails, cause metav1.StatusCause) (string, bool) {
	if details == nil || details.Group == "" || secretMember.MatchString(details.Kind) || cause.Type != metav1.CauseTypeFieldValueInvalid ||
		slices.ContainsFunc(CausePath(cause.Field), secretMember.MatchString) {
		return "", false
	}
	words, ok := strings.CutPrefix(cause.Message, `Invalid value: "object": `)
	if !ok {
		words, ok = strings.CutPrefix(cause.Message, `Invalid value: "array": `)
	}
	words = strings.TrimRight(safetext.Printable(strings.Join(strings.Fields(words), " ")), ".")
	// Judged whole, before it is cut: what was cut off says what the words are about as much as what is left.
	if secretMember.MatchString(words) {
		return "", false
	}
	if len(words) > maxRuleWords {
		words = safetext.Limit(words, maxRuleWords-len("…")) + "…"
	}
	return words, ok && words != ""
}

// InvalidSentence says which places the server refused and what kind of refusal each is, in this plugin's words. A cause's message is read into it only where it is a
// rule's (RuleWords): every other quotes the value.
func InvalidSentence(details *metav1.StatusDetails) string {
	var said []string
	length := len(invalidObject)
	if details != nil {
		for _, cause := range details.Causes {
			path := shownPath(cause.Field)
			if path == "" {
				continue
			}
			reason := CauseReason(cause)
			if words, ok := RuleWords(details, cause); ok && reason == RefusedNotValid {
				reason = words
			}
			place := path + ": " + reason
			if slices.Contains(said, place) {
				continue
			}
			if length+len(place)+len("; ") > MaxServerSentence {
				break
			}
			length += len(place) + len("; ")
			said = append(said, place)
		}
	}
	if len(said) == 0 {
		return ClusterRejected
	}
	return invalidObject + strings.Join(said, "; ") + "."
}

const (
	causeUnknownField   metav1.CauseType = "unknown field"
	causeDuplicateField metav1.CauseType = "duplicate field"
)

var (
	// strictRefusal begins the API server's answer to a write that asks for strict field validation and holds a field its kind does not have, or one twice.
	strictRefusal = regexp.MustCompile(`^\S+ in version "[^"]*" cannot be handled as a \S+: strict decoding error: `)
	// strictField begins one of the fields that answer names. The name goes to the next one: that of a custom resource is not escaped and can hold a quotation mark.
	strictField = regexp.MustCompile(`(?:^|, )(unknown field|duplicate field) "`)
	// strictName is a name that is shown: one that reads as a member's.
	strictName = regexp.MustCompile(`^[\w.$/\[\]-]{1,200}$`)
)

// StrictCauses are the fields that strict field validation refused, as the causes the server does not send: it says them in the message of a 400 alone. Each is the
// name of a member and no key of a map, and no value is in the answer. unshown counts the fields whose name cannot be shown.
func StrictCauses(message string) (causes []metav1.StatusCause, unshown int) {
	said := message[len(strictRefusal.FindString(message)):]
	if said == message {
		return nil, 0
	}
	found := strictField.FindAllStringSubmatchIndex(said, -1)
	for i, at := range found {
		end := len(said)
		if i+1 < len(found) {
			end = found[i+1][0]
		}
		if name := strings.TrimSuffix(said[at[1]:end], `"`); strictName.MatchString(name) {
			causes = append(causes, metav1.StatusCause{Type: metav1.CauseType(said[at[2]:at[3]]), Field: name})
		} else {
			unshown++
		}
	}
	return causes, unshown
}

// StrictSentence names the fields of StrictCauses, and says how many more there are that it does not name.
func StrictSentence(causes []metav1.StatusCause, unshown int) string {
	said := make([]string, 0, len(causes)+1)
	length := len(invalidObject)
	for _, cause := range causes {
		field := string(cause.Type) + ` "` + cause.Field + `"`
		if slices.Contains(said, field) {
			continue
		}
		if length+len(field)+len("; ") > MaxServerSentence {
			unshown++
			continue
		}
		length += len(field) + len("; ")
		said = append(said, field)
	}
	switch unshown {
	case 0:
	case 1:
		said = append(said, "and another field that cannot be shown")
	default:
		said = append(said, "and "+strconv.Itoa(unshown)+" other fields that cannot be shown")
	}
	return invalidObject + strings.Join(said, "; ") + "."
}

// shownPath is a cause's place as a sentence says it. Nothing is named under a map that holds values (a Secret's or a ConfigMap's data) or under a member named
// for a secret: a key there can be as secret as its value. A segment that is no member's name ends the path before it.
func shownPath(field string) string {
	var said strings.Builder
	for _, segment := range CausePath(field) {
		if !pathSegment.MatchString(segment) {
			break
		}
		switch {
		case strings.Trim(segment, "0123456789") == "" || strings.ContainsAny(segment, "./"):
			said.WriteString("[" + segment + "]")
		default:
			if said.Len() > 0 {
				said.WriteByte('.')
			}
			said.WriteString(segment)
		}
		if secretMember.MatchString(segment) {
			break
		}
	}
	return said.String()
}

// Why the cluster refused a place of a patch. A host reads these words, one for each place of
// ResourceOperationError.Fields, and shows no other text of the plugin's.
const (
	RefusedImmutable  = "cannot be changed after creation"
	RefusedFrozen     = "cannot be changed while the object is marked immutable"
	RefusedRequired   = "required"
	RefusedNotAllowed = "not one of the allowed values"
	RefusedNotValid   = "not valid"
	RefusedTooLong    = "too long or too many"
	RefusedDuplicate  = "duplicate"
	RefusedUnknown    = "unknown field"
	RefusedByPolicy   = "forbidden by a policy"
	RefusedUnsaid     = "refused"
)

// The server's words for a field of an object that its `immutable` member freezes.
const saidFrozen = "field is immutable when `immutable` is set"

// CausePath is the keys and indexes a cause's field names: "spec.ports[0].name" is spec, ports,
// 0 and name, and the dots of "metadata.labels[app.kubernetes.io/name]" are its key's.
func CausePath(field string) []string {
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

// SaysImmutable reports whether a cause's message ends in the server's words for a field that
// cannot change. A message quotes the refused value before what it says of it, so only its end
// is read.
func SaysImmutable(message string) bool {
	return slices.ContainsFunc([]string{"field is immutable", saidFrozen, ": may not change once set"},
		func(words string) bool { return strings.HasSuffix(message, words) })
}

// CauseReason is why a cause refuses its field. The message is read only to know the server's
// words for what cannot change. A StatefulSet's are in the message of a forbidden field, which
// quotes no value and so is read from its start.
func CauseReason(cause metav1.StatusCause) string {
	if strings.HasSuffix(cause.Message, saidFrozen) {
		return RefusedFrozen
	}
	if SaysImmutable(cause.Message) || cause.Type == metav1.CauseTypeForbidden &&
		strings.HasPrefix(cause.Message, "Forbidden: updates to statefulset spec for fields other than ") &&
		strings.HasSuffix(cause.Message, " are forbidden") {
		return RefusedImmutable
	}
	switch cause.Type {
	case metav1.CauseTypeFieldValueRequired:
		return RefusedRequired
	case metav1.CauseTypeFieldValueNotSupported:
		return RefusedNotAllowed
	case metav1.CauseTypeFieldValueInvalid, metav1.CauseTypeTypeInvalid, metav1.CauseTypeForbidden:
		return RefusedNotValid
	case metav1.CauseTypeTooLong, metav1.CauseTypeTooMany:
		return RefusedTooLong
	case causeUnknownField:
		return RefusedUnknown
	case metav1.CauseTypeFieldValueDuplicate, causeDuplicateField:
		return RefusedDuplicate
	default:
		return RefusedUnsaid
	}
}
