package resource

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
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/connid"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// writtenKubeconfig writes the one context "work" of the file at path anew: the same names, whatever they lead to.
func writtenKubeconfig(t *testing.T, path, server, token string) {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: server}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: token}
	config.Contexts["work"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

// A connection says where its context leads, so that one pointed at another cluster under the same names is another system: the SDK ends the clients that
// run and the host is told. A new login to the same cluster is not.
func TestAContextThatIsPointedAtAnotherClusterHasAnotherTarget(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	listed := func() types.Connection {
		t.Helper()
		connections, err := (&kubeConnectionProvider{}).loadConnectionsFromPaths([]string{path})
		require.NoError(t, err)
		require.Len(t, connections, 1)
		return connections[0]
	}
	writtenKubeconfig(t, path, "https://10.0.0.1:6443", "one")
	first := listed()
	assert.Regexp(t, "^sha256:[0-9a-f]{64}$", first.Target)

	writtenKubeconfig(t, path, "https://10.0.0.1:6443", "two")
	renewed := listed()
	assert.Equal(t, first.Target, renewed.Target, "the same cluster")
	assert.Equal(t, first.Data, renewed.Data)

	writtenKubeconfig(t, path, "https://10.0.0.2:6443", "two")
	moved := listed()
	assert.NotEqual(t, renewed.Target, moved.Target, "another cluster")
	assert.Equal(t, renewed.Data, moved.Data, "under the same names")
	assert.False(t, resourcev2.SameConnectionClientConfig(renewed, moved))

	// A context that names no cluster entry, or one whose authority cannot be read, leads nowhere that could be told.
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://10.0.0.2:6443", CertificateAuthority: filepath.Join(t.TempDir(), "gone.crt")}
	config.Contexts["work"] = &clientcmdapi.Context{Cluster: "cluster"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	assert.Empty(t, listed().Target)
	config.Contexts["work"] = &clientcmdapi.Context{Cluster: "none"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	assert.Empty(t, listed().Target)
}

// The Target is the SDK's example for a kubeconfig context: the server's origin and path, the name it is checked for and the public keys of its authority. A
// local cluster that comes back on another port counts as elsewhere; a certificate renewed with the same key, a user or a namespace does not.
func TestWhatMakesAContextLeadElsewhere(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	authority := func(serial int64) []byte {
		certificate := &x509.Certificate{SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "ca"}, IsCA: true, BasicConstraintsValid: true}
		der, err := x509.CreateCertificate(rand.Reader, certificate, certificate, &key.PublicKey, key)
		require.NoError(t, err)
		return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	}
	cluster := clientcmdapi.Cluster{Server: "https://127.0.0.1:52011", CertificateAuthorityData: authority(1)}
	target := func(change func(*clientcmdapi.Cluster)) string {
		entry := cluster.DeepCopy()
		change(entry)
		return clusterTargetOf(t.TempDir(), entry)
	}
	same := target(func(*clientcmdapi.Cluster) {})
	require.NotEmpty(t, same)

	assert.Equal(t, same, target(func(c *clientcmdapi.Cluster) { c.CertificateAuthorityData = authority(2) }), "renewed with the same key")
	assert.Equal(t, same, target(func(c *clientcmdapi.Cluster) { c.InsecureSkipTLSVerify = true }), "whether it is checked chooses no system")
	assert.Equal(t, same, target(func(c *clientcmdapi.Cluster) { c.Server = "HTTPS://127.0.0.1:52011/" }), "another spelling of the server")
	for what, change := range map[string]func(*clientcmdapi.Cluster){
		"another port": func(c *clientcmdapi.Cluster) { c.Server = "https://127.0.0.1:52012" },
		"another path": func(c *clientcmdapi.Cluster) { c.Server = "https://127.0.0.1:52011/k8s/clusters/c-2" },
		"another name": func(c *clientcmdapi.Cluster) { c.TLSServerName = "other" },
		"no authority": func(c *clientcmdapi.Cluster) { c.CertificateAuthorityData = nil },
	} {
		assert.NotEqual(t, same, target(change), what)
		assert.NotEmpty(t, target(change), what)
	}
	assert.Empty(t, target(func(c *clientcmdapi.Cluster) { c.CertificateAuthorityData = []byte("no certificate") }), "an authority that none can be read from")
	assert.Empty(t, target(func(c *clientcmdapi.Cluster) { c.Server = "not a server" }))
}

// recordingAPI is an API server that records the requests it gets.
type recordingAPI struct {
	*httptest.Server
	mu   sync.Mutex
	seen []string
}

func newRecordingAPI(t *testing.T) *recordingAPI {
	api := &recordingAPI{}
	api.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		api.mu.Lock()
		api.seen = append(api.seen, r.Method)
		api.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "selfsubjectaccessreviews") {
			_, _ = w.Write([]byte(`{"apiVersion":"authorization.k8s.io/v1","kind":"SelfSubjectAccessReview","status":{"allowed":true}}`))
			return
		}
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"c","namespace":"default"}}`))
	}))
	t.Cleanup(api.Close)
	return api
}

func (a *recordingAPI) methods() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.seen...)
}

// Clients that run are not the file's any more once it points elsewhere: they read what they read, and write nothing.
func TestClientsWriteNothingOnceTheirContextLeadsToAnotherCluster(t *testing.T) {
	old, other := newRecordingAPI(t), newRecordingAPI(t)
	path := filepath.Join(t.TempDir(), "config")
	writtenKubeconfig(t, path, old.URL, "one")
	provider := &kubeConnectionProvider{}
	connection := &types.Connection{ID: "work", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: "work"}}
	bundle, err := provider.loadClients(context.Background(), connection)
	require.NoError(t, err)
	configMaps := bundle.Clientset.CoreV1().ConfigMaps("default")
	require.NoError(t, configMaps.Delete(t.Context(), "c", metav1.DeleteOptions{}))

	writtenKubeconfig(t, path, other.URL, "one")
	err = configMaps.Delete(t.Context(), "c", metav1.DeleteOptions{})
	assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.")
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	_, err = configMaps.Get(t.Context(), "c", metav1.GetOptions{})
	assert.NoError(t, err, "what is shown can still be read")
	_, err = bundle.Clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(t.Context(), &authorizationv1.SelfSubjectAccessReview{}, metav1.CreateOptions{})
	assert.NoError(t, err, "a review writes nothing")

	assert.Equal(t, []string{http.MethodDelete, http.MethodGet, http.MethodPost}, old.methods(), "the second delete was not sent")
	assert.Empty(t, other.methods())
	require.ErrorIs(t, bundle.WriteRefusal(), errClusterChanged)

	// A file that cannot be read for a moment says nothing of another cluster.
	require.NoError(t, os.Remove(path))
	assert.NoError(t, bundle.WriteRefusal())
}
