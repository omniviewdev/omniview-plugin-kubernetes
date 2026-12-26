package kubeauth

import (
	"context"
	"fmt"
	"net/http"

	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

type EKSAuthStrategy struct {
	clusterName string
	roleArn     string
	profile     string
	region      string

	httpClient *http.Client
	// tokens signs what httpClient sends.
	tokens *eksAuthTransport
	// if we have an issue
	useDefault bool
}

func (e *EKSAuthStrategy) BuildRestConfig(
	ctx context.Context,
	kubeconfigPath, kubeContext string,
) (*rest.Config, error) {
	clientLoader := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		&clientcmd.ClientConfigLoadingRules{ExplicitPath: kubeconfigPath},
		&clientcmd.ConfigOverrides{
			CurrentContext: kubeContext,
		},
	)

	rawCfg, err := clientLoader.RawConfig()
	if err != nil {
		return nil, err
	}

	var authInfo *api.AuthInfo
	if current := rawCfg.Contexts[kubeContext]; current != nil {
		authInfo = rawCfg.AuthInfos[current.AuthInfo]
	}
	if !signsEKS(authInfo) {
		// the kubeconfig changed after this strategy was chosen: the context no longer has a block the plugin signs for.
		// use the default authenticator, which runs whatever it has.
		e.useDefault = true
		return clientLoader.ClientConfig()
	}
	exec := Classify(authInfo.Exec)
	e.clusterName, e.roleArn, e.profile, e.region = exec.ClusterName, exec.Role, exec.Profile, exec.Region

	baseConfig, err := clientLoader.ClientConfig()
	if err != nil {
		return nil, err
	}

	// clear out the exec provider so it's not used
	baseConfig.ExecProvider = nil

	tokens := &eksAuthTransport{
		ClusterName: e.clusterName,
		RoleARN:     e.roleArn,
		Profile:     e.profile,
		Region:      e.region,
		Connection:  connectionLabel(ctx, kubeContext),
	}
	if authInfo.Exec.Command == awsCliCommand {
		tokens.SessionName = awsCliSessionName
	}
	// publish the authentication with the config. client-go never runs the aws CLI for EKS, so
	// anything that builds its own transport from this config (exec and port-forward executors,
	// additional clients) would otherwise send unauthenticated requests. the http client below is
	// built from the same config, so it carries this one layer and shares its token cache.
	baseConfig.Wrap(tokens.wrapTransport)
	e.tokens = tokens

	configShallowCopy := *baseConfig

	if configShallowCopy.UserAgent == "" {
		configShallowCopy.UserAgent = rest.DefaultKubernetesUserAgent()
	}

	// we're purposely not overriding the transport option here, as if we do then we'll get errors regarding
	// not being able to use custom transports with cert data passed in (which is required for CA auth to the
	// control plane)

	transport, err := rest.TransportFor(&configShallowCopy)
	if err != nil {
		return nil, fmt.Errorf("failed to create full transport: %w", err)
	}

	e.httpClient = &http.Client{
		Transport: transport,
		Timeout:   configShallowCopy.Timeout,
	}

	return baseConfig, nil
}

func (e *EKSAuthStrategy) NewForConfig(config *rest.Config) (*kubernetes.Clientset, error) {
	if e.useDefault {
		return new(DefaultAuthStrategy).NewForConfig(config)
	}

	configShallowCopy := *config

	if configShallowCopy.UserAgent == "" {
		configShallowCopy.UserAgent = rest.DefaultKubernetesUserAgent()
	}

	return kubernetes.NewForConfigAndClient(&configShallowCopy, e.httpClient)
}

func (e *EKSAuthStrategy) NewDynamicForConfig(
	config *rest.Config,
) (*dynamic.DynamicClient, error) {
	if e.useDefault {
		return new(DefaultAuthStrategy).NewDynamicForConfig(config)
	}

	configShallowCopy := *config

	if configShallowCopy.UserAgent == "" {
		configShallowCopy.UserAgent = rest.DefaultKubernetesUserAgent()
	}

	return dynamic.NewForConfigAndClient(&configShallowCopy, e.httpClient)
}

func (e *EKSAuthStrategy) NewDiscoveryForConfig(
	config *rest.Config,
) (*discovery.DiscoveryClient, error) {
	if e.useDefault {
		return new(DefaultAuthStrategy).NewDiscoveryForConfig(config)
	}

	configShallowCopy := *config

	if configShallowCopy.UserAgent == "" {
		configShallowCopy.UserAgent = rest.DefaultKubernetesUserAgent()
	}

	return discovery.NewDiscoveryClientForConfigAndClient(&configShallowCopy, e.httpClient)
}
