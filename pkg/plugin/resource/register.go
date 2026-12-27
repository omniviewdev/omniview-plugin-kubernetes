package resource

import (
	"context"
	"fmt"

	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"go.uber.org/zap"
	"k8s.io/client-go/kubernetes"
)

// Register installs the single resource v2 boundary. Unrelated plugin services
// retain their existing transport version and independent registrations. The
// connections are started with the credential broker when its registry is on.
// connected is told of every connection that starts, with its clients.
func Register(plugin *sdk.Plugin, retireMetrics func(string), broker *credentials.Registry, connected ConnectedHook) (func(context.Context, resourcev2.AccessRoute, func(context.Context, *kubernetes.Clientset) error) error, clients.Borrower, ServedGroups) {
	provider, err := newKubernetesProvider(zap.S(), retireMetrics, withCredentials(broker), withConnected(connected))
	if err != nil {
		panic(fmt.Sprintf("failed to build resource provider: %v", err))
	}
	sdk.RegisterResourcePlugin(plugin, provider)
	return provider.withStreamingClient, provider.WithClient, provider.servedGroups
}

// ServedGroups are the API groups that a connection's cluster was found to serve, those that do not answer among them, by the discovery that was already read
// of it; known is false where none was.
type ServedGroups func(connection string) (groups []string, known bool)

func (p *kubernetesProvider) servedGroups(connection string) ([]string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	snapshot := p.catalogs[connection]
	if snapshot == nil {
		return nil, false
	}
	return snapshot.installedGroups(), true
}

// withStreamingClient retains the sole SDK connection-generation lease until
// the streaming consumer closes. No second connection cache or client is created.
func (p *kubernetesProvider) withStreamingClient(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, *kubernetes.Clientset) error) error {
	return p.WithClient(ctx, route, func(nativeCtx context.Context, client *clients.ClientSet) error {
		if client.StreamingClientset == nil {
			return resourcev2.NewError("INTERNAL", "Native streaming client is not initialized")
		}
		return use(nativeCtx, client.StreamingClientset)
	})
}
