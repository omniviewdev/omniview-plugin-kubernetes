//go:build canary

// Canary leak test of the port-forward lane (plan item E11, local M0 version): pod and workload forwards for a canary
// connection, against a missing kubeconfig under a canary home and against a TLS API stand-in that refuses the tunnel
// with a message naming the canaries, plus the reconnect loop's lost, unresolvable and unrecoverable paths.
// canary.Recorder.Assert fails if a canary reaches a span or a log line at Warn or above. Run with `make canary`.
package networker

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/canary"
	"github.com/omniview/kubernetes/pkg/connid"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func canaryRefusal(w http.ResponseWriter, code int32, reason metav1.StatusReason, what string) {
	body, _ := json.Marshal(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: metav1.StatusFailure, Code: code, Reason: reason,
		Message: fmt.Sprintf("%s in namespace %q of context %q (%s): %s", what, canary.Namespace, canary.Context, canary.Kubeconfig, reason)})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(int(code))
	_, _ = w.Write(body)
}

// canaryPodServer serves the canary pod (and lists it for the selector app=app-canary-q7, and nothing for any other),
// and refuses every port-forward with a message that names the canaries.
func canaryPodServer(t *testing.T) *httptest.Server {
	t.Helper()
	pod := corev1.Pod{TypeMeta: metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"},
		ObjectMeta: metav1.ObjectMeta{Name: canary.Pod, Namespace: canary.Namespace, UID: "uid-canary-q7", Labels: map[string]string{"app": "app-canary-q7"}, CreationTimestamp: metav1.Now()},
		Spec:       corev1.PodSpec{NodeName: canary.Node, Containers: []corev1.Container{{Name: canary.Container, Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: 8080, Protocol: corev1.ProtocolTCP}}}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}}}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		podPath := "/api/v1/namespaces/" + canary.Namespace + "/pods"
		switch {
		case strings.HasSuffix(r.URL.Path, "/portforward"):
			canaryRefusal(w, 403, metav1.StatusReasonForbidden, "portforward of pod "+canary.Pod)
		case r.URL.Path == podPath+"/"+canary.Pod:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(pod)
		case r.URL.Path == podPath:
			list := corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}}
			if r.URL.Query().Get("labelSelector") == "app=app-canary-q7" {
				list.Items = []corev1.Pod{pod}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(list)
		default:
			canaryRefusal(w, 404, metav1.StatusReasonNotFound, r.URL.Path)
		}
	}))
	server.Config.ErrorLog = nil
	t.Cleanup(server.Close)
	return server
}

// canaryConnection is the canary connection, with its kubeconfig under a canary home directory.
func canaryConnection(t *testing.T, server *httptest.Server) *types.Connection {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster-canary-q7"] = &clientcmdapi.Cluster{Server: server.URL, CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}
	config.AuthInfos["user-canary-q7"] = &clientcmdapi.AuthInfo{Token: "token-canary-q7"}
	config.Contexts[canary.Context] = &clientcmdapi.Context{Cluster: "cluster-canary-q7", AuthInfo: "user-canary-q7", Namespace: canary.Namespace}
	config.CurrentContext = canary.Context
	path := filepath.Join(t.TempDir(), strings.TrimPrefix(canary.Kubeconfig, "/"))
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return &types.Connection{ID: canary.Context, Name: canary.Context, Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: canary.Context}}
}

func canaryTarget(resourceKey, name string, data map[string]any) networker.PortForwardResourceConnection {
	reference := &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "host-authority", Type: resourceKey, ID: name,
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: canary.Namespace}}}}
	return networker.PortForwardResourceConnection{ConnectionID: canary.Context, ResourceKey: resourceKey, ResourceID: name, Reference: reference,
		Route: &resourcev2.AccessRoute{Connection: canary.Context}, ResourceData: taggedFixture(data)}
}

func awaitEnd(t *testing.T, result *networker.ForwarderResult, err error) {
	t.Helper()
	if err != nil || result == nil {
		return
	}
	select {
	case <-result.ErrCh:
	case <-time.After(10 * time.Second):
		t.Log("the forward did not end in time")
	}
}

func TestCanaryPortForward(t *testing.T) {
	recorder := canary.Install(t)
	server := canaryPodServer(t)
	connection := canaryConnection(t, server)
	missing := &types.Connection{ID: canary.Context, Name: canary.Context, Data: map[string]any{"kubeconfig": canary.Kubeconfig, connid.DataKeyContext: canary.Context}}
	meta := map[string]any{"name": canary.Deployment, "namespace": canary.Namespace}

	for _, tc := range []struct {
		name       string
		connection *types.Connection
		forwarder  networker.ResourceForwarder
		target     networker.PortForwardResourceConnection
		remotePort int32
	}{
		{"pod, kubeconfig missing", missing, &PodResourceForwarder{}, canaryTarget("k8s:/pods", canary.Pod, nil), 8080},
		{"workload, kubeconfig missing", missing, &WorkloadResourceForwarder{}, canaryTarget("k8s:apps/deployments", canary.Deployment, nil), 8080},
		{"pod, tunnel refused", connection, &PodResourceForwarder{}, canaryTarget("k8s:/pods", canary.Pod, nil), 8080},
		{"pod of another connection", connection, &PodResourceForwarder{}, func() networker.PortForwardResourceConnection {
			target := canaryTarget("k8s:/pods", canary.Pod, nil)
			target.ConnectionID = "other-canary-q7"
			return target
		}(), 8080},
		{"deployment without selector", connection, &WorkloadResourceForwarder{}, canaryTarget("k8s:apps/deployments", canary.Deployment, map[string]any{"metadata": meta, "spec": map[string]any{}}), 8080},
		{"service with no backing pod", connection, &WorkloadResourceForwarder{}, canaryTarget("k8s:/services", canary.Service,
			map[string]any{"metadata": map[string]any{"name": canary.Service, "namespace": canary.Namespace}, "spec": map[string]any{"selector": map[string]any{"app": "none-canary-q7"}}}), 80},
		{"service whose named port the pod lacks", connection, &WorkloadResourceForwarder{}, canaryTarget("k8s:/services", canary.Service,
			map[string]any{"metadata": map[string]any{"name": canary.Service, "namespace": canary.Namespace}, "spec": map[string]any{
				"selector": map[string]any{"app": "app-canary-q7"}, "ports": []any{map[string]any{"port": 80, "targetPort": "web-alt"}}}}), 80},
		{"deployment whose tunnel is refused", connection, &WorkloadResourceForwarder{}, canaryTarget("k8s:apps/deployments", canary.Deployment,
			map[string]any{"metadata": meta, "spec": map[string]any{"selector": map[string]any{"matchLabels": map[string]any{"app": "app-canary-q7"}}}}), 8080},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			pctx := &types.PluginContext{Context: ctx, Logger: logging.Default(), Connection: tc.connection}
			result, err := tc.forwarder.ForwardResource(types.WithPluginContext(ctx, pctx), pctx, networker.ResourcePortForwardHandlerOpts{
				Resource: tc.target, Options: networker.PortForwardSessionOptions{LocalPort: 0, RemotePort: tc.remotePort},
			})
			t.Logf("setup error: %v", err != nil)
			awaitEnd(t, result, err)
		})
	}

	// the reconnect loop: lost tunnels, a pod that cannot be found again, and an error that ends it
	for name, forward := range map[string]func(ctx context.Context, podName string, ready chan struct{}) error{
		"lost until the budget is spent": func(_ context.Context, podName string, ready chan struct{}) error {
			close(ready)
			return fmt.Errorf("tunnel to %s in %s of %s: %w", podName, canary.Namespace, canary.Context, lost())
		},
		"unrecoverable": func(_ context.Context, podName string, ready chan struct{}) error {
			return fmt.Errorf("tunnel to %s in %s of %s at %s refused", podName, canary.Namespace, canary.Context, canary.Kubeconfig)
		},
	} {
		t.Run("reconnect loop "+name, func(t *testing.T) {
			resolves := 0
			loop := workloadLoop(logging.Default(), connection, "k8s:apps/deployments", canary.Namespace,
				func(context.Context) (string, error) {
					resolves++
					if resolves%2 == 1 {
						return "", errors.New("no pod of " + canary.Deployment + " in " + canary.Namespace)
					}
					return canary.Pod, nil
				}, forward)
			loop.clock = &fakeClock{now: time.Unix(1000, 0)}
			result := heard(t, loop.start(t.Context(), canary.Pod))
			_ = drain(t, result.ErrCh)
		})
	}

	stats := recorder.Assert(t)
	stats.RequireSome(t)
	require.Positive(t, stats.Shipped)
}
