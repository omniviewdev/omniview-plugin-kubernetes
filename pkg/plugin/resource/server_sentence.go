package resource

import (
	"regexp"
	"slices"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/safetext"
)

// What a refusal says of why. A cluster's message can quote what was sent, and a webhook, an admission policy or a proxy writes what it likes, so no text of another's
// is repeated. A webhook and a policy are named; a refused object is told by the places and the kinds of its causes; and the API server's own sentence is repeated only
// in a known form that holds names and amounts.

const (
	// maxServerSentence keeps a sentence inside what a host shows of the reason of a refused delete (300 runes).
	maxServerSentence = 300
	maxRefuserName    = 128
	clusterSays       = "The cluster says: "
	// invalidObject begins the sentence of a refusal that names places of the object.
	invalidObject = "The cluster rejected the resource request: "
)

var (
	// knownForbidden is the API server's own rules of a 403 whose words are names and amounts: a protected or a closing namespace, a quota, a limit range.
	knownForbidden = regexp.MustCompile(`^[\w.-]+ "[\w.:-]*" is forbidden: (?:this namespace may not be deleted|unable to create new content in namespace [\w-]+ because it is being terminated|exceeded quota: [\w.-]+, requested: [\w.,=/-]+, used: [\w.,=/-]+, limited: [\w.,=/-]+|failed quota: [\w.-]+: must specify [\w.,;:/ -]+|\[?(?:minimum|maximum) [\w./-]+ usage per [A-Za-z]+ is [\w.,;:/ \[\]-]+)$`)
	// podSecurity is the level a Pod does not meet. What follows it quotes the Pod, so it is left out.
	podSecurity = regexp.MustCompile(`^[\w.-]+ "[\w.:-]*" is forbidden: violates PodSecurity "[a-z]+:[\w.]+"`)
	// knownConflict is the API server's own sentences of a 409.
	knownConflict = regexp.MustCompile(`^(?:Operation cannot be fulfilled on [\w.-]+ "[\w.:-]*": (?:the object has been modified; please apply your changes to the latest version and try again|[Tt]he system is ensuring all content is removed from this namespace\.\s+Upon completion, this namespace will automatically be purged by the system\.)|(?:object is being deleted: )?[\w.-]+ "[\w.:-]*" already exists)$`)
	// secretMember is a member whose own members or keys may be secrets: the values of a map, or a name that says so.
	secretMember = regexp.MustCompile(`^(?:data|stringData|binaryData)$|(?i:secret|token|password|credential|key)`)
	// pathSegment is a member's name as a path can say it.
	pathSegment = regexp.MustCompile(`^[\w./-]{1,63}$`)
)

// refuser is the sentence that names the webhook or the policy that denied the request.
func refuser(message string) (string, bool) {
	kind, name, ok := diag.AdmissionRefusal(message)
	if !ok {
		return "", false
	}
	return "Admission " + kind + ` "` + safetext.Limit(safetext.Printable(name), maxRefuserName) + `" denied the request.`, true
}

// ownSentence is the sentence of a refusal with this message: who denied it, or the API server's own words where known finds them, or fixed.
func ownSentence(message, fixed string, known ...*regexp.Regexp) string {
	if said, ok := refuser(message); ok {
		return said
	}
	for _, form := range known {
		if found := form.FindString(message); found != "" {
			said := clusterSays + safetext.Printable(strings.Join(strings.Fields(found), " "))
			if len(said) > maxServerSentence {
				return safetext.Limit(said, maxServerSentence-len("…")) + "…"
			}
			return said
		}
	}
	return fixed
}

// invalidSentence says which places the server refused and what kind of refusal each is, in this plugin's words. No cause's message is read into it: it quotes the value.
func invalidSentence(details *metav1.StatusDetails) string {
	var said []string
	length := len(invalidObject)
	if details != nil {
		for _, cause := range details.Causes {
			path := shownPath(cause.Field)
			if path == "" {
				continue
			}
			place := path + ": " + refusalReason(cause)
			if slices.Contains(said, place) {
				continue
			}
			if length+len(place)+len("; ") > maxServerSentence {
				break
			}
			length += len(place) + len("; ")
			said = append(said, place)
		}
	}
	if len(said) == 0 {
		return clusterRejected
	}
	return invalidObject + strings.Join(said, "; ") + "."
}

// shownPath is a cause's place as a sentence says it. Nothing is named under a map that holds values (a Secret's or a ConfigMap's data) or under a member named
// for a secret: a key there can be as secret as its value. A segment that is no member's name ends the path before it.
func shownPath(field string) string {
	var said strings.Builder
	for _, segment := range causePath(field) {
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
