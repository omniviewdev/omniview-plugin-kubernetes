package kubeauth

import (
	"context"
	"fmt"
	"net/http"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// errInsecureCluster is what the build of a bound connection to a cluster whose certificate the kubeconfig does not verify fails
// with: the credential that the host leases is not sent to a server that cannot be told from any other.
var errInsecureCluster = resourcev2.NewError("UNSUPPORTED", "This connection skips TLS verification, so it cannot sign in with a stored credential.")

type boundAuthKey struct{}

// WithBoundAuth marks ctx so that the resource clients built under it (LoadResourceKubeClients)
// authenticate through wrap and through nothing of the kubeconfig's user. The endpoint of the
// connection (server, certificate authority, server name, proxy) still comes from the kubeconfig; a cluster whose certificate the
// kubeconfig does not verify is refused (errInsecureCluster).
//
// It is how a connection whose credential is leased from the host is built: wrap is the
// rest.Config.Wrap function that sends the leased credential with every request. Without the
// mark, a build detects the strategy of the kubeconfig's user, as it always did.
func WithBoundAuth(ctx context.Context, wrap func(http.RoundTripper) http.RoundTripper) context.Context {
	return context.WithValue(ctx, boundAuthKey{}, wrap)
}

// boundAuth returns the wrapper that WithBoundAuth put in ctx, and nil when there is none.
func boundAuth(ctx context.Context) func(http.RoundTripper) http.RoundTripper {
	wrap, _ := ctx.Value(boundAuthKey{}).(func(http.RoundTripper) http.RoundTripper)
	return wrap
}

// detectStrategy is DetectAuthStrategy, except for a build that WithBoundAuth marked: that one
// never looks at the user of the kubeconfig, whatever it is (an exec plugin, EKS, a certificate).
func detectStrategy(ctx context.Context, kubeconfigPath, kubeContext string) (AuthStrategy, error) {
	if wrap := boundAuth(ctx); wrap != nil {
		return &boundAuthStrategy{wrap: wrap}, nil
	}
	return DetectAuthStrategy(kubeconfigPath, kubeContext)
}

// boundAuthStrategy builds the configuration of a connection whose authentication is leased.
type boundAuthStrategy struct {
	DefaultAuthStrategy
	wrap func(http.RoundTripper) http.RoundTripper
}

// BuildRestConfig reads the context of the kubeconfig with its cluster and nothing of its user:
// the user is not parsed, its token file, certificates and exec plugin are not read or run, and
// its impersonation is not applied. What is left is the endpoint, and the only authentication the
// clients have is wrap's.
func (s *boundAuthStrategy) BuildRestConfig(_ context.Context, kubeconfigPath, kubeContext string) (*rest.Config, error) {
	raw, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		&clientcmd.ClientConfigLoadingRules{ExplicitPath: kubeconfigPath},
		&clientcmd.ConfigOverrides{CurrentContext: kubeContext},
	).RawConfig()
	if err != nil {
		return nil, fmt.Errorf("error loading raw config: %w", err)
	}
	selected := raw.Contexts[kubeContext]
	if selected == nil {
		return nil, fmt.Errorf("context %q not found", kubeContext)
	}
	endpoint := clientcmdapi.NewConfig()
	if cluster := raw.Clusters[selected.Cluster]; cluster != nil {
		endpoint.Clusters[selected.Cluster] = cluster
	}
	endpoint.Contexts[kubeContext] = &clientcmdapi.Context{Cluster: selected.Cluster, Namespace: selected.Namespace}
	config, err := clientcmd.NewNonInteractiveClientConfig(*endpoint, kubeContext, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return nil, err
	}
	if config.Insecure {
		return nil, errInsecureCluster
	}
	config.Wrap(s.wrap)
	return config, nil
}
