package resource

import (
	"context"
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

// A context that is pointed at another cluster under the same names is a change of what its clients are built from, so that the SDK ends the ones that run. A
// new login to the same cluster is none.
func TestAContextThatIsPointedAtAnotherClusterChangesItsConnection(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	writtenKubeconfig(t, path, "https://10.0.0.1:6443", "one")
	provider := &kubeConnectionProvider{}
	listed := func() types.Connection {
		t.Helper()
		connections, err := provider.loadConnectionsFromPaths([]string{path})
		require.NoError(t, err)
		require.Len(t, connections, 1)
		assert.Empty(t, connections[0].GetSensitiveData(), "nothing private is handed on")
		return connections[0]
	}
	first := listed()

	writtenKubeconfig(t, path, "https://10.0.0.1:6443", "two")
	renewed := listed()
	assert.True(t, resourcev2.SameConnectionClientConfig(first, renewed), "the same cluster")

	writtenKubeconfig(t, path, "https://10.0.0.2:6443", "two")
	moved := listed()
	assert.False(t, resourcev2.SameConnectionClientConfig(renewed, moved), "another cluster")
	assert.True(t, resourcev2.SameConnectionClientConfig(moved, listed()), "and it stays so")

	writtenKubeconfig(t, path, "https://10.0.0.1:6443", "two")
	back := listed()
	assert.False(t, resourcev2.SameConnectionClientConfig(moved, back), "clients of the second cluster are not the first's")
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
