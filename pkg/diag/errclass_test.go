package diag

import (
	"context"
	"errors"
	"fmt"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/errclass"
	"github.com/stretchr/testify/assert"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

func status(reason metav1.StatusReason, code int32) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{Reason: reason, Code: code}}
}

func TestClassifyErrorOutcomes(t *testing.T) {
	for name, tc := range map[string]struct {
		err            error
		outcome, class string
		reason         string
		validation     bool
	}{
		"nil":                    {nil, "success", "", "", false},
		"canceled":               {context.Canceled, "canceled", "canceled", "", false},
		"wrapped canceled":       {fmt.Errorf("x: %w", context.Canceled), "canceled", "canceled", "", false},
		"deadline":               {context.DeadlineExceeded, "timeout", "deadline_exceeded", "", false},
		"wrapped deadline":       {fmt.Errorf("x: %w", context.DeadlineExceeded), "timeout", "deadline_exceeded", "", false},
		"sdk TIMEOUT":            {resource.NewError("TIMEOUT", "slow"), "timeout", "deadline_exceeded", "", false},
		"validation":             {errors.New("bad"), "failure", "validation", "", true},
		"deadline in validation": {context.DeadlineExceeded, "timeout", "deadline_exceeded", "", true},
		"not found":              {apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "p"), "failure", "kubernetes", "NotFound", false},
		"forbidden":              {status(metav1.StatusReasonForbidden, 403), "failure", "kubernetes", "Forbidden", false},
		"unknown reason":         {status("Weird", 418), "failure", "kubernetes", "Other", false},
		"other":                  {errors.New("boom"), "failure", "other", "", false},
	} {
		t.Run(name, func(t *testing.T) {
			got := ClassifyError(tc.err, tc.validation)
			assert.Equal(t, tc.outcome, got.Outcome)
			assert.Equal(t, tc.class, got.Class)
			assert.Equal(t, tc.reason, got.Reason)
		})
	}
}

func TestMetricOutcomeKeepsTimeout(t *testing.T) {
	assert.Equal(t, "timeout", metricOutcome("timeout"))
	assert.Equal(t, "other", metricOutcome("bogus"))
}

// The init in errclass.go registers the StatusReason table, so the SDK's
// Classify understands Kubernetes API errors that no SDK error code covers.
func TestSDKClassifyUsesRegisteredStatusReasons(t *testing.T) {
	for reason, want := range map[metav1.StatusReason]string{
		metav1.StatusReasonUnauthorized:       errclass.TypeUnauthorized,
		metav1.StatusReasonForbidden:          errclass.TypeForbidden,
		metav1.StatusReasonNotFound:           errclass.TypeNotFound,
		metav1.StatusReasonGone:               errclass.TypeNotFound,
		metav1.StatusReasonAlreadyExists:      errclass.TypeConflict,
		metav1.StatusReasonConflict:           errclass.TypeConflict,
		metav1.StatusReasonInvalid:            errclass.TypeInvalid,
		metav1.StatusReasonBadRequest:         errclass.TypeInvalid,
		metav1.StatusReasonExpired:            errclass.TypeInvalid,
		metav1.StatusReasonTooManyRequests:    errclass.TypeUnavailable,
		metav1.StatusReasonServiceUnavailable: errclass.TypeUnavailable,
		metav1.StatusReasonTimeout:            errclass.TypeTimeout,
		metav1.StatusReasonServerTimeout:      errclass.TypeTimeout,
		metav1.StatusReasonInternalError:      errclass.TypeInternal,
		"Weird":                               errclass.TypeUnknown,
	} {
		t.Run(string(reason), func(t *testing.T) {
			got := errclass.Classify(fmt.Errorf("list: %w", status(reason, 500)))
			assert.Equal(t, want, got.ErrorType)
		})
	}
	// A server-side timeout is a timeout outcome, not a plain error.
	assert.Equal(t, errclass.OutcomeTimeout, errclass.Classify(status(metav1.StatusReasonTimeout, 504)).Outcome)
	// Context errors still win over the mapper, and non-API errors stay unknown.
	assert.Equal(t, errclass.OutcomeCanceled, errclass.Classify(context.Canceled).Outcome)
	assert.Equal(t, errclass.TypeUnknown, errclass.Classify(errors.New("x")).ErrorType)
}
