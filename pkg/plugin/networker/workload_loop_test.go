package networker

import (
	"context"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
)

// admitUntil is a gate that admits the first n questions it is asked and refuses every one after them.
type admitUntil struct {
	n     int32
	asked atomic.Int32
}

func (g *admitUntil) AdmitFileIdentity(string) (uint64, error) {
	if g.asked.Add(1) > g.n {
		return 0, resourcev2.NewError("UNSUPPORTED", "the connection is bound")
	}
	return 0, nil
}

// The reconnect loop of a workload forward asks the gate at two places, and each has to be wired in the loop that a forward really runs: the
// search for the backing pod, which is a pod list that authenticates as the kubeconfig's identity, and the tunnel that follows it. The first
// tunnel asks once. The connection is bound while it is up; the loop reconnects, and its next question is the search, and the one after it the
// tunnel.
func TestTheReconnectLoopOfAWorkloadForwardAsksBeforeItSearchesForItsPodAndBeforeItOpensATunnel(t *testing.T) {
	for name, tc := range map[string]struct {
		admitted           int32
		searches, tunnels  int32
		refusedAtTheSearch bool
	}{
		"the search is refused": {admitted: 1, searches: 0, tunnels: 1, refusedAtTheSearch: true},
		"the tunnel is refused": {admitted: 2, searches: 1, tunnels: 1},
	} {
		t.Run(name, func(t *testing.T) {
			gate := &admitUntil{n: tc.admitted}
			pluginutils.SetFileIdentityGate(gate)
			t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })
			var searches, tunnels atomic.Int32
			loop := workloadLoop(logging.NewNop(), &types.Connection{ID: "connection"}, "k8s:/services", "ns",
				func(context.Context) (string, error) { searches.Add(1); return "pod-b", nil },
				func(_ context.Context, _ string, ready chan struct{}) error {
					tunnels.Add(1)
					close(ready)
					return lost() // the tunnel drops, as the loop is for
				})
			loop.clock = &fakeClock{now: time.Unix(1000, 0)}

			result := heard(t, loop.start(t.Context(), "pod-a"))
			err := drain(t, result.ErrCh)

			require.Error(t, err, "the forward ends with the refusal, and does not go on as the kubeconfig's identity")
			assert.Equal(t, tc.searches, searches.Load(), "pod lists sent after the connection stopped being admitted")
			assert.Equal(t, tc.tunnels, tunnels.Load(), "tunnels opened after the connection stopped being admitted")
			if !tc.refusedAtTheSearch {
				assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			}
		})
	}
}

// podServer answers the list of pods of the namespace "ns" with one pod, and counts the lists.
func podServer(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var lists atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lists.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[{"metadata":{"name":"web-1","namespace":"ns"}}]}`)
	}))
	t.Cleanup(server.Close)
	return server, &lists
}

func stageConnection(t *testing.T, server *httptest.Server) *types.Connection {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: server.URL, CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "file-token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return &types.Connection{ID: "connection", Name: "context", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: "context"}}
}

// A connection that restarts and signs in as the file again has not changed its identity, so a workload forward that was opened before the
// restart goes on: when its tunnel is lost it searches for its pod again, through the clients it was opened with, and opens a tunnel. The
// clients that were built for one generation of the connection are used by the next, which is the identity and not the generation.
func TestAWorkloadForwardReconnectsAcrossARestartThatSignsInAsTheFileAgain(t *testing.T) {
	server, lists := podServer(t)
	connection := stageConnection(t, server)
	registry := credentials.NewRegistry(true)
	pluginutils.SetFileIdentityGate(registry)
	t.Cleanup(func() { pluginutils.SetFileIdentityGate(nil) })
	start := func() *credentials.Generation {
		generation, err := registry.Open(t.Context(), connection.ID, func() (string, error) { return "", errors.New("not bound") })
		require.NoError(t, err)
		require.NoError(t, generation.Commit())
		return generation
	}
	generation := start()
	bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: connection})
	require.NoError(t, err)

	var tunnels atomic.Int32
	loop := workloadLoop(logging.NewNop(), connection, "k8s:/services", "ns",
		func(ctx context.Context) (string, error) {
			pods, err := bundle.Clientset.CoreV1().Pods("ns").List(ctx, metav1.ListOptions{})
			if err != nil {
				return "", err
			}
			return pods.Items[0].Name, nil
		},
		func(_ context.Context, _ string, ready chan struct{}) error {
			close(ready)
			if tunnels.Add(1) == 1 {
				assert.NoError(t, generation.Close()) // the host restarts the connection, which signs in as the file again
				generation = start()
				return lost()
			}
			return nil
		})
	loop.clock = &fakeClock{now: time.Unix(1000, 0)}

	result := heard(t, loop.start(t.Context(), "pod-a"))

	require.NoError(t, drain(t, result.ErrCh), "the forward reconnects, and ends when its tunnel closes cleanly")
	assert.EqualValues(t, 2, tunnels.Load(), "a new tunnel was opened")
	assert.EqualValues(t, 1, lists.Load(), "after the pod was searched for with the clients it was opened with")
}
