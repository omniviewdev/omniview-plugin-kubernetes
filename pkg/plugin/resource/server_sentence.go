package resource

import (
	"errors"
	"regexp"
	"strings"
	"unicode"

	"github.com/omniview/kubernetes/pkg/safetext"
)

// A refusal of a write says why, and the reason is often the whole answer ("this namespace may not be deleted", a quota, a policy of an admission webhook). The
// server's sentence is shown, cleaned and bounded, unless it may repeat a secret.

// maxServerSentence keeps the sentence, with the mark of its cut, inside what a host shows of a provider's text.
const maxServerSentence = 500

// ruleRefusal reports whether a 403 is a rule of the cluster that holds for the request whoever sends it: an admission webhook's denial, or "<object> is forbidden:
// <rule>" where the rule is not the API server's refusal of a right (`User "x" cannot delete resource "y"`). A 403 of any other form is taken for a right's.
func ruleRefusal(message string) bool {
	return strings.HasPrefix(message, webhookDenial) || strings.Contains(message, " is forbidden: ") && !strings.Contains(message, ` is forbidden: User "`)
}

// webhookDenial is how the API server begins the refusal of an admission webhook.
const webhookDenial = `admission webhook "`

var (
	// secretLike is what a sentence holds that may quote a secret: the word for one, a header, a key block, a URL with a login, or an object written out whole.
	secretLike = regexp.MustCompile(`(?i)secret|passw|token|bearer |authorization:|credential|private.?key|api.?key|-----begin|://[^/\s]*@|\{"|map\[`)
	// opaqueRun is a long run without a break: a key or a hash where it has capitals, small letters and digits, which no name of Kubernetes has.
	opaqueRun = regexp.MustCompile(`[A-Za-z0-9+/_=-]{32,}`)
)

// unrepeatable marks the refusal of a write of an object that a read does not send whole (a Secret): none of the cluster's words are repeated, since a webhook may
// quote a value with nothing around it that says what it is.
type unrepeatable struct{ error }

func (u unrepeatable) Unwrap() error { return u.error }

// serverSentence is the server's own sentence for a refusal, or fixed where it has none that may be repeated.
func serverSentence(err error, message, fixed string) string {
	if errors.As(err, new(unrepeatable)) || secretLike.MatchString(message) || holdsKey(opaqueRun.FindAllString(message, -1)) {
		return fixed
	}
	sentence := safetext.Printable(strings.Join(strings.Fields(message), " "))
	switch {
	case sentence == "":
		return fixed
	case len(sentence) > maxServerSentence:
		return safetext.Limit(sentence, maxServerSentence) + "…"
	}
	return sentence
}

// holdsKey reports whether one of the runs has capitals, small letters and digits.
func holdsKey(runs []string) bool {
	for _, run := range runs {
		if strings.ContainsFunc(run, unicode.IsUpper) && strings.ContainsFunc(run, unicode.IsLower) && strings.ContainsFunc(run, unicode.IsDigit) {
			return true
		}
	}
	return false
}
