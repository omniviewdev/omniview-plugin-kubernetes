// Package writeoutcome says whether a write that ended in an error may have been made.
//
// A host tells a person that nothing changed where an error is the cluster's refusal, so only the cluster's own answer that
// it did not make the write leaves an error unmarked. A mark that is forgotten costs a person a false "nothing changed".
// It is under manifests so that the Helm module, which imports nothing else of the plugin, says it the same way.
package writeoutcome

import (
	"errors"
	"net/http"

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

// Refused reports whether err holds the cluster's own answer that it did not make the write: a client error, other than a
// request that timed out, which it may have served.
func Refused(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	code := status.Status().Code
	return code >= http.StatusBadRequest && code < http.StatusInternalServerError && code != http.StatusRequestTimeout
}

// Mark is the error that a write ended with, as err words it: it is marked as of an unknown outcome unless raw, what the
// client answered the write with, is the cluster's refusal.
func Mark(raw, err error) error {
	if err == nil || Refused(raw) {
		return err
	}
	return Unknown(err)
}
