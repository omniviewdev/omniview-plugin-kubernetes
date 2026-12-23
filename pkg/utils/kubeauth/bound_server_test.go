package kubeauth

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// The server that a leased credential is sent to is the one that the clients of the connection are built for, as client-go takes the
// address of the cluster: a trailing slash is no path, and a path that a proxy routes by is kept, so that it is not taken for an origin.
func TestBoundServerIsTheAddressTheClientsOfTheConnectionAreBuiltFor(t *testing.T) {
	noProxyEnvironment(t)
	for name, tc := range map[string]struct {
		server string
		want   string
	}{
		"a url":                         {server: "https://api.example.test:6443", want: "https://api.example.test:6443"},
		"a url with a trailing slash":   {server: "https://api.example.test:6443/", want: "https://api.example.test:6443"},
		"a path that a proxy routes by": {server: "https://rancher.example.test/k8s/clusters/c-1", want: "https://rancher.example.test/k8s/clusters/c-1"},
	} {
		t.Run(name, func(t *testing.T) {
			config := clientcmdapi.NewConfig()
			config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: tc.server}
			config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
			config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "the-users-token"}
			config.CurrentContext = "context"
			path := filepath.Join(t.TempDir(), "kubeconfig")
			require.NoError(t, clientcmd.WriteToFile(*config, path))

			got, err := NewBoundEndpoint(path, "context").Server()

			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestBoundServerOfAContextThatTheKubeconfigDoesNotHaveIsAnError(t *testing.T) {
	config := clientcmdapi.NewConfig()
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	_, err := NewBoundEndpoint(path, "absent").Server()

	require.Error(t, err)
}
