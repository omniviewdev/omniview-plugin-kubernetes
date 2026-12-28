package kubeauth

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/klog/v2"
)

// An admission webhook writes a warning as it likes, and can quote an object or a Secret's value in it. No client of
// the plugin logs what a warning says.
func TestNoClientLogsWhatAWarningSays(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Warning", `299 - "data.password hunter2 is not allowed"`)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"a","namespace":"default"}}`))
	}))
	defer server.Close()
	config := clientcmdapi.NewConfig()
	config.Clusters["c"] = &clientcmdapi.Cluster{Server: server.URL}
	config.AuthInfos["u"] = &clientcmdapi.AuthInfo{Token: "fixture-token"}
	config.Contexts["test"] = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	var logged bytes.Buffer
	state := klog.CaptureState()
	defer state.Restore()
	klog.LogToStderr(false)
	klog.SetOutput(&logged)

	bundle, err := LoadResourceKubeClients(context.Background(), path, "test")
	require.NoError(t, err)
	direct, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL})
	require.NoError(t, err)
	configMaps := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	for name, read := range map[string]func() error{
		"typed": func() error {
			_, err := bundle.Clientset.CoreV1().ConfigMaps("default").Get(context.Background(), "a", metav1.GetOptions{})
			return err
		},
		"streaming": func() error {
			_, err := bundle.StreamingClientset.CoreV1().ConfigMaps("default").Get(context.Background(), "a", metav1.GetOptions{})
			return err
		},
		"dynamic": func() error {
			_, err := bundle.Dynamic.Resource(configMaps).Namespace("default").Get(context.Background(), "a", metav1.GetOptions{})
			return err
		},
		"metadata": func() error {
			_, err := bundle.Metadata.Resource(configMaps).Namespace("default").Get(context.Background(), "a", metav1.GetOptions{})
			return err
		},
		"built elsewhere in the plugin": func() error {
			_, err := direct.CoreV1().ConfigMaps("default").Get(context.Background(), "a", metav1.GetOptions{})
			return err
		},
	} {
		require.NoError(t, read(), name)
	}
	klog.Flush()
	require.NotContains(t, logged.String(), "hunter2")
}
