package credentials

import (
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/omniviewdev/plugin-sdk/pkg/credential/credentialtest"
	"github.com/omniviewdev/plugin-sdk/pkg/credential/protocol"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/pluginid"
)

// Mount runs the SDK's own validation of the declarations, presentation included, so a title or description that is over
// its limit or is not plain text fails the mount.
func TestTheSlotReachesAHostThatOffersPresentationWithItsWords(t *testing.T) {
	h := credentialtest.Mount(t, pluginid.ID, Options(true))

	slots := h.Declarations().Slots
	require.Len(t, slots, 1)
	assert.Equal(t, SlotAccess, slots[0].Name)
	assert.Equal(t, "Cluster access", slots[0].Title)
	assert.Equal(t, SlotAccessDescription, slots[0].Description)
}

func TestAHostThatPredatesPresentationStillLoadsAndBindsThePlugin(t *testing.T) {
	h := credentialtest.Mount(t, pluginid.ID, Options(true), credentialtest.WithoutFeatures(protocol.FeaturePresentation))

	slots := h.Declarations().Slots
	require.Len(t, slots, 1, "the host is told the slot as a plugin built before the feature declares it")
	assert.Equal(t, SlotAccess, slots[0].Name)
	assert.Equal(t, []string{credential.TypeBearer}, slots[0].Accepts)
	assert.Empty(t, slots[0].Title, "no presentation to a host that did not negotiate it")
	assert.Empty(t, slots[0].Description)
	bind(t, h, bearerLease("token-one"))
}
