package resource

import (
	"context"
	"crypto/x509"
	"errors"
	"net/http"
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
)

// This file holds the one request of the cluster environment that is sent by hand.
// Everything else the environment reads goes through the typed clients of the
// connection's generation (client.KubeClient, client.DynamicClient). The chain that
// the API server presented is not reachable through them: only the http.Response of
// a request carries it. So the request is sent with the HTTP client of the same
// generation, which the catalog start and refresh are handed, and never with a client
// that is built here from the kubeconfig: the connection provider builds that one
// with the credential the host leases to the generation (or as the kubeconfig's
// identity when none is bound), and the generation's lifetime and credential tie it.
//
// side_path_guard_test.go lists this file for that reason and for nothing else. The
// guard decides by file, so keep here only what needs the generation's HTTP client.

// nativeAPIServerServiceName is in the serving certificate of every
// kube-apiserver for in-cluster clients; a TLS-inspecting proxy or a public CA
// does not issue it.
const nativeAPIServerServiceName = "kubernetes.default.svc"

// nativeServerTLSRoot fingerprints the root of the TLS chain that the API server
// presents to the connection's generation. client is the generation's ClientSet, and
// the request is sent with its HTTP client; a generation that has none reads nothing.
func nativeServerTLSRoot(ctx context.Context, client *clients.ClientSet) (*resourcev2.EnvironmentIdentity, error) {
	return nativeTLSRootFingerprint(ctx, client.HTTPClient, client.RESTConfig, nativeTrustedBySystem)
}

// nativeTLSRootFingerprint fingerprints the root of the TLS chain the API server
// presents, for a caller that can read no ConfigMap. The chain is verified
// against the client's own configured CA, so the root is only as trustworthy as
// that configuration, and a public CA, a corporate CA or a TLS-inspecting proxy
// would produce the same kind of chain. The root identifies the cluster, strongly,
// only when both hold: the serving certificate carries the in-cluster service name
// kubernetes.default.svc, which no public CA issues and no access proxy mints, and
// the root is not trusted by the operating system. Otherwise it is a weak hint.
// With verification disabled there is no verified chain and no fingerprint.
//
// The request is repeated, as the other reads of the start are (retryNativeRequest),
// while it fails with a transient error, and one that stays transient (a closed or
// reset connection, a timeout) is UNAVAILABLE, never a missing fingerprint: these
// facts are read once, when the connection starts, and a connection that lost its
// root here would not read it again. What repeating cannot cure has no TLS state to
// read: a request that cannot be sent, or an answer whose chain does not verify. A
// response carries the chain whatever its status. A canceled ctx is its own error.
func nativeTLSRootFingerprint(ctx context.Context, httpClient *http.Client, config *rest.Config, trustedBySystem func([]*x509.Certificate) bool) (*resourcev2.EnvironmentIdentity, error) {
	if httpClient == nil || config == nil || config.Host == "" || config.Insecure {
		return nil, nil
	}
	endpoint, _, err := rest.DefaultServerURL(config.Host, "", schema.GroupVersion{}, true)
	if err != nil {
		return nil, nil //nolint:nilerr // An unusable host has no TLS state to read.
	}
	address := endpoint.JoinPath("version").String()
	var response *http.Response
	err = retryNativeRequest(ctx, func() error {
		request, requestErr := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if requestErr != nil {
			return requestErr
		}
		var sendErr error
		response, sendErr = httpClient.Do(request)
		return sendErr
	})
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		if nativeTransientReason(err) != "" {
			return nil, nativeUnavailableError("Native Kubernetes server certificate could not be read; try again", err)
		}
		return nil, nil //nolint:nilerr // A request that cannot be sent, or whose chain does not verify, has no TLS state to read.
	}
	defer func() { _ = response.Body.Close() }()
	if response.TLS == nil || len(response.TLS.VerifiedChains) == 0 {
		return nil, nil
	}
	chain := response.TLS.VerifiedChains[0]
	strength := resourcev2.EnvironmentWeak
	if slices.Contains(chain[0].DNSNames, nativeAPIServerServiceName) && !trustedBySystem(chain) {
		strength = resourcev2.EnvironmentStrong
	}
	fingerprint, ok := nativeRootCAFingerprint(chain[len(chain)-1], strength)
	if !ok {
		return nil, nil
	}
	return &fingerprint, nil
}

// nativeTrustedBySystem reports whether the operating system's trust store
// accepts the chain. Only a clear unknown authority proves the root is private;
// any other outcome counts as trusted, which is the conservative one.
func nativeTrustedBySystem(chain []*x509.Certificate) bool {
	intermediates := x509.NewCertPool()
	for _, certificate := range chain[1:] {
		intermediates.AddCert(certificate)
	}
	_, err := chain[0].Verify(x509.VerifyOptions{Intermediates: intermediates})
	var unknown x509.UnknownAuthorityError
	return !errors.As(err, &unknown)
}
