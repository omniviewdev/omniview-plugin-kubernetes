package resource

import (
	"context"
	"errors"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

// The cluster's refusal of a write carries the proof that nothing was written, through the words the editor gives it: a host reads a rate limit without one as unknown.
func TestOnlyARefusalOfAnEditorWriteCarriesTheProof(t *testing.T) {
	for name, c := range map[string]struct {
		answer error
		proven bool
	}{
		"a rate limit":   {apierrors.NewTooManyRequests("slow down", 1), true},
		"a server error": {apierrors.NewInternalError(errors.New("etcd")), false},
		"a cut request":  {context.DeadlineExceeded, false},
		"a lost answer":  {errors.New("connection reset"), false},
	} {
		err := editorSafeError(writeoutcome.Mark(c.answer, c.answer))
		require.Equal(t, c.proven, resourcev2.IsWriteRefused(err), name)
		require.Equal(t, !c.proven, unknownOutcome(err), name)
	}
}

// What ends a delete before its request to delete was sent proves that nothing was written.
func TestAFailedReadBeforeADeleteCarriesTheProof(t *testing.T) {
	backend := boundaryClient(boundaryObject("native-name", "selected"))
	backend.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewTooManyRequests("slow down", 1)
	})
	remove := provenMutate(func(ctx context.Context, _ *clients.ClientSet, request resourcev2.MutationRequest) (resourcev2.Record, error) {
		return NativeMutate(ctx, nil, backend, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())
	})
	_, err := remove(t.Context(), nil, boundaryMutation(t, "delete"))
	require.Error(t, err)
	require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
}
