package metric

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// prometheusRoutes are the ways a query reaches a Prometheus: the API server's proxy, and a tunnel.
func prometheusRoutes(t *testing.T, c *prometheusClient, server *httptest.Server) map[string]func(context.Context) error {
	t.Helper()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL, BearerToken: "owned-bounds-fixture"})
	require.NoError(t, err)
	found := &DetectionResult{Namespace: "monitoring", Service: "prometheus", Port: 9090}
	start, end := time.Unix(1, 0), time.Unix(61, 0)
	return map[string]func(context.Context) error{
		"proxy instant": func(ctx context.Context) error {
			_, err := c.queryViaProxy(ctx, client, found, "up")
			return err
		},
		"proxy range": func(ctx context.Context) error {
			_, err := c.queryRangeViaProxy(ctx, client, found, "up", start, end, time.Second)
			return err
		},
		"tunnel instant": func(ctx context.Context) error {
			_, err := c.queryDirect(ctx, server.URL, "up")
			return err
		},
		"tunnel range": func(ctx context.Context) error {
			_, err := c.queryRangeDirect(ctx, server.URL, "up", start, end, time.Second)
			return err
		},
	}
}

func TestAPrometheusReadFollowsNoRedirect(t *testing.T) {
	var reached atomic.Int32
	elsewhere := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Add(1)
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
	}))
	defer elsewhere.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, elsewhere.URL, http.StatusFound)
	}))
	defer server.Close()
	for name, read := range prometheusRoutes(t, &prometheusClient{}, server) {
		t.Run(name, func(t *testing.T) {
			reached.Store(0)
			require.Error(t, read(t.Context()))
			require.Zero(t, reached.Load(), "the place that the answer named was asked")
		})
	}
}

func TestAPrometheusReadEndsAtItsSizeLimit(t *testing.T) {
	for name, status := range map[string]int{"answer": http.StatusOK, "error": http.StatusInternalServerError} {
		t.Run(name, func(t *testing.T) {
			var sent atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				// Four times the limit stands for a body that does not end.
				block := []byte(strings.Repeat(" ", 1<<20))
				for range 4 * maxPrometheusBytes / len(block) {
					n, err := w.Write(block)
					sent.Add(int64(n))
					if err != nil {
						return
					}
				}
				_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
			}))
			defer server.Close()
			for route, read := range prometheusRoutes(t, &prometheusClient{}, server) {
				t.Run(route, func(t *testing.T) {
					sent.Store(0)
					require.Error(t, read(t.Context()))
					server.CloseClientConnections()
					require.Less(t, sent.Load(), int64(4*maxPrometheusBytes), "the whole body was read")
				})
			}
		})
	}
}

func TestAPrometheusReadEndsAtItsTimeLimit(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = http.NewResponseController(w).Flush()
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() { close(release); server.Close() }()
	for name, read := range prometheusRoutes(t, &prometheusClient{timeout: 50 * time.Millisecond}, server) {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			require.Error(t, read(ctx))
			require.NoError(t, ctx.Err(), "the read ended only with its caller")
		})
	}
}

// Endpoints name a Pod by a reference that whoever writes them chooses. A Service leads only to Pods of its own namespace.
func TestAPrometheusTunnelIsOpenedOnlyToAPodOfTheServicesNamespace(t *testing.T) {
	const elsewhere = `{"ip":"10.0.0.1","targetRef":{"kind":"Pod","name":"other","namespace":"payments"}}`
	const own = `{"ip":"10.0.0.2","targetRef":{"kind":"Pod","name":"prometheus-0","namespace":"monitoring"}}`
	for name, tc := range map[string]struct{ addresses, want string }{
		"only elsewhere":        {elsewhere, ""},
		"elsewhere before own":  {elsewhere + "," + own, "/api/v1/namespaces/monitoring/pods/prometheus-0/portforward"},
		"own with no namespace": {`{"ip":"10.0.0.2","targetRef":{"kind":"Pod","name":"prometheus-0"}}`, "/api/v1/namespaces/monitoring/pods/prometheus-0/portforward"},
	} {
		t.Run(name, func(t *testing.T) {
			tunnels := make(chan string, 4)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/portforward") {
					tunnels <- r.URL.Path
					http.Error(w, "no tunnel in this test", http.StatusForbidden)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Endpoints","metadata":{"name":"prometheus","namespace":"monitoring"},"subsets":[{"addresses":[`+tc.addresses+`]}]}`)
			}))
			defer server.Close()
			config := &rest.Config{Host: server.URL}
			client, err := kubernetes.NewForConfig(config)
			require.NoError(t, err)
			manager := NewPortForwardManager(PortForwardOpts{})
			defer manager.CloseAll()

			_, err = manager.GetOrCreate(t.Context(), "connection", config, client, "monitoring", "prometheus", 9090)
			require.Error(t, err)

			asked := ""
			select {
			case asked = <-tunnels:
			default:
			}
			require.Equal(t, tc.want, asked)
		})
	}
}
