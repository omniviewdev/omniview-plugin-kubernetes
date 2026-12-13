package resourcers

import (
	"context"
	"slices"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func TestSchedulingToggleAvailability(t *testing.T) {
	logger := zap.NewNop().Sugar()
	for _, tc := range []struct {
		name, representation, flag, set, clear string

		getActions func(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
	}{
		{"node", "kubernetes.object.v1/v1", "unschedulable", "cordon", "uncordon", NewNodeResourcer(logger).GetActions},
		{"cronjob", "kubernetes.object.v1/batch/v1", "suspend", "suspend", "resume", NewCronJobResourcer(logger).GetActions},
		{"deployment", "kubernetes.object.v1/apps/v1", "paused", "pause", "resume", NewDeploymentResourcer(logger).GetActions},
	} {
		t.Run(tc.name, func(t *testing.T) {
			actions, err := tc.getActions(t.Context(), nil)
			require.NoError(t, err)
			for _, want := range []struct{ id, op string }{
				// The SDK's notEquals also matches an omitted flag, which means false in Kubernetes.
				{tc.set, sdkaction.ConditionNotEquals},
				{tc.clear, sdkaction.ConditionEquals},
			} {
				i := slices.IndexFunc(actions, func(a sdkaction.Descriptor) bool { return a.ID == want.id })
				require.NotEqual(t, -1, i, want.id)
				a := actions[i]
				assert.False(t, a.Hidden, want.id)
				require.NotNil(t, a.Availability, want.id)
				assert.Equal(t, tc.representation, a.Availability.Representation, want.id)
				assert.NotEmpty(t, a.Availability.Reason, want.id)
				assert.Equal(t, []sdkaction.Condition{{
					Field: []string{"spec", tc.flag},
					Op:    want.op,
					Value: &sdkaction.Scalar{Kind: "bool", Bool: true},
				}}, a.Availability.When, want.id)
			}
		})
	}
}
