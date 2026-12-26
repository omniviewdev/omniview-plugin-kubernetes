package helmreleases

import (
	"strconv"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
)

const liveAction = "helm.release.compare-live"

// compareLive describes the comparison of a stored revision with what is live. It asks for dry runs, which is why it is
// asked by a person each time and never follows anything.
func compareLive() sdkaction.Descriptor {
	never := false
	return sdkaction.Descriptor{
		ID: liveAction, Group: "inspection", Order: 170, Label: "Compare with live", Description: "Say where the cluster is not as a stored revision states it, and who changed it. Nothing is changed, and values that can be secret are hidden.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 60,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"revision": {Type: sdkaction.SchemaInteger, Description: "The stored revision.", Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number(strconv.Itoa(1 << 31))},
				"storage":  {Type: sdkaction.SchemaString, Description: "The store that holds the release.", Enum: []string{"secret", "configmap"}},
			},
			Required:             []string{"revision"},
			AdditionalProperties: &never,
		}.Ptr(),
	}
}
