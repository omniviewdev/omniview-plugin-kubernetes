package networker

import (
	"errors"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/tools/portforward"

	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

// endCodes are the ends of a forward as the host knows them.
var endCodes = map[forwardEnd]networker.Reason{
	errWorkloadDeleted:  networker.ReasonTargetDeleted,
	errJobFinished:      networker.ReasonTargetFinished,
	errPortNotInService: networker.ReasonPortRemoved,
	errPortNotOnPod:     networker.ReasonPortRemoved,
	errNoPodForLong:     networker.ReasonTargetNotRunning,
	errScaledToZero:     networker.ReasonTargetScaledToZero,
	errLoginFailed:      networker.ReasonLoginFailed,
	errUnreachable:      networker.ReasonUnreachable,
}

// reasonOf is the code of err for the host, and none where the forward does not know what happened. It is never a text:
// what an answer, a request or the program of a login said stays in the log of the plugin, through its redaction.
func reasonOf(err error) networker.Reason {
	var end forwardEnd
	var gone *podGoneError
	switch {
	case errors.As(err, &end):
		return endCodes[end]
	case errors.As(err, &gone):
		if gone == errPodFinished {
			return networker.ReasonTargetFinished
		}
		return networker.ReasonTargetDeleted
	case loginFailed(err):
		return networker.ReasonLoginFailed
	case apierrors.IsForbidden(err) || pathRefused(err) || strings.Contains(err.Error(), `cannot create resource "pods/portforward"`):
		// client-go hands on the text alone of a tunnel that was refused.
		return networker.ReasonAccessDenied
	case errors.Is(err, portforward.ErrLostConnectionToPod):
		return networker.ReasonTunnelLost
	default:
		return networker.ReasonUnspecified
	}
}

// ended is err for the host, with its reason. raw is what it was before its text was taken out for the log.
func ended(err, raw error) error { return &networker.EndError{Reason: reasonOf(raw), Err: err} }
