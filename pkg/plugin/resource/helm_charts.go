package resource

import (
	"context"
	"slices"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmcharts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

func chartRegistries() ([]helmcharts.Registry, bool) {
	known, whole := helm.Registries()
	out := make([]helmcharts.Registry, len(known))
	for i, one := range known {
		out[i] = helmcharts.Registry(one)
	}
	return out, whole
}

// helmPluginActions are what a person does with charts and their sources with no connection. Both belong to this machine.
func (p *kubernetesProvider) helmPluginActions() *resourcev2.PluginActionRegistration {
	charts, sources := p.helmCharts.PluginActions(), helm.SourceActions()
	ofCharts := observedHelmAction(helm.ChartType, helmcharts.IsAction, func(ctx context.Context, _ *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		return charts.Action(ctx, request)
	})
	return &resourcev2.PluginActionRegistration{
		Actions: slices.Concat(charts.Actions, sources.Actions),
		Action: func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
			if helmcharts.IsAction(request.Action) {
				return ofCharts(ctx, nil, request)
			}
			return sources.Action(ctx, request)
		},
	}
}

// chartCatalog puts the search in all sources and the contents of charts (pkg/plugin/helmcharts) before the charts of
// pkg/plugin/helm.
func (p *kubernetesProvider) chartCatalog(former resourcev2.Registration[clients.ClientSet]) resourcev2.Registration[clients.ClientSet] {
	out := helmcharts.Registration(former, p.helmCharts, helmcharts.Options[clients.ClientSet]{
		Installs: func(ctx context.Context, client *clients.ClientSet, route resourcev2.AccessRoute) helmcharts.Installs {
			releases, err := p.helmClient(ctx, client, route)
			if err != nil {
				return helmcharts.Installs{}
			}
			var held helmcharts.Installs
			held.Releases, held.All, held.Known = releases.Installed()
			return held
		},
		Cluster: func(ctx context.Context, client *clients.ClientSet) string {
			return readServerVersion(ctx, client).value.GitVersion
		},
	})
	out.Action = observedHelmAction(helm.ChartType, helmcharts.IsAction, out.Action)
	return out
}
