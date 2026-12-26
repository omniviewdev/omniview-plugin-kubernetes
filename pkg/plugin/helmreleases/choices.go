package helmreleases

import (
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
)

const choicesAction = "helm.release.choices"

// choicesOf describes the question for the names that the values of a chart can name. It is about one namespace, whether
// or not there is a release in it.
func choicesOf() sdkaction.Descriptor {
	never := false
	return sdkaction.Descriptor{
		ID: choicesAction, Group: "inspection", Order: 160, Label: "Names for values", Description: "List the storage classes, the ingress classes, and the names of the Secrets of a namespace. Nothing of a Secret but its name is read.",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead, DeadlineSeconds: 30, Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{Properties: map[string]sdkaction.SchemaProperty{}, AdditionalProperties: &never}.Ptr(),
	}
}
