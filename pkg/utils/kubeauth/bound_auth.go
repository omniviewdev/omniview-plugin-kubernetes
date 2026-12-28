package kubeauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"golang.org/x/net/http/httpproxy"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

var (
	// errInsecureCluster is what the build of a bound connection to a cluster whose certificate the kubeconfig does not verify fails
	// with: the credential that the host leases is not sent to a server that cannot be told from any other.
	errInsecureCluster = resourcev2.NewError("UNSUPPORTED", "This connection skips TLS verification, so it cannot sign in with a stored credential.")
	// errProxiedCluster is what the build of a bound connection to a cluster that its clients reach through a proxy fails with, whether
	// the kubeconfig names the proxy (proxy-url) or the environment does (HTTPS_PROXY, HTTP_PROXY, NO_PROXY): the credential that the
	// host leases goes to the server that it was approved for, and a proxy that the kubeconfig names can terminate the connection to
	// that server with a certificate authority of its own. The sentence is fixed and names neither the proxy nor the cluster.
	errProxiedCluster = resourcev2.NewError("UNSUPPORTED", "This connection reaches its cluster through a proxy (the proxy-url of its kubeconfig, or a proxy that the environment names), so it cannot sign in with a stored credential.")
	// errEndpointOfAnother is what a build of a bound connection fails with when it is handed the endpoint that was read for another
	// connection, which cannot happen to a build that the provider makes.
	errEndpointOfAnother = errors.New("the endpoint of a bound build was read for another connection")
)

type boundAuthKey struct{}

// boundAuthValue is what WithBoundAuth puts in a context.
type boundAuthValue struct {
	endpoint *BoundEndpoint
	wrap     func(http.RoundTripper) http.RoundTripper
}

// BoundEndpoint is the endpoint of the cluster of a bound connection, as the kubeconfig had it when it was read, which it is once: the
// first time that anything asks for it, and never again. The server that the host is told the leased credential goes to (Server) and the
// configuration that the clients of the connection are built from (WithBoundAuth) are both this one reading, so a kubeconfig that is
// rewritten between the two cannot send the credential anywhere else than the host was told.
//
// It holds the cluster of the context and nothing of its user, and it is refused when the cluster is one that a credential must not be
// sent to whatever the credential is: one that skips the verification of its certificate, and one that is reached through a proxy, which
// the kubeconfig (proxy-url) or the environment (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) names. What stays with the kubeconfig is the address of
// the cluster, its certificate authority and its server name. They change who is trusted to be the server, not where the clients dial,
// and a client that dials the address that the host was told sends nothing to a server that does not present a certificate that the
// authority vouches for.
type BoundEndpoint struct {
	path        string
	kubeContext string

	once   sync.Once
	config *rest.Config
	err    error
}

// NewBoundEndpoint is the endpoint of the context of the kubeconfig at path. It reads nothing until something asks for it.
func NewBoundEndpoint(kubeconfigPath, kubeContext string) *BoundEndpoint {
	return &BoundEndpoint{path: kubeconfigPath, kubeContext: kubeContext}
}

// Server is the server that the clients of a connection built under WithBoundAuth send their requests to: the address of the
// context's cluster, as client-go takes it from the configuration that they are built from (an address with no scheme has the one that
// the cluster's trust makes of it, and a trailing slash is no path). It is what the host is told the leased credential goes to. It
// fails with a fixed sentence for a cluster that a credential must not be sent to (errInsecureCluster, errProxiedCluster), and with the
// error of the reading for a kubeconfig that cannot be read.
func (e *BoundEndpoint) Server() (string, error) {
	config, err := e.read()
	if err != nil {
		return "", err
	}
	server, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return "", err
	}
	if server.Path == "/" {
		server.Path = ""
	}
	return server.String(), nil
}

// read reads the kubeconfig the first time and answers the same configuration, or the same error, ever after. The configuration is the
// endpoint's own: whoever builds from it copies it.
func (e *BoundEndpoint) read() (*rest.Config, error) {
	e.once.Do(func() { e.config, e.err = readBoundEndpoint(e.path, e.kubeContext) })
	return e.config, e.err
}

// readBoundEndpoint reads the endpoint of the context and refuses a cluster that a credential must not be sent to.
func readBoundEndpoint(kubeconfigPath, kubeContext string) (*rest.Config, error) {
	config, err := boundEndpoint(kubeconfigPath, kubeContext)
	if err != nil {
		return nil, err
	}
	if config.Insecure {
		return nil, errInsecureCluster
	}
	if config.Proxy != nil {
		return nil, errProxiedCluster
	}
	server, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return nil, err
	}
	if proxiedByTheEnvironment(server) {
		return nil, errProxiedCluster
	}
	return config, nil
}

// proxiedByTheEnvironment says whether the environment sends the requests to the server through a proxy, as the default transport of
// client-go would (it asks the same function, which reads HTTPS_PROXY, HTTP_PROXY and NO_PROXY in either case, and sends no request to
// localhost or to a loopback address through a proxy). An environment that cannot be read is a proxy.
func proxiedByTheEnvironment(server *url.URL) bool {
	proxy, err := httpproxy.FromEnvironment().ProxyFunc()(server)
	return err != nil || proxy != nil
}

// noProxy is the proxy of the clients of a bound connection: none. Without it, a transport that is given no proxy asks the environment.
func noProxy(*http.Request) (*url.URL, error) { return nil, nil }

// WithBoundAuth marks ctx so that the resource clients built under it (LoadResourceKubeClients)
// authenticate through wrap and through nothing of the kubeconfig's user, and are built from the endpoint, which was read once. The
// endpoint of the connection comes from the kubeconfig (server, certificate authority, server name), and a cluster that a credential must
// not be sent to is refused (BoundEndpoint); the clients use no proxy.
//
// It is how a connection whose credential is leased from the host is built: wrap is the
// rest.Config.Wrap function that sends the leased credential with every request. Without the
// mark, a build detects the strategy of the kubeconfig's user, as it always did.
func WithBoundAuth(ctx context.Context, endpoint *BoundEndpoint, wrap func(http.RoundTripper) http.RoundTripper) context.Context {
	return context.WithValue(ctx, boundAuthKey{}, boundAuthValue{endpoint: endpoint, wrap: wrap})
}

// boundAuth returns what WithBoundAuth put in ctx, and false when there is nothing.
func boundAuth(ctx context.Context) (boundAuthValue, bool) {
	value, ok := ctx.Value(boundAuthKey{}).(boundAuthValue)
	return value, ok && value.endpoint != nil && value.wrap != nil
}

// detectStrategy is DetectAuthStrategy, except for a build that WithBoundAuth marked: that one
// never looks at the user of the kubeconfig, whatever it is (an exec plugin, EKS, a certificate).
func detectStrategy(ctx context.Context, kubeconfigPath, kubeContext string) (AuthStrategy, error) {
	if bound, ok := boundAuth(ctx); ok {
		return &boundAuthStrategy{endpoint: bound.endpoint, wrap: bound.wrap}, nil
	}
	return DetectAuthStrategy(kubeconfigPath, kubeContext)
}

// boundAuthStrategy builds the configuration of a connection whose authentication is leased.
type boundAuthStrategy struct {
	DefaultAuthStrategy
	endpoint *BoundEndpoint
	wrap     func(http.RoundTripper) http.RoundTripper
}

// BuildRestConfig is a copy of the endpoint with the leased authentication and no proxy: the user of the kubeconfig is not parsed, its
// token file, certificates and exec plugin are not read or run, and its impersonation is not applied, so the only authentication the
// clients have is wrap's. It does not read the kubeconfig: the endpoint did, once.
func (s *boundAuthStrategy) BuildRestConfig(_ context.Context, kubeconfigPath, kubeContext string) (*rest.Config, error) {
	if kubeconfigPath != s.endpoint.path || kubeContext != s.endpoint.kubeContext {
		return nil, errEndpointOfAnother
	}
	endpoint, err := s.endpoint.read()
	if err != nil {
		return nil, err
	}
	config := rest.CopyConfig(endpoint)
	config.Proxy = noProxy
	config.Wrap(s.wrap)
	return config, nil
}

// boundEndpoint is the endpoint of the context of the kubeconfig: its cluster, and the namespace of the context, and nothing of its user.
func boundEndpoint(kubeconfigPath, kubeContext string) (*rest.Config, error) {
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
	return clientcmd.NewNonInteractiveClientConfig(*endpoint, kubeContext, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
}
