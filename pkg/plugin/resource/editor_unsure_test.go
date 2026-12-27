package resource

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// A write that was cancelled or timed out, and may have been made, says so like any other.
func TestAnUnknownEditorWriteSaysSoWhenItWasCutShort(t *testing.T) {
	for _, err := range []error{context.Canceled, context.DeadlineExceeded} {
		require.Contains(t, editorSafeError(writeoutcome.Unknown(err)).Error(), "It is not known whether this was done.", "%v", err)
		require.Equal(t, err, editorSafeError(err), "a read that was cut short stays what it was")
	}
}
