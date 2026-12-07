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

func TestABoundBuildKeepsTheEndpointOfTheKubeconfigAndNothingOfItsUser(t *testing.T) {
	ca, _ := selfSigned(t, "cluster-ca")
	cluster := &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", CertificateAuthorityData: ca, TLSServerName: "kube-apiserver", ProxyURL: "http://proxy.example.invalid:3128"}

	for name, user := range users(t) {
		t.Run(name, func(t *testing.T) {
			path := stage(t, cluster, user)

			config, err := (&boundAuthStrategy{wrap: leased}).BuildRestConfig(context.Background(), path, "context")

			require.NoError(t, err, "the user of the kubeconfig is not read, so nothing in it can fail the build")
			assert.Equal(t, "https://cluster.example.invalid:6443", config.Host)
			assert.Equal(t, ca, config.CAData)
			assert.Equal(t, "kube-apiserver", config.ServerName)
			assert.NotNil(t, config.Proxy, "the proxy of the cluster stays")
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
	directory := t.TempDir()
	caFile := filepath.Join(directory, "ca.crt")
	ca, _ := selfSigned(t, "cluster-ca")
	require.NoError(t, os.WriteFile(caFile, ca, 0o600))

	// The credential that the host leases is not sent to a server whose certificate is not verified: not to whatever answers.
	insecure := stage(t, &clientcmdapi.Cluster{Server: "https://insecure.example.invalid", InsecureSkipTLSVerify: true}, &clientcmdapi.AuthInfo{Token: "file-token"})
	config, err := (&boundAuthStrategy{wrap: leased}).BuildRestConfig(context.Background(), insecure, "context")
	require.ErrorIs(t, err, errInsecureCluster)
	assert.Nil(t, config)
	assert.NotContains(t, err.Error(), "insecure.example.invalid", "the sentence names no server")

	withFile := stage(t, &clientcmdapi.Cluster{Server: "https://file.example.invalid", CertificateAuthority: caFile}, &clientcmdapi.AuthInfo{Token: "file-token"})
	config, err = (&boundAuthStrategy{wrap: leased}).BuildRestConfig(context.Background(), withFile, "context")
	require.NoError(t, err)
	assert.Equal(t, caFile, config.CAFile)
}

func TestABoundBuildReportsAContextOrClusterThatIsNotThereAsTheOtherBuildDoes(t *testing.T) {
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid"}, &clientcmdapi.AuthInfo{Token: "file-token"})

	_, err := (&boundAuthStrategy{wrap: leased}).BuildRestConfig(context.Background(), path, "other")
	require.Error(t, err)
	_, unbound := DetectAuthStrategy(path, "other")
	require.Error(t, unbound)
	assert.Equal(t, unbound.Error(), err.Error(), "the same sentence for a context that the kubeconfig does not define")

	noCluster := clientcmdapi.NewConfig()
	noCluster.Contexts["context"] = &clientcmdapi.Context{Cluster: "absent", AuthInfo: "user"}
	noCluster.CurrentContext = "context"
	missing := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*noCluster, missing))
	_, err = (&boundAuthStrategy{wrap: leased}).BuildRestConfig(context.Background(), missing, "context")
	assert.Error(t, err, "a context whose cluster is not defined cannot be built")
}

func TestOnlyABuildThatWasMarkedAsBoundSkipsTheDetectionOfTheUsersStrategy(t *testing.T) {
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", InsecureSkipTLSVerify: true}, &clientcmdapi.AuthInfo{Token: "file-token"})

	unbound, err := detectStrategy(context.Background(), path, "context")
	require.NoError(t, err)
	assert.IsType(t, &DefaultAuthStrategy{}, unbound)
	assert.Equal(t, "default", authStrategyName(unbound))

	bound, err := detectStrategy(WithBoundAuth(context.Background(), leased), path, "context")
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
	user := &clientcmdapi.AuthInfo{Token: "file-token", Impersonate: "root"}
	ca, _ := selfSigned(t, "cluster-ca")
	path := stage(t, &clientcmdapi.Cluster{Server: "https://cluster.example.invalid:6443", CertificateAuthorityData: ca}, user)

	bundle, err := LoadResourceKubeClients(WithBoundAuth(context.Background(), leased), path, "context")

	require.NoError(t, err)
	assert.Empty(t, bundle.RestConfig.BearerToken)
	assert.Empty(t, bundle.RestConfig.Impersonate.UserName)
	require.NotNil(t, bundle.RestConfig.WrapTransport, "every transport that client-go builds from the configuration carries the wrapper")
	assert.NotNil(t, bundle.StreamingHTTPClient)
}
