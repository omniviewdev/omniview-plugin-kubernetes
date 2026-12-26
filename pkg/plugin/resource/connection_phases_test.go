package resource

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/internal/checktrace"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/flowcontrol"
)

type phaseLimiter struct {
	flowcontrol.RateLimiter
	delay time.Duration
}

func (l phaseLimiter) Wait(ctx context.Context) error {
	select {
	case <-time.After(l.delay):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type phaseBody struct {
	io.Reader
	delay time.Duration
}

func (b *phaseBody) Read(p []byte) (int, error) {
	time.Sleep(b.delay)
	b.delay = 0
	return b.Reader.Read(p)
}

// Fake time makes the injected stalls exact. Both discovery and identity use
// client-go, including request construction, throttle, and status decoding.
func TestConnectionCheckPhases(t *testing.T) {
	const stall = 20 * time.Millisecond
	for _, tc := range []struct {
		name                                string
		limiter, discovery, namespace, body time.Duration
		retry, clientRetry, cancel, timeout bool
	}{
		{name: "discovery", discovery: stall},
		{name: "identity", namespace: stall},
		{name: "response", body: stall},
		{name: "limiter", limiter: stall},
		{name: "cancel", limiter: stall, cancel: true},
		{name: "deadline", limiter: stall, timeout: true},
		{name: "retry-after", namespace: stall, clientRetry: true},
		{name: "retry", namespace: stall, retry: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				exporter := captureSpans(t)
				recordRetries(t, 3)
				nativeRetry.pause = nativeRetryPause
				var requests, identities int
				base := nativeChunkRoundTripper(func(req *http.Request) (*http.Response, error) {
					requests++
					status := http.StatusOK
					header := http.Header{"Content-Type": {"application/json"}}
					var body string
					switch req.URL.Path {
					case "/apis":
						time.Sleep(tc.discovery)
						body = `{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`
					case kubeSystemPath:
						identities++
						time.Sleep(tc.namespace)
						body = `{"kind":"Namespace","apiVersion":"v1","metadata":{"uid":"private-uid"}}`
						// client-go repeats a read that says when to ask again. The check's own request is not repeated (TestARateLimitedCheckSaysSoAtOnce).
						if tc.clientRetry && identities == 1 {
							status = http.StatusTooManyRequests
							header.Set("Retry-After", "1")
							body = `{"kind":"Status","apiVersion":"v1","code":429,"status":"Failure"}`
						}
						if tc.retry && identities == 1 {
							status = http.StatusServiceUnavailable
							body = `{"kind":"Status","apiVersion":"v1","code":503,"status":"Failure","message":"private-message"}`
						}
					default:
						t.Fatal("unexpected request")
					}
					return &http.Response{StatusCode: status, Header: header,
						Body: io.NopCloser(&phaseBody{Reader: strings.NewReader(body), delay: tc.body}), Request: req}, nil
				})
				httpClient := &http.Client{Transport: nativeChunkRoundTripper(func(req *http.Request) (*http.Response, error) {
					return checktrace.RoundTrip(base, req)
				})}
				cfg := &rest.Config{Host: "https://private-host.invalid", RateLimiter: checktrace.Limiter{
					RateLimiter: phaseLimiter{flowcontrol.NewFakeAlwaysRateLimiter(), tc.limiter},
				}}
				kube, err := kubernetes.NewForConfigAndClient(cfg, httpClient)
				require.NoError(t, err)
				dyn, err := dynamic.NewForConfigAndClient(cfg, httpClient)
				require.NoError(t, err)
				client := &clients.ClientSet{KubeClient: kube, DiscoveryClient: kube.Discovery(), DynamicClient: dyn}
				provider := refreshTestProvider()
				conn := types.Connection{ID: "private-connection"}
				provider.catalogs[conn.ID] = &nativeCatalogSnapshot{identityHint: &resourcev2.NativeAuthorityHint{ID: "private-uid"}}
				ctx, root := diag.Tracer().Start(t.Context(), "probe")
				if tc.cancel {
					var cancel context.CancelFunc
					ctx, cancel = context.WithCancel(ctx)
					time.AfterFunc(stall/2, cancel)
				}
				if tc.timeout {
					var cancel context.CancelFunc
					ctx, cancel = context.WithTimeout(ctx, stall/2)
					defer cancel()
				}
				status, err := provider.checkConnection(ctx, conn, client)
				root.End()
				spans := exporter.GetSpans()
				parents := map[trace.SpanID]string{root.SpanContext().SpanID(): "probe"}
				for _, span := range spans {
					parents[span.SpanContext.SpanID()] = strings.TrimPrefix(span.Name, "kubernetes.connection.")
				}
				got := map[string][]time.Duration{}
				for _, span := range spans {
					if span.Name == "probe" {
						continue
					}
					encoded, err := json.Marshal([]any{span.Name, span.Attributes, span.Events, span.Status})
					require.NoError(t, err)
					require.NotContains(t, string(encoded), "private-")
					if span.Name != "kubernetes.connection.check" {
						require.Empty(t, span.Attributes, span.Name)
						if tc.retry && span.Name == "kubernetes.connection.identity" {
							require.Len(t, span.Events, 1)
							require.Equal(t, "request.retry", span.Events[0].Name)
							require.ElementsMatch(t, []attribute.KeyValue{
								attribute.Int("attempt", 1), attribute.String("reason", "server_error"),
							}, span.Events[0].Attributes)
						} else {
							require.Empty(t, span.Events, span.Name)
						}
					}
					key := parents[span.Parent.SpanID()] + "/" + parents[span.SpanContext.SpanID()]
					got[key] = append(got[key], span.EndTime.Sub(span.StartTime))
				}
				if tc.cancel || tc.timeout {
					require.ErrorIs(t, err, ctx.Err())
					require.Error(t, err)
					require.Zero(t, requests)
					require.Equal(t, map[string][]time.Duration{"probe/check": {stall / 2}, "check/limiter": {stall / 2}}, got)
					return
				}
				require.NoError(t, err)
				require.Equal(t, types.ConnectionStatusConnected, status.Status)
				want := map[string][]time.Duration{
					"probe/check": {tc.limiter + tc.discovery + tc.body}, "probe/identity": {tc.limiter + tc.namespace + tc.body},
					"check/request": {tc.discovery}, "identity/request": {tc.namespace},
					"check/limiter": {tc.limiter}, "identity/limiter": {tc.limiter},
					"check/response": {tc.body}, "identity/response": {tc.body},
					"check/decode": {0}, "identity/decode": {0},
				}
				if tc.clientRetry {
					want["probe/identity"][0] += time.Second + tc.namespace
					want["identity/retry"] = []time.Duration{tc.namespace}
					want["identity/limiter"] = []time.Duration{0, 0}
					want["identity/response"] = []time.Duration{0, 0}
				}
				if tc.retry {
					want["probe/identity"][0] += time.Millisecond + tc.namespace
					want["identity/retry"] = []time.Duration{tc.namespace}
					want["identity/backoff"] = []time.Duration{time.Millisecond}
					for _, key := range []string{"identity/limiter", "identity/response", "identity/decode"} {
						want[key] = []time.Duration{0, 0}
					}
				}
				require.Equal(t, want, got)
			})
		})
	}
}
