package diag

import (
	"errors"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/errclass"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The SDK's errclass.Classify reads this mapper, so every span the SDK helpers
// end (telemetry.End, telemetry.RecordError) gets a bounded error.type for a
// Kubernetes API error.
func init() { errclass.Register(classifyAPIStatus) }

func classifyAPIStatus(err error) (errclass.Class, bool) {
	var apiStatus apierrors.APIStatus
	if !errors.As(err, &apiStatus) {
		return errclass.Class{}, false
	}
	switch apiStatus.Status().Reason {
	case metav1.StatusReasonUnauthorized:
		return errclass.OfType(errclass.TypeUnauthorized), true
	case metav1.StatusReasonForbidden:
		return errclass.OfType(errclass.TypeForbidden), true
	case metav1.StatusReasonNotFound, metav1.StatusReasonGone:
		return errclass.OfType(errclass.TypeNotFound), true
	case metav1.StatusReasonAlreadyExists, metav1.StatusReasonConflict:
		return errclass.OfType(errclass.TypeConflict), true
	case metav1.StatusReasonInvalid, metav1.StatusReasonBadRequest,
		metav1.StatusReasonMethodNotAllowed, metav1.StatusReasonExpired:
		return errclass.OfType(errclass.TypeInvalid), true
	case metav1.StatusReasonTooManyRequests, metav1.StatusReasonServiceUnavailable:
		return errclass.OfType(errclass.TypeUnavailable), true
	case metav1.StatusReasonTimeout, metav1.StatusReasonServerTimeout:
		return errclass.OfType(errclass.TypeTimeout), true
	case metav1.StatusReasonInternalError:
		return errclass.OfType(errclass.TypeInternal), true
	default:
		return errclass.OfType(errclass.TypeUnknown), true
	}
}
