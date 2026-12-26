package diag

import (
	"regexp"
	"strings"
)

// Who refused a request, as the API server's message words it. Only the name is taken from such a message: the rest is the webhook's or the policy's own text, which
// can quote what was sent.
var (
	webhookDenial = regexp.MustCompile(`^admission webhook "([^"]+)" denied the request`)
	policyDenial  = regexp.MustCompile(`^[\w.-]+ "[^"]*" is forbidden: (?:Validating|Mutating)AdmissionPolicy '([^']+)' with binding '[^']+' denied request`)
)

// AdmissionRefusal is the kind and the name of the admission webhook or admission policy that the message says denied the request.
func AdmissionRefusal(message string) (kind, name string, ok bool) {
	if found := webhookDenial.FindStringSubmatch(message); found != nil {
		return "webhook", found[1], true
	}
	if found := policyDenial.FindStringSubmatch(message); found != nil {
		return "policy", found[1], true
	}
	return "", "", false
}

// PathRefused is the message of a 401 where the cluster takes the login and one path alone refuses it. The connection words it so.
const PathRefused = "Login not accepted"

// RuleRefusal reports whether a 403 with this message is a rule that holds for the request whoever sends it, and no missing right: a webhook's or a policy's denial,
// or "<object> is forbidden: <rule>". The API server words a missing right as `is forbidden: User "x" cannot …`, or for a role that grants more than the person
// holds `is attempting to grant RBAC permissions not currently held`; a message of any other form is taken for a right's.
func RuleRefusal(message string) bool {
	if _, _, ok := AdmissionRefusal(message); ok {
		return true
	}
	return strings.Contains(message, " is forbidden: ") && !strings.Contains(message, ` is forbidden: User "`) &&
		!strings.Contains(message, "is attempting to grant RBAC permissions not currently held")
}
