//go:build unix

package exec

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// shellServer is a cluster whose Node shell Pod runs at once; its exec says "ready", and reports what the shell was sent up to "go\n".
func shellServer(t *testing.T) (*clients.ClientSet, <-chan string) {
	t.Helper()
	sent, over := make(chan string, 1), make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var answer any = &metav1.Status{Status: metav1.StatusSuccess} // the delete
		switch path := r.URL.Path; {
		case strings.HasSuffix(path, "/exec"):
			conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
				wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
			}}})
			_, streams, err := conn.Open(w, r)
			if err != nil {
				t.Errorf("open remotecommand streams: %v", err)
				return
			}
			defer func() { _ = conn.Close() }()
			go func() { _, _ = io.Copy(io.Discard, streams[4]) }() // the sizes: unread, they hold stdin back
			_, _ = streams[1].Write([]byte("ready\n"))
			var got []byte
			for piece := make([]byte, 64); !strings.HasSuffix(string(got), "go\n"); {
				n, err := streams[0].Read(piece)
				got = append(got, piece[:n]...)
				if err != nil {
					break
				}
			}
			sent <- string(got)
			<-over
			return
		case strings.HasSuffix(path, "/nodes/worker-1"):
			answer = workerNode(corev1.ConditionTrue)
		case r.Method == http.MethodPost: // the create: the server gives the Pod its UID
			pod := &corev1.Pod{}
			_ = json.NewDecoder(r.Body).Decode(pod)
			pod.UID, answer = "created", pod
		case strings.HasSuffix(path, "/pods"):
			answer = &corev1.PodList{}
		case r.Method == http.MethodGet:
			answer = &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: path[strings.LastIndex(path, "/")+1:], Namespace: debugPodNamespace, UID: "created"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "debug"}}},
				Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "debug", ContainerID: "containerd://c", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(over) })
	config := &rest.Config{Host: srv.URL, QPS: -1, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	return &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: config}, sent
}

// What is typed into a terminal that waits for the answer is thrown away: none of it reaches the root shell after the yes.
func TestKeysTypedWhileTheTerminalWaitsNeverReachTheShell(t *testing.T) {
	records(t)
	native, sent := shellServer(t)
	terminal, err := exec.NewRealTerminalFactory()() // a PTY as the SDK makes one for a session
	require.NoError(t, err)
	t.Cleanup(func() { _ = terminal.Close() })
	keys := terminal.MasterFd()
	shown := make(chan string, 64)
	go func() {
		piece := make([]byte, 512)
		for {
			n, err := keys.Read(piece)
			if n > 0 {
				shown <- string(piece[:n])
			}
			if err != nil {
				close(shown)
				return
			}
		}
	}()
	var screen strings.Builder
	until := func(words string) {
		t.Helper()
		for !strings.Contains(screen.String(), words) {
			piece, ok := <-shown
			require.True(t, ok, screen.String())
			screen.WriteString(piece)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(t.Context(), native)
	}
	pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil), Connection: &types.Connection{ID: "kind"}}
	stop := make(chan error, 1)
	require.NoError(t, nodeSessionHandler(borrow)(pc, nodeShellOpts("kind", "a1"), terminal.SlaveFd(), stop, attachedTab()))

	until("takes no input until the shell is open")
	_, err = io.WriteString(keys, "rm -rf /tmp/x\n")
	require.NoError(t, err)
	require.True(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	until("ready")
	_, err = io.WriteString(keys, "go\n")
	require.NoError(t, err)
	assert.Equal(t, "go\n", <-sent)
	cancel()
	<-stop
}
