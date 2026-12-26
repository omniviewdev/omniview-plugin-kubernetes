package diag

import (
	"errors"
	"net"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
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

// LoginFailed says that a request failed for want of a login: none could be had, or the server refused what was offered in the handshake (a TLS alert). Such a
// request is often never sent, and reaches its caller like one that got no answer.
func LoginFailed(err error) bool {
	var alert *net.OpError
	return resource.ErrorCode(err) == "UNAUTHORIZED" || errors.As(err, &alert) && alert.Op == "remote error" ||
		strings.Contains(err.Error(), "getting credentials") || strings.Contains(err.Error(), "failed to generate EKS token")
}
