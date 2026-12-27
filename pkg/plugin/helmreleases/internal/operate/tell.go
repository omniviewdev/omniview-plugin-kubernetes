package operate

import (
	"context"
	"errors"
	"io"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"helm.sh/helm/v4/pkg/kube"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// told is what may be said of an error. The text of a server, a webhook and a template can hold a value, so nothing
// of it is repeated but names that Kubernetes itself writes in a known form.
type told struct {
	// holder is the program that owns what a server-side apply would change.
	holder string
	text   string
	// immutable says that a field cannot change, and untried that the answer says nothing about the real request.
	// own says of the latter that only what Helm does with its own fields could not be tried, which is no risk.
	immutable, untried, own bool
	// denied says that the login lacks a permission, and away that the cluster did not answer.
	denied, away bool
}

var (
	webhookName  = regexp.MustCompile(`admission webhook "([a-z0-9][a-z0-9.-]{0,252})" denied`)
	refusedVerb  = regexp.MustCompile(` cannot (get|list|watch|create|update|patch|delete) resource "`)
	managerName  = regexp.MustCompile(`conflicts? with "([A-Za-z0-9][A-Za-z0-9._-]{0,62})"`)
	unready      = regexp.MustCompile(`resource ([A-Za-z0-9]+)/([a-z0-9.-]*)/([a-z0-9.:-]+) not ready\.`)
	cannotChange = []string{"field is immutable", "are forbidden", "may not change once set", "is immutable", "cannot be changed"}
)

// noLogin says that a request failed before it was sent, or was refused, because there is no login for it.
func noLogin(err error) bool { return cluster.LoginRefused(err) || cluster.LoggingIn(err) }

func explain(err error, what string) told {
	var status apierrors.APIStatus
	var text string
	switch {
	case meta.IsNoMatchError(err):
		return told{text: "The cluster does not serve this kind."}
	case errors.As(err, &status):
		text = status.Status().Message // Around it, the error can be one that was made safe to print.
	case noLogin(err):
		return told{text: "The login ended.", away: true, untried: true}
	case errors.Is(err, context.DeadlineExceeded):
		return told{text: "The cluster did not answer in time.", away: true, untried: true}
	case unreached(err):
		return told{text: "The cluster could not be reached.", away: true, untried: true}
	default:
		return told{text: "Helm could not go on."}
	}
	answer := status.Status()
	switch {
	case strings.Contains(text, "does not support dry run"):
		return told{text: "An admission webhook does not allow a dry run.", untried: true}
	case webhookName.MatchString(text):
		return told{text: "The admission webhook " + webhookName.FindStringSubmatch(text)[1] + " refuses it."}
	case strings.Contains(text, "failed calling webhook"):
		return told{text: "An admission webhook did not answer."}
	case strings.Contains(text, "exceeded quota"):
		return told{text: "It is more than the quota of the namespace allows."}
	case answer.Reason == metav1.StatusReasonForbidden && refusedVerb.MatchString(text):
		return told{text: "This login may not " + refusedVerb.FindStringSubmatch(text)[1] + " " + what + ".", denied: true}
	case answer.Reason == metav1.StatusReasonForbidden:
		return told{text: "The cluster forbids it."}
	case answer.Reason == metav1.StatusReasonUnauthorized:
		return told{text: "The login was not accepted.", denied: true}
	case answer.Reason == metav1.StatusReasonNotFound && answer.Details != nil && answer.Details.Kind == "namespaces":
		return told{text: "Its namespace does not exist."}
	case answer.Reason == metav1.StatusReasonNotFound:
		return told{text: "It is not there."}
	case answer.Reason == metav1.StatusReasonInvalid:
		out := told{immutable: slices.ContainsFunc(cannotChange, func(words string) bool { return strings.Contains(text, words) })}
		if out.text = "The API server refuses it"; out.immutable {
			out.text = "It cannot be changed in place"
		}
		out.text += places(answer.Details, func(metav1.StatusCause) bool { return true }) + "."
		return out
	case answer.Reason == metav1.StatusReasonConflict && managerName.MatchString(text):
		return conflict(answer.Details, managerName.FindStringSubmatch(text)[1])
	case answer.Reason == metav1.StatusReasonConflict:
		return told{text: "It changed at the same time."}
	case answer.Reason == metav1.StatusReasonAlreadyExists:
		return told{text: "It exists already."}
	case answer.Code >= 500:
		return told{text: "The API server failed.", away: true, untried: true}
	}
	return told{text: "The API server refuses it."}
}

// conflict answers who manages the fields that a server-side apply would change. Fields of Helm itself come from a
// client that patched the object: Helm takes them over before it applies, which a dry run only pretends to do.
func conflict(details *metav1.StatusDetails, manager string) told {
	others := func(c metav1.StatusCause) bool {
		named := managerName.FindStringSubmatch(c.Message)
		return c.Type == metav1.CauseTypeFieldManagerConflict && (named == nil || named[1] != kube.ManagedFieldsManager)
	}
	if manager == kube.ManagedFieldsManager {
		if details != nil {
			if i := slices.IndexFunc(details.Causes, others); i >= 0 {
				manager = "another client"
				if named := managerName.FindStringSubmatch(details.Causes[i].Message); named != nil {
					manager = named[1]
				}
			}
		}
		if manager == kube.ManagedFieldsManager {
			return told{text: "Helm takes over its own fields first, which a dry run cannot show.", untried: true, own: true}
		}
	}
	return told{text: manager + " manages what would change" + places(details, others) + ".", holder: manager}
}

// said is an error whose text is safe to print. Helm writes some errors to the log of the process.
type said struct {
	text  string
	cause error
}

func (s said) Error() string { return s.text }
func (s said) Unwrap() error { return s.cause }

func safely(err error, what string) error {
	if err == nil {
		return nil
	}
	return said{explain(err, what).text, err}
}

// unreached says that an error comes from the way to the cluster, and not from what was asked.
func unreached(err error) bool {
	var network net.Error
	var request *url.Error
	return errors.As(err, &network) || errors.As(err, &request) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

// places names the fields that a refusal is about, when their names may be told.
func places(details *metav1.StatusDetails, about func(metav1.StatusCause) bool) string {
	if details == nil {
		return ""
	}
	var names []string
	for _, cause := range details.Causes {
		name := strings.TrimPrefix(cause.Field, ".")
		plain := strings.NewReplacer("[", ".", "]", "").Replace(name)
		if about(cause) && name != "" && len(name) <= 120 && manifests.Tellable(plain) && !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return ""
	}
	return ": " + list(names)
}

const maxNamed = 4

// list names the first few of many.
func list(names []string) string {
	if len(names) > maxNamed {
		return strings.Join(names[:maxNamed], ", ") + " and " + count(len(names)-maxNamed, "other")
	}
	if len(names) < 2 {
		return strings.Join(names, "")
	}
	return strings.Join(names[:len(names)-1], ", ") + " and " + names[len(names)-1]
}

// because is one sentence of a cause and of what it did.
func because(cause told, what string) string {
	return strings.TrimSuffix(cause.text, ".") + ": " + what + "."
}

func lower(text string) string { return strings.ToLower(text[:1]) + text[1:] }
