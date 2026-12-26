package helmreleases

import sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"

const affectedAction = "helm.release.affected"

// affectedDescriptor asks what a plan touches beside the objects that it changes. The plan itself waits for nothing of it.
func affectedDescriptor() sdkaction.Descriptor {
	never := false
	return sdkaction.Descriptor{
		ID: affectedAction, Group: "inspection", Order: 160, Label: "Read what a plan affects", Description: "Say which other objects feel the change of a plan. Nothing is changed, and no value is told.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Idempotent: true, DeadlineSeconds: 30,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{
			Properties:           map[string]sdkaction.SchemaProperty{"plan": {Type: sdkaction.SchemaString, Description: "The plan of a rollback, an upgrade or an uninstall."}},
			Required:             []string{"plan"},
			AdditionalProperties: &never,
		}.Ptr(),
	}
}
