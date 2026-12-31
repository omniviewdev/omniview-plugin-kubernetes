// Package writeoutcome says whether a write that ended in an error may have been made.
//
// A host tells a person that nothing changed where an error is the cluster's refusal, so only the cluster's own answer that
// it did not make the write proves it (plugin-sdk, WriteRefused), and all else that a write ends with is marked as of an
// unknown outcome. A mark that is forgotten costs a person a false "nothing changed".
// It is under manifests so that the Helm module, which imports nothing else of the plugin, says it the same way.
package writeoutcome

import (
	"errors"
	"net/http"
	"strings"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

type unknownError struct{ error }

func (e unknownError) Unwrap() error            { return e.error }
func (unknownError) ActionOutcomeUnknown() bool { return true }

// Unknown says of err that what it ended may have been done. The SDK carries the mark to the host.
func Unknown(err error) error {
	if err == nil {
		return nil
	}
	return unknownError{err}
}

type answeredError struct {
	error
	said string
}

func (e answeredError) Unwrap() error { return e.error }

// Answered marks the error that a request ends with after the server refused it, where the error says something else: the
// server's own sentence is said. The refusal is of this request alone, so the error carries no proof by itself: Mark gives it,
// where nothing was written before.
func Answered(err error, said string) error { return answeredError{err, said} }

// Said is the sentence of the refusal that err hides, if it hides one (Answered).
func Said(err error) (sentence string, hidden bool) {
	var answered answeredError
	hidden = errors.As(err, &answered)
	return answered.said, hidden
}

// Refused reports whether err holds proof that the write was not made: the cluster's own answer, a client error other than
// a request that timed out, which it may have served, also where another failure hides it (Answered); or the plugin's own
// refusal of a request that it never sent.
func Refused(err error) bool {
	// What tie.RefuseRequest marks: a cluster guard, a login that is not there.
	var unsent interface{ RequestRefused() bool }
	_, hidden := Said(err)
	if hidden || errors.As(err, &unsent) && unsent.RequestRefused() || TwoBudgets(err) {
		return true
	}
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	code := status.Status().Code
	return code >= http.StatusBadRequest && code < http.StatusInternalServerError && code != http.StatusRequestTimeout
}

// TwoBudgets reports whether err is the eviction's answer for a Pod with more than one disruption budget: a refusal that
// the API server words as a server error.
func TwoBudgets(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status) && status.Status().Code == http.StatusInternalServerError && strings.HasPrefix(status.Status().Message, "This pod has more than one PodDisruptionBudget")
}

// Mark is the error that a write ended with, as err words it, where the handler had written nothing before it: the refusal
// of a second write proves nothing of the first. Where raw, what the client answered the write with, is the cluster's
// refusal, the error carries the proof that nothing was written; else it is marked as of an unknown outcome.
func Mark(raw, err error) error {
	switch {
	case err == nil:
		return nil
	case Refused(raw):
		return sdk.WriteRefused(err)
	}
	return Unknown(err)
}
