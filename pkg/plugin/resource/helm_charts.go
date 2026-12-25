package resource

import (
	"context"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmcharts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

// chartCatalog puts the search in all sources and the contents of charts (pkg/plugin/helmcharts) before the charts of
// pkg/plugin/helm.
func (p *kubernetesProvider) chartCatalog(former resourcev2.Registration[clients.ClientSet]) resourcev2.Registration[clients.ClientSet] {
	out := helmcharts.Registration(former, helmcharts.Options[clients.ClientSet]{
		Registries: func() []helmcharts.Registry {
			known := helm.Registries()
			out := make([]helmcharts.Registry, len(known))
			for i, one := range known {
				out[i] = helmcharts.Registry(one)
			}
			return out
		},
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
