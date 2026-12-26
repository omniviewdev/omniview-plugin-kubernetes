package resource

import (
	"context"
	"slices"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
)

// kustomizeFolders are the folders that the person added in the settings.
func kustomizeFolders(ctx context.Context) []string {
	session, ok := resourcev2.SessionFromContext(ctx)
	if !ok || session.PluginConfig == nil {
		return nil
	}
	folders, _ := session.PluginConfig.GetStringSlice(kustomize.FoldersSetting)
	return folders
}

// pluginActions are what a person does with no connection: with charts and their sources, and with folders of Kustomize.
func (p *kubernetesProvider) pluginActions() *resourcev2.PluginActionRegistration {
	ofHelm, ofKustomize := p.helmPluginActions(), kustomize.PluginActions(kustomizeFolders)
	return provenPluginActions(&resourcev2.PluginActionRegistration{
		Actions: slices.Concat(ofHelm.Actions, ofKustomize.Actions),
		Action: func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
			if !kustomize.IsAction(request.Action) {
				return ofHelm.Action(ctx, request)
			}
			// The span has the name of the action, and nothing of its input.
			ctx, span := diag.Tracer().Start(ctx, "kubernetes.kustomize.action")
			span.SetAttributes(attribute.String("action", request.Action), attribute.String("plugin", "kubernetes"))
			value, err := ofKustomize.Action(ctx, request)
			diag.EndSpan(span, err, false)
			return value, err
		},
	})
}
