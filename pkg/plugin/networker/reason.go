package networker

import (
	"errors"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

// endCodes are the ends of a forward as the host knows them.
var endCodes = map[forwardEnd]networker.ReasonCode{
	errWorkloadDeleted:  networker.ReasonTargetDeleted,
	errJobFinished:      networker.ReasonTargetFinished,
	errPortNotInService: networker.ReasonPortRemoved,
	errPortNotOnPod:     networker.ReasonPortRemoved,
	errNoPodForLong:     networker.ReasonTargetNotRunning,
	errLoginFailed:      networker.ReasonLoginFailed,
	errUnreachable:      networker.ReasonUnreachable,
}

// reasonOf is what a person reads of err. It is never the text of an answer or of a request.
func reasonOf(err error) networker.Reason {
	var end forwardEnd
	var gone *podGoneError
	switch {
	case errors.As(err, &end):
		return networker.Reason{Code: endCodes[end], Text: string(end)}
	case errors.As(err, &gone):
		code := networker.ReasonTargetDeleted
		if gone == errPodFinished {
			code = networker.ReasonTargetFinished
		}
		return networker.Reason{Code: code, Text: gone.why}
	case loginFailed(err):
		return reasonOf(errLoginFailed)
	case apierrors.IsForbidden(err) || strings.Contains(err.Error(), `cannot create resource "pods/portforward"`):
		// client-go hands on the text alone of a tunnel that was refused.
		return networker.Reason{Code: networker.ReasonAccessDenied, Text: "Not allowed"}
	default:
		return networker.Reason{Code: networker.ReasonTunnelLost, Text: "Tunnel lost"}
	}
}

// ended is err for the host, with its reason. raw is what it was before its text was taken out for the log.
func ended(err, raw error) error { return &networker.EndError{Reason: reasonOf(raw), Err: err} }
