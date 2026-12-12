package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// Helper-declared unary actions have typed parameters for agent discovery.
// Raw Kubernetes editor DTOs are not part of this contract.
func TestUnaryActionsDeclareParamsSchema(t *testing.T) {
	logger := zap.NewNop().Sugar()
	helpers := map[string]any{
		helm.ReleaseType: helm.NewReleaseResourcer(logger),
		"helm:repos":     helm.NewRepoResourcerWithActions(logger),
		"helm:charts":    helm.NewChartResourcerWithActions(logger),
	}
	for token, helper := range nativeSpecializedHelpers(logger, nil) {
		helpers[token] = helper
	}
	checked := 0
	for token, helper := range helpers {
		actions, ok := helper.(interface {
			GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
		})
		if !ok {
			continue
		}
		descriptors, err := actions.GetActions(context.Background(), nil)
		require.NoError(t, err, token)
		for _, descriptor := range descriptors {
			if descriptor.Streaming {
				continue
			}
			checked++
			require.NotNilf(t, descriptor.ParamsSchema, "%s action %q has no ParamsSchema", token, descriptor.ID)
		}
	}
	require.NotZero(t, checked)
}
