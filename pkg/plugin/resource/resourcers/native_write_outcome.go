package resourcers

import (
	"context"
	"errors"
	"net/http"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/rest"
)

// Before readiness and on the unary lane, the SDK carries uncertainty in the
// error status rather than an EventUnknown frame.
type unknownNativeWriteError struct{ error }

func (e unknownNativeWriteError) Unwrap() error            { return e.error }
func (unknownNativeWriteError) ActionOutcomeUnknown() bool { return true }

func unknownNativeWriteOutcome(cause error, message string) error {
	return unknownNativeWriteError{&resource.ResourceOperationError{
		Err: cause, Code: "PARTIAL_RESULT", Message: message,
	}}
}

// CutWriteError is the error of a plain write: one that was cut after it may have been sent says that its outcome is not
// known.
func CutWriteError(err error) error {
	if tie.RequestCut(err) {
		return unknownNativeWriteOutcome(err, "The identity of this connection ended before the cluster answered. The cluster may have made the change.")
	}
	return err
}

func trackKubeWrite(ctx context.Context, client rest.Interface) (context.Context, *kubeauth.ResourceWriteAttempt) {
	if generated, ok := client.(*rest.RESTClient); ok && generated != nil {
		return kubeauth.TrackResourceWrite(ctx, generated.Client)
	}
	return ctx, nil
}

// classifyKubeWriteError distinguishes a proven rejection from lost outcome confidence.
func classifyKubeWriteError(attempt *kubeauth.ResourceWriteAttempt, err error, message string) error {
	if err == nil {
		return nil
	}
	if attempt.NotSent() {
		switch {
		case errors.Is(err, context.Canceled):
			return &resource.ResourceOperationError{Err: err, Code: "CANCELLED", Message: "The request was cancelled before reaching the cluster."}
		case errors.Is(err, context.DeadlineExceeded):
			return &resource.ResourceOperationError{Err: err, Code: "TIMEOUT", Message: "The request timed out before reaching the cluster."}
		default:
			return err
		}
	}
	if nativeWriteRejected(err) {
		return err
	}
	return unknownNativeWriteOutcome(err, message)
}

func nativeWriteRejected(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	// A client error rejects the mutation, except when the request timed out.
	code := status.Status().Code
	return code >= http.StatusBadRequest && code < http.StatusInternalServerError && code != http.StatusRequestTimeout
}
