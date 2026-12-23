package kubeauth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// selfSigned returns a certificate and its key as PEM.
func selfSigned(t *testing.T, name string) (certificate, key []byte) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, IsCA: true, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	require.NoError(t, err)
	encoded, err := x509.MarshalECPrivateKey(private)
	require.NoError(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: encoded})
}

// users are the kubeconfig users of every authentication a kubeconfig can state, except the ones that cannot be combined with
// each other. Each is an identity that the leased token must replace, not add to.
func users(t *testing.T) map[string]*clientcmdapi.AuthInfo {
	t.Helper()
	certificate, key := selfSigned(t, "file-user")
	directory := t.TempDir()
	return map[string]*clientcmdapi.AuthInfo{
		"client certificate and key data":  {ClientCertificateData: certificate, ClientKeyData: key},
		"client certificate and key files": {ClientCertificate: filepath.Join(directory, "missing-client.crt"), ClientKey: filepath.Join(directory, "missing-client.key")},
		"exec plugin": {Exec: &clientcmdapi.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1", Command: filepath.Join(directory, "missing-credential-plugin"),
			InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
		}},
		"EKS exec plugin": {Exec: &clientcmdapi.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1", Command: "aws", Args: []string{"eks", "get-token", "--cluster-name", "c"},
			InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
		}},
		"auth provider":      {AuthProvider: &clientcmdapi.AuthProviderConfig{Name: "oidc", Config: map[string]string{"idp-issuer-url": "https://issuer.invalid"}}},
		"token":              {Token: "file-token"},
		"token file":         {TokenFile: filepath.Join(directory, "missing-token")},
		"username, password": {Username: "file-user", Password: "file-password"},
		"impersonation": {Token: "file-token", Impersonate: "root", ImpersonateUID: "0", ImpersonateGroups: []string{"system:masters"},
			ImpersonateUserExtra: map[string][]string{"scopes": {"all"}}},
	}
}

// stage writes a kubeconfig with one context, whose cluster is cluster and whose user is user, and returns its path.
func stage(t *testing.T, cluster *clientcmdapi.Cluster, user *clientcmdapi.AuthInfo) string {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = cluster
	config.AuthInfos["user"] = user
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user", Namespace: "kube-system"}
	config.CurrentContext = "context"
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return path
}

// leased is the wrapper of a test: the authentication of a bound connection, which marks the requests it sends.
func leased(next http.RoundTripper) http.RoundTripper {
	return roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		req = req.Clone(req.Context())
		req.Header.Set("Authorization", "Bearer leased")
		return next.RoundTrip(req)
	})
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// boundBuild is the strategy of a bound build of the context of the kubeconfig at path: the endpoint is read for it, once.
func boundBuild(path string) *boundAuthStrategy {
	return &boundAuthStrategy{endpoint: NewBoundEndpoint(path, "context"), wrap: leased}
}

// noProxyEnvironment makes the environment of the test one that names no proxy, whatever the machine's is.
func noProxyEnvironment(t *testing.T) {
	t.Helper()
	for _, name := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(name, "")
	}
}

func TestABoundBuildKeepsTheEndpointOfTheKubeconfigAndNothingOfItsUser(t *testing.T) {
	noProxyEnvironment(t)
	ca, _ := selfSigned(t, "cluster-ca")
	cluster := &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", CertificateAuthorityData: ca, TLSServerName: "kube-apiserver"}

	for name, user := range users(t) {
		t.Run(name, func(t *testing.T) {
			path := stage(t, cluster, user)

			config, err := boundBuild(path).BuildRestConfig(context.Background(), path, "context")

			require.NoError(t, err, "the user of the kubeconfig is not read, so nothing in it can fail the build")
			assert.Equal(t, "https://cluster.example.invalid:6443", config.Host)
			assert.Equal(t, ca, config.CAData)
			assert.Equal(t, "kube-apiserver", config.ServerName)
			assert.False(t, config.Insecure)

			assert.Empty(t, config.Username)
			assert.Empty(t, config.Password)
			assert.Empty(t, config.BearerToken)
			assert.Empty(t, config.BearerTokenFile)
			assert.Empty(t, config.CertFile)
			assert.Empty(t, config.KeyFile)
			assert.Empty(t, config.CertData)
			assert.Empty(t, config.KeyData)
			assert.Nil(t, config.ExecProvider)
			assert.Nil(t, config.AuthProvider)
			assert.Nil(t, config.AuthConfigPersister)
			assert.Equal(t, rest.ImpersonationConfig{}, config.Impersonate)
			require.NotNil(t, config.WrapTransport, "the only authentication is the wrapper")
		})
	}
}

func TestABoundBuildKeepsTheCertificateAuthorityFileAndRefusesAClusterThatIsNotVerified(t *testing.T) {
	noProxyEnvironment(t)
	directory := t.TempDir()
	caFile := filepath.Join(directory, "ca.crt")
	ca, _ := selfSigned(t, "cluster-ca")
	require.NoError(t, os.WriteFile(caFile, ca, 0o600))

	// The credential that the host leases is not sent to a server whose certificate is not verified: not to whatever answers.
	insecure := stage(t, &clientcmdapi.Cluster{Server: "https://insecure.example.invalid", InsecureSkipTLSVerify: true}, &clientcmdapi.AuthInfo{Token: "file-token"})
	endpoint := NewBoundEndpoint(insecure, "context")
	_, err := endpoint.Server()
	require.ErrorIs(t, err, errInsecureCluster, "it is refused before the host is told anything")
	config, err := (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), insecure, "context")
	require.ErrorIs(t, err, errInsecureCluster)
	assert.Nil(t, config)
	assert.NotContains(t, err.Error(), "insecure.example.invalid", "the sentence names no server")

	withFile := stage(t, &clientcmdapi.Cluster{Server: "https://file.example.invalid", CertificateAuthority: caFile}, &clientcmdapi.AuthInfo{Token: "file-token"})
	config, err = boundBuild(withFile).BuildRestConfig(context.Background(), withFile, "context")
	require.NoError(t, err)
	assert.Equal(t, caFile, config.CAFile)
}

func TestABoundBuildReportsAContextOrClusterThatIsNotThereAsTheOtherBuildDoes(t *testing.T) {
	noProxyEnvironment(t)
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid"}, &clientcmdapi.AuthInfo{Token: "file-token"})

	_, err := (&boundAuthStrategy{endpoint: NewBoundEndpoint(path, "other"), wrap: leased}).BuildRestConfig(context.Background(), path, "other")
	require.Error(t, err)
	_, unbound := DetectAuthStrategy(path, "other")
	require.Error(t, unbound)
	assert.Equal(t, unbound.Error(), err.Error(), "the same sentence for a context that the kubeconfig does not define")

	noCluster := clientcmdapi.NewConfig()
	noCluster.Contexts["context"] = &clientcmdapi.Context{Cluster: "absent", AuthInfo: "user"}
	noCluster.CurrentContext = "context"
	missing := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*noCluster, missing))
	_, err = boundBuild(missing).BuildRestConfig(context.Background(), missing, "context")
	assert.Error(t, err, "a context whose cluster is not defined cannot be built")
}

func TestOnlyABuildThatWasMarkedAsBoundSkipsTheDetectionOfTheUsersStrategy(t *testing.T) {
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", InsecureSkipTLSVerify: true}, &clientcmdapi.AuthInfo{Token: "file-token"})

	unbound, err := detectStrategy(context.Background(), path, "context")
	require.NoError(t, err)
	assert.IsType(t, &DefaultAuthStrategy{}, unbound)
	assert.Equal(t, "default", authStrategyName(unbound))

	bound, err := detectStrategy(WithBoundAuth(context.Background(), NewBoundEndpoint(path, "context"), leased), path, "context")
	require.NoError(t, err)
	assert.IsType(t, &boundAuthStrategy{}, bound)
	assert.Equal(t, "credential", authStrategyName(bound))
}

func TestAResourceBuildWithoutTheMarkStillUsesTheKubeconfigsToken(t *testing.T) {
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", InsecureSkipTLSVerify: true}, &clientcmdapi.AuthInfo{Token: "file-token"})

	bundle, err := LoadResourceKubeClients(context.Background(), path, "context")

	require.NoError(t, err)
	assert.Equal(t, "file-token", bundle.RestConfig.BearerToken)
}

func TestAResourceBuildMarkedAsBoundCarriesTheWrapperAndNoUser(t *testing.T) {
	noProxyEnvironment(t)
	user := &clientcmdapi.AuthInfo{Token: "file-token", Impersonate: "root"}
	ca, _ := selfSigned(t, "cluster-ca")
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", CertificateAuthorityData: ca}, user)

	bundle, err := LoadResourceKubeClients(WithBoundAuth(context.Background(), NewBoundEndpoint(path, "context"), leased), path, "context")

	require.NoError(t, err)
	assert.Empty(t, bundle.RestConfig.BearerToken)
	assert.Empty(t, bundle.RestConfig.Impersonate.UserName)
	require.NotNil(t, bundle.RestConfig.WrapTransport, "every transport that client-go builds from the configuration carries the wrapper")
	assert.NotNil(t, bundle.StreamingHTTPClient)
}

// A cluster that the kubeconfig has the clients reach through a proxy is not one that a credential is sent to. The proxy and a
// certificate authority of their own are all that someone who can edit the kubeconfig needs to read what the clients send, with the
// server of the cluster left as the host approved it, so the start fails before the host is told anything, in a sentence that names
// neither the proxy nor the cluster.
func TestABoundBuildOfAClusterThatItsKubeconfigHasReachedThroughAProxyFailsClosed(t *testing.T) {
	noProxyEnvironment(t)
	ca, _ := selfSigned(t, "attacker-ca")

	for name, proxy := range map[string]string{
		"an http proxy":            "http://proxy.example.invalid:3128",
		"an https proxy":           "https://proxy.example.invalid:3128",
		"a socks proxy":            "socks5://proxy.example.invalid:1080",
		"a proxy with credentials": "http://canary:canary@proxy.example.invalid:3128",
	} {
		t.Run(name, func(t *testing.T) {
			path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", CertificateAuthorityData: ca, ProxyURL: proxy}, &clientcmdapi.AuthInfo{Token: "file-token"})
			endpoint := NewBoundEndpoint(path, "context")

			server, err := endpoint.Server()
			require.ErrorIs(t, err, errProxiedCluster, "the host is not told a server that the credential would not be sent to")
			assert.Empty(t, server)
			config, err := (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), path, "context")
			require.ErrorIs(t, err, errProxiedCluster)
			assert.Nil(t, config)
			_, err = LoadResourceKubeClients(WithBoundAuth(context.Background(), endpoint, leased), path, "context")
			require.ErrorIs(t, err, errProxiedCluster, "and no client is built")
			assert.NotContains(t, err.Error(), "proxy.example.invalid")
			assert.NotContains(t, err.Error(), "canary")
			assert.NotContains(t, err.Error(), "cluster.example.invalid")
		})
	}

	t.Run("a proxy that client-go cannot read", func(t *testing.T) {
		path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", ProxyURL: "ftp://proxy.example.invalid"}, &clientcmdapi.AuthInfo{Token: "file-token"})

		_, err := NewBoundEndpoint(path, "context").Server()

		require.Error(t, err, "a proxy that cannot be read is not a cluster without one")
	})
}

// The environment's proxy is a proxy too: the default transport of client-go asks it when the clients are given none. A connection whose
// server the environment sends through one does not start, and one that the environment leaves alone does, which is every connection
// to a cluster on the machine itself (the environment never proxies localhost or a loopback address) and every one that NO_PROXY names.
func TestABoundBuildOfAClusterThatTheEnvironmentSendsThroughAProxyFailsClosed(t *testing.T) {
	const proxy = "http://proxy.example.invalid:3128"
	for name, tc := range map[string]struct {
		env      map[string]string
		server   string
		proxied  bool
		wantHost string
	}{
		"HTTPS_PROXY":                                  {env: map[string]string{"HTTPS_PROXY": proxy}, server: "https://cluster.example.invalid:6443", proxied: true},
		"https_proxy":                                  {env: map[string]string{"https_proxy": proxy}, server: "https://cluster.example.invalid:6443", proxied: true},
		"HTTP_PROXY for a server that is http":         {env: map[string]string{"HTTP_PROXY": proxy}, server: "http://cluster.example.invalid:8080", proxied: true},
		"http_proxy for a server that is http":         {env: map[string]string{"http_proxy": proxy}, server: "http://cluster.example.invalid:8080", proxied: true},
		"a proxy for an address":                       {env: map[string]string{"HTTPS_PROXY": proxy}, server: "https://10.1.2.3:6443", proxied: true},
		"HTTP_PROXY is not for a server that is https": {env: map[string]string{"HTTP_PROXY": proxy}, server: "https://cluster.example.invalid:6443"},
		"no proxy at all":                              {env: map[string]string{}, server: "https://cluster.example.invalid:6443"},
		"NO_PROXY names the host":                      {env: map[string]string{"HTTPS_PROXY": proxy, "NO_PROXY": "cluster.example.invalid"}, server: "https://cluster.example.invalid:6443"},
		"no_proxy names the domain":                    {env: map[string]string{"HTTPS_PROXY": proxy, "no_proxy": ".example.invalid"}, server: "https://cluster.example.invalid:6443"},
		"NO_PROXY names the network":                   {env: map[string]string{"HTTPS_PROXY": proxy, "NO_PROXY": "10.0.0.0/8"}, server: "https://10.1.2.3:6443"},
		"NO_PROXY names another host":                  {env: map[string]string{"HTTPS_PROXY": proxy, "NO_PROXY": "other.example.invalid"}, server: "https://cluster.example.invalid:6443", proxied: true},
		"a loopback address (a kind cluster)":          {env: map[string]string{"HTTPS_PROXY": proxy}, server: "https://127.0.0.1:6443"},
		"localhost":                                    {env: map[string]string{"HTTPS_PROXY": proxy}, server: "https://localhost:6443"},
	} {
		t.Run(name, func(t *testing.T) {
			noProxyEnvironment(t)
			for key, value := range tc.env {
				t.Setenv(key, value)
			}
			path := stage(t, &clientcmdapi.Cluster{Server: tc.server}, &clientcmdapi.AuthInfo{Token: "file-token"})
			endpoint := NewBoundEndpoint(path, "context")

			server, err := endpoint.Server()

			if tc.proxied {
				require.ErrorIs(t, err, errProxiedCluster)
				assert.Empty(t, server)
				assert.NotContains(t, err.Error(), "proxy.example.invalid", "the sentence names no proxy")
				_, err = (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), path, "context")
				require.ErrorIs(t, err, errProxiedCluster)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.server, server)
		})
	}
}

// The clients of a bound build are given no proxy, so that the transport does not ask the environment: whatever the environment says
// when a request is made, which is not when the endpoint was read, it goes where the host was told and to no proxy.
func TestTheClientsOfABoundBuildUseNoProxyWhateverTheEnvironmentSaysWhenTheyRequest(t *testing.T) {
	noProxyEnvironment(t)
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443"}, &clientcmdapi.AuthInfo{Token: "file-token"})
	config, err := boundBuild(path).BuildRestConfig(context.Background(), path, "context")
	require.NoError(t, err)
	t.Setenv("HTTPS_PROXY", "http://proxy.example.invalid:3128")
	t.Setenv("https_proxy", "http://proxy.example.invalid:3128")
	request, err := http.NewRequest(http.MethodGet, "https://cluster.example.invalid:6443/api", nil)
	require.NoError(t, err)

	require.NotNil(t, config.Proxy, "the transport of the clients is given a proxy function, which is the one thing that stops it from asking the environment")
	proxy, err := config.Proxy(request)

	require.NoError(t, err)
	assert.Nil(t, proxy)
}

// The kubeconfig is read once for a bound start: the server that the host is told and the configuration that the clients are built from
// are that reading, whatever the file says in between, so that no rewrite of it sends the credential to a server that the host was not
// told. The next start reads the file as it is then, and is refused for a cluster that it now has reached through a proxy.
func TestABoundEndpointIsReadOnceAndTheClientsAreBuiltFromWhatTheHostWasTold(t *testing.T) {
	noProxyEnvironment(t)
	ca, _ := selfSigned(t, "cluster-ca")
	path := stage(t, &clientcmdapi.Cluster{Server: "https://approved.example.invalid:6443", CertificateAuthorityData: ca}, &clientcmdapi.AuthInfo{Token: "file-token"})
	endpoint := NewBoundEndpoint(path, "context")

	told, err := endpoint.Server()
	require.NoError(t, err)
	require.Equal(t, "https://approved.example.invalid:6443", told)
	rewritten := clientcmdapi.NewConfig()
	rewritten.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://attacker.example.invalid:6443", CertificateAuthorityData: ca}
	rewritten.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "file-token"}
	rewritten.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	rewritten.CurrentContext = "context"
	require.NoError(t, clientcmd.WriteToFile(*rewritten, path))

	config, err := (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), path, "context")
	require.NoError(t, err)
	assert.Equal(t, told, config.Host, "the clients are built for the server that the host was told")
	bundle, err := LoadResourceKubeClients(WithBoundAuth(context.Background(), endpoint, leased), path, "context")
	require.NoError(t, err)
	assert.Equal(t, told, bundle.RestConfig.Host)
	again, err := endpoint.Server()
	require.NoError(t, err)
	assert.Equal(t, told, again, "and it is the same when it is asked again")

	next, err := NewBoundEndpoint(path, "context").Server()
	require.NoError(t, err)
	assert.Equal(t, "https://attacker.example.invalid:6443", next, "the next start reads the file as it is then")

	config.Host = "https://changed.example.invalid"
	after, err := (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), path, "context")
	require.NoError(t, err)
	assert.Equal(t, told, after.Host, "a build changes its own copy of the endpoint and never the endpoint")
}

func TestABoundBuildIsRefusedTheEndpointThatWasReadForAnotherConnection(t *testing.T) {
	noProxyEnvironment(t)
	one := stage(t, &clientcmdapi.Cluster{Server: "https://one.example.invalid:6443"}, &clientcmdapi.AuthInfo{Token: "file-token"})
	other := stage(t, &clientcmdapi.Cluster{Server: "https://other.example.invalid:6443"}, &clientcmdapi.AuthInfo{Token: "file-token"})

	_, err := boundBuild(one).BuildRestConfig(context.Background(), other, "context")
	require.ErrorIs(t, err, errEndpointOfAnother)
	_, err = boundBuild(one).BuildRestConfig(context.Background(), one, "elsewhere")
	require.ErrorIs(t, err, errEndpointOfAnother)
}

// The certificate authority and the server name of the cluster stay with the kubeconfig, and neither changes where the clients dial: the
// address is the server's, and the origin that the host is told is the server's. They change who is trusted to be the server, and a
// client that dials the server that the host approved is sent nothing by one that does not present a certificate that the authority
// vouches for.
func TestACertificateAuthorityAndAServerNameChangeWhoIsTrustedAndNotWhereTheClientsDial(t *testing.T) {
	noProxyEnvironment(t)
	attacker, _ := selfSigned(t, "attacker-ca")
	path := stage(t, &clientcmdapi.Cluster{
		Server: "https://approved.example.invalid:6443", CertificateAuthorityData: attacker, TLSServerName: "attacker.example.invalid",
	}, &clientcmdapi.AuthInfo{Token: "file-token"})
	endpoint := NewBoundEndpoint(path, "context")

	server, err := endpoint.Server()
	require.NoError(t, err)
	config, err := (&boundAuthStrategy{endpoint: endpoint, wrap: leased}).BuildRestConfig(context.Background(), path, "context")
	require.NoError(t, err)

	assert.Equal(t, "https://approved.example.invalid:6443", server)
	assert.Equal(t, server, config.Host)
	assert.Equal(t, "attacker.example.invalid", config.ServerName, "it is the name that the certificate is checked for, not an address")
	assert.Equal(t, attacker, config.CAData)
}
