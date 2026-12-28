//go:build canary

// Canary leak test of the metric lane (plan item E11, local M0 version): Prometheus detection, proxy and tunnel queries
// and the metrics-server path for a canary connection, against an API stand-in whose Prometheus service, endpoints and
// pod carry canary names and whose refusals name them, plus a client build that fails on a kubeconfig under a canary
// home. canary.Recorder.Assert fails if a canary reaches a span or a log line at Warn or above. Run with `make canary`.
package metric

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/canary"
	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

func canaryStatusBody(code int32, reason metav1.StatusReason, what string) string {
	body, _ := json.Marshal(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: metav1.StatusFailure, Code: code, Reason: reason,
		Message: fmt.Sprintf("%s in namespace %q of context %q (%s): %s", what, canary.Namespace, canary.Context, canary.Kubeconfig, reason)})
	return string(body)
}

// canaryMetricAPI serves a Prometheus service svc-canary-q7 in ns-canary-q7 backed by pod-canary-q7. proxy says how the
// API server's service proxy answers: "refuse" (403 naming the canaries), "empty" (no series) or "error" (a Prometheus
// error naming them). Every tunnel to the pod is refused.
func canaryMetricAPI(t *testing.T, proxy string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		ns := "/api/v1/namespaces/" + canary.Namespace
		switch {
		case r.URL.Path == "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
		case strings.Contains(r.URL.Path, "/proxy/"):
			switch proxy {
			case "empty":
				_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
			case "error":
				w.WriteHeader(422)
				_, _ = fmt.Fprintf(w, `{"status":"error","errorType":"execution","error":"series of pod %s in %s of %s: too many samples"}`, canary.Pod, canary.Namespace, canary.Context)
			default:
				w.WriteHeader(403)
				_, _ = io.WriteString(w, canaryStatusBody(403, metav1.StatusReasonForbidden, "proxy of service "+canary.Service))
			}
		case r.URL.Path == ns+"/services/"+canary.Service:
			_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Service","metadata":{"name":%q,"namespace":%q},"spec":{"ports":[{"port":9090}]}}`, canary.Service, canary.Namespace)
		case r.URL.Path == ns+"/endpoints/"+canary.Service:
			_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Endpoints","metadata":{"name":%q,"namespace":%q},"subsets":[{"addresses":[{"ip":"127.0.0.1","targetRef":{"kind":"Pod","name":%q,"namespace":%q}}],"ports":[{"port":9090}]}]}`,
				canary.Service, canary.Namespace, canary.Pod, canary.Namespace)
		case strings.HasSuffix(r.URL.Path, "/portforward"):
			w.WriteHeader(403)
			_, _ = io.WriteString(w, canaryStatusBody(403, metav1.StatusReasonForbidden, "portforward of pod "+canary.Pod))
		default:
			w.WriteHeader(404)
			_, _ = io.WriteString(w, canaryStatusBody(404, metav1.StatusReasonNotFound, r.URL.Path))
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func canaryMetricClient(t *testing.T, server *httptest.Server) *prometheusClient {
	t.Helper()
	factory := func(ctx context.Context, conn *types.Connection) (*kubeauth.KubeClientBundle, error) {
		config := &rest.Config{Host: server.URL, BearerToken: "token-canary-q7", QPS: 1000, Burst: 1000}
		client, err := kubernetes.NewForConfig(config)
		if err != nil {
			return nil, err
		}
		return &kubeauth.KubeClientBundle{Clientset: client, RestConfig: config}, nil
	}
	c := retirementClient(t, factory)
	c.settings = settings.NewProvider(settings.ProviderOpts{PluginID: "kubernetes"})
	return c
}

func canaryQueryContext(ctx context.Context) *sdkmetric.QueryContext {
	return &sdkmetric.QueryContext{Context: ctx, ConnectionID: canary.Context,
		Connection: &types.Connection{ID: canary.Context, Name: canary.Context, Data: map[string]any{"kubeconfig": canary.Kubeconfig, connid.DataKeyContext: canary.Context}}}
}

func canaryMetricRequests(t *testing.T) []sdkmetric.QueryRequest {
	params := map[string]string{"prometheus_service_name": canary.Service, "prometheus_service_namespace": canary.Namespace, "prometheus_service_port": "9090"}
	pod, err := resourcev2.ValueFromNative(map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": canary.Pod, "namespace": canary.Namespace}})
	require.NoError(t, err)
	node, err := resourcev2.ValueFromNative(map[string]any{"apiVersion": "v1", "kind": "Node", "metadata": map[string]any{"name": canary.Node},
		"status": map[string]any{"addresses": []any{map[string]any{"type": "InternalIP", "address": "10.0.0.7"}}}})
	require.NoError(t, err)
	end := time.Now()
	window := func(r sdkmetric.QueryRequest) sdkmetric.QueryRequest {
		r.Shape, r.StartTime, r.EndTime, r.Step = sdkmetric.ShapeTimeseries, end.Add(-10*time.Minute), end, time.Minute
		return r
	}
	podRequest := sdkmetric.QueryRequest{ResourceKey: "k8s:/pods", ResourceID: canary.Pod, ResourceNamespace: canary.Namespace, ResourceData: &pod, Params: params}
	nodeRequest := sdkmetric.QueryRequest{ResourceKey: "k8s:/nodes", ResourceID: canary.Node, ResourceData: &node, Params: params}
	allPods := sdkmetric.QueryRequest{ResourceKey: "k8s:/pods", ResourceNamespace: canary.Namespace, Params: params}
	cluster := sdkmetric.QueryRequest{ResourceKey: "cluster::metrics", Params: params}
	return []sdkmetric.QueryRequest{podRequest, window(podRequest), nodeRequest, window(nodeRequest), allPods, cluster, window(cluster)}
}

func TestCanaryMetricQueries(t *testing.T) {
	recorder := canary.Install(t)
	for _, proxy := range []string{"refuse", "empty", "error"} {
		t.Run("proxy "+proxy, func(t *testing.T) {
			c := canaryMetricClient(t, canaryMetricAPI(t, proxy))
			for _, request := range canaryMetricRequests(t) {
				ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
				started := time.Now()
				_, err := compositeQuery(c, canaryQueryContext(ctx), request)
				cancel()
				t.Logf("%s %d: failed=%v in %s", request.ResourceKey, request.Shape, err != nil, time.Since(started).Round(time.Millisecond))
			}
		})
	}

	t.Run("client build fails", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		c := retirementClient(t, func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
			return nil, fmt.Errorf("load %s for context %s: %w", canary.Kubeconfig, canary.Context, errors.New("no such file or directory"))
		})
		c.settings = settings.NewProvider(settings.ProviderOpts{PluginID: "kubernetes"})
		for _, request := range canaryMetricRequests(t) {
			_, _ = compositeQuery(c, canaryQueryContext(ctx), request)
		}
		_, _ = c.query(ctx, canary.Context, canaryQueryContext(ctx).Connection, `up{namespace="`+canary.Namespace+`"}`, nil)
	})

	t.Run("metrics-server through the canary kubeconfig", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		node, err := resourcev2.ValueFromNative(map[string]any{"apiVersion": "v1", "kind": "Node", "metadata": map[string]any{"name": canary.Node}})
		require.NoError(t, err)
		_, _ = queryNodeMetrics(canaryQueryContext(ctx), sdkmetric.QueryRequest{ResourceKey: "k8s:/nodes", ResourceID: canary.Node, ResourceData: &node})
	})

	stats := recorder.Assert(t)
	stats.RequireSome(t)
	require.Positive(t, stats.Shipped)
}
