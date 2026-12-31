package metric

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/flowcontrol"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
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
			require.Zero(t, reached.Load(), "the redirect was followed")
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
				for range 4 * maxAnswerBytes / len(block) {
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
					require.Less(t, sent.Load(), int64(4*maxAnswerBytes), "the whole body was read")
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

// A Service leads only to Pods of its own namespace.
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

func TestAReadThroughTheAPIServerIsAskedAgainWhenItSaysTo(t *testing.T) {
	for name, tc := range map[string]struct {
		status       int
		after        string
		refusals     int32
		want         int32
		wantAnswered bool
	}{
		"too many requests":           {http.StatusTooManyRequests, "0", 2, 3, true},
		"an error with a time":        {http.StatusServiceUnavailable, "0", 1, 2, true},
		"no time is said":             {http.StatusTooManyRequests, "", 1, 1, false},
		"it never ends":               {http.StatusTooManyRequests, "0", 1000, maxAPIRetries + 1, false},
		"longer than the read lasts":  {http.StatusTooManyRequests, "3600", 1, 1, false},
		"an error that says no time":  {http.StatusServiceUnavailable, "", 1, 1, false},
		"a refusal is not asked anew": {http.StatusForbidden, "0", 1, 1, false},
	} {
		t.Run(name, func(t *testing.T) {
			var asked atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if asked.Add(1) <= tc.refusals {
					if tc.after != "" {
						w.Header().Set("Retry-After", tc.after)
					}
					w.WriteHeader(tc.status)
					return
				}
				_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
			}))
			defer server.Close()
			client, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL, QPS: -1})
			require.NoError(t, err)

			_, err = (&prometheusClient{}).queryViaProxy(t.Context(), client, &DetectionResult{Namespace: "monitoring", Service: "prometheus", Port: 9090}, "up")

			require.Equal(t, tc.wantAnswered, err == nil, "%v", err)
			require.Equal(t, tc.want, asked.Load())
		})
	}
}

// A proxy that cannot be used is left for a tunnel, and stays left. One that is busy or answers what is not taken is no such proxy. A slow one is left only for
// the read, as long as no tunnel answered.
func TestOnlyAProxyThatCannotBeUsedIsLeftForATunnel(t *testing.T) {
	for name, tc := range map[string]struct {
		answer      func(http.ResponseWriter, *http.Request)
		tried, left bool
	}{
		"refused":           {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusForbidden) }, true, true},
		"too many requests": {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTooManyRequests) }, false, false},
		"a redirect":        {func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) }, false, false},
		"too slow":          {func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }, true, false},
		"too large": {func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(make([]byte, maxAnswerBytes+1))
		}, false, false},
	} {
		t.Run(name, func(t *testing.T) {
			var tunnels atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.Contains(r.URL.Path, "/proxy/"):
					tc.answer(w, r)
				case strings.HasSuffix(r.URL.Path, "/services/prometheus"):
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Service","metadata":{"name":"prometheus","namespace":"monitoring"}}`)
				default:
					tunnels.Add(1)
					w.WriteHeader(http.StatusForbidden)
				}
			}))
			defer server.Close()
			c := retirementClient(t, func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
				config := &rest.Config{Host: server.URL}
				client, err := kubernetes.NewForConfig(config)
				return &kubeauth.KubeClientBundle{Clientset: client, RestConfig: config}, err
			})
			c.timeout = 500 * time.Millisecond
			connection := &types.Connection{ID: "connection"}
			for shape, read := range map[string]func() error{
				"current": func() error {
					_, err := c.query(t.Context(), connection.ID, connection, "up", retirementParams())
					return err
				},
				"range": func() error {
					_, err := c.queryRange(t.Context(), connection.ID, connection, "up", retirementParams(), time.Unix(1, 0), time.Unix(61, 0), time.Second)
					return err
				},
			} {
				clear(c.proxyFailed)
				tunnels.Store(0)
				require.Error(t, read(), shape)
				require.Equal(t, tc.tried, tunnels.Load() > 0, "%s: a tunnel was tried", shape)
				require.Equal(t, tc.left, c.proxyFailed[connection.ID], "%s: the proxy is given up", shape)
			}
		})
	}
}

// slowProxy is an API server whose proxy does not answer before the caller gives up, and whose Prometheus answers through a tunnel as answer does.
func slowProxy(t *testing.T, answer http.HandlerFunc) (*retirementAPIServer, *prometheusClient, map[string]func(context.Context) error) {
	t.Helper()
	api := newRetirementAPIServer(t, "", "/proxy/")
	api.backend.Config.Handler = answer
	c := retirementClient(t, retirementBundle)
	connection := retirementConnection("connection", api)
	return api, c, map[string]func(context.Context) error{
		"current": func(ctx context.Context) error {
			_, err := c.query(ctx, connection.ID, connection, "up", retirementParams())
			return err
		},
		"range": func(ctx context.Context) error {
			_, err := c.queryRange(ctx, connection.ID, connection, "up", retirementParams(), time.Unix(1, 0), time.Unix(61, 0), time.Second)
			return err
		},
	}
}

func answered(w http.ResponseWriter, _ *http.Request) {
	_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
}

// An API server that cannot reach the Pods says so later than a read lasts.
func TestAProxyThatIsTooSlowIsLeftOnceATunnelAnswered(t *testing.T) {
	for _, shape := range []string{"current", "range"} {
		t.Run(shape, func(t *testing.T) {
			_, c, read := slowProxy(t, answered)
			c.timeout = 300 * time.Millisecond
			require.NoError(t, read[shape](t.Context()))
			// The next read would wait for the proxy until its caller gave up.
			c.timeout = time.Hour
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			started := time.Now()
			require.NoError(t, read[shape](ctx))
			require.Less(t, time.Since(started), 5*time.Second, "the proxy was asked again")
		})
	}
}

func TestATunnelIsTriedWithinTheTimeOfTheCaller(t *testing.T) {
	_, _, read := slowProxy(t, answered)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	require.NoError(t, read["current"](ctx))
}

// A proxy that answered before has all the time of its caller for a query that takes long, and half of it again once it was too slow.
func TestAProxyThatAnsweredHasTheWholeTimeOfTheCaller(t *testing.T) {
	const whole = 4 * time.Second
	var takes, tunnels atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "/proxy/"):
			select {
			case <-time.After(time.Duration(takes.Load())):
				answered(w, r)
			case <-r.Context().Done():
			}
		case strings.HasSuffix(r.URL.Path, "/services/prometheus"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Service","metadata":{"name":"prometheus","namespace":"monitoring"}}`)
		default:
			tunnels.Add(1)
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer server.Close()
	for _, shape := range []string{"current", "range"} {
		t.Run(shape, func(t *testing.T) {
			tunnels.Store(0)
			c := retirementClient(t, func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
				config := &rest.Config{Host: server.URL}
				client, err := kubernetes.NewForConfig(config)
				return &kubeauth.KubeClientBundle{Clientset: client, RestConfig: config}, err
			})
			connection := &types.Connection{ID: "connection"}
			read := func(lasts time.Duration) error {
				takes.Store(int64(lasts))
				ctx, cancel := context.WithTimeout(t.Context(), whole)
				defer cancel()
				if shape == "range" {
					_, err := c.queryRange(ctx, connection.ID, connection, "up", retirementParams(), time.Unix(1, 0), time.Unix(61, 0), time.Second)
					return err
				}
				_, err := c.query(ctx, connection.ID, connection, "up", retirementParams())
				return err
			}
			require.NoError(t, read(0))
			require.NoError(t, read(whole*5/8), "a query that is slow and healthy")
			require.Zero(t, tunnels.Load())
			require.True(t, c.proxyAnswers[connection.ID])

			c.timeout = 100 * time.Millisecond
			require.Error(t, read(whole))
			require.False(t, c.proxyAnswers[connection.ID], "it was too slow")
			c.timeout = 0
			tunnels.Store(0)
			require.Error(t, read(whole*2))
			require.NotZero(t, tunnels.Load(), "no time was left for a tunnel")

			c.proxyAnswers[connection.ID] = true
			c.retireConnection(connection.ID)
			require.Empty(t, c.proxyAnswers)
		})
	}
}

func TestAQueryThatIsSlowThroughTheTunnelTooLeavesTheProxyInUse(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	api, c, read := slowProxy(t, func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	c.timeout = 300 * time.Millisecond
	for shape := range read {
		require.Error(t, read[shape](t.Context()), shape)
		require.False(t, c.proxyFailed["connection"], shape)
	}
	require.NotEmpty(t, api.upgraded, "no tunnel was tried")
}

func TestACallerThatGivesUpOpensNoTunnel(t *testing.T) {
	api, c, read := slowProxy(t, answered)
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-api.entered; cancel() }()
	require.ErrorIs(t, read["current"](ctx), context.Canceled)
	require.Empty(t, api.upgraded)
	require.False(t, c.proxyFailed["connection"])
}

// noTurn is a rate limit whose turn never comes.
type noTurn struct{ flowcontrol.RateLimiter }

func (noTurn) Wait(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }

func TestTheWaitForTheRateLimitCountsAsTimeOfTheRead(t *testing.T) {
	client, err := kubernetes.NewForConfig(&rest.Config{Host: "http://127.0.0.1:1", RateLimiter: noTurn{flowcontrol.NewFakeAlwaysRateLimiter()}})
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	_, err = (&prometheusClient{timeout: 50 * time.Millisecond}).queryViaProxy(ctx, client, &DetectionResult{Namespace: "monitoring", Service: "prometheus", Port: 9090}, "up")

	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.NoError(t, ctx.Err(), "the read ended only with its caller")
	require.False(t, proxyUnusable(err))
}

func TestNodeMetricsAreReadWithinTheSameBounds(t *testing.T) {
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()
	var asked atomic.Value
	answers := map[string]func(http.ResponseWriter, *http.Request){
		"redirect": func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, other.URL, http.StatusFound) },
		"large": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"metadata":{"name":"large"},"usage":{"cpu":"250m"}}`+strings.Repeat(" ", maxAnswerBytes))
		},
		"slow": func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() },
		"status": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"ServiceUnavailable","code":503}`)
		},
		"node": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"apiVersion":"metrics.k8s.io/v1beta1","kind":"NodeMetrics","metadata":{"name":"node"},"usage":{"cpu":"250m","memory":"1Ki"}}`)
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Store(r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		answers[path.Base(r.URL.Path)](w, r)
	}))
	defer server.Close()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL})
	require.NoError(t, err)
	for _, name := range []string{"redirect", "large", "slow", "status", ""} {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		_, err = readNodeMetrics(ctx, client, name, 500*time.Millisecond)
		require.Error(t, err, name)
		require.NoError(t, ctx.Err(), "%s: the read ended only with its caller", name)
		cancel()
	}
	require.Zero(t, elsewhere.Load(), "the redirect was followed")

	node, err := readNodeMetrics(t.Context(), client, "node", time.Minute)
	require.NoError(t, err)
	require.Equal(t, "/apis/metrics.k8s.io/v1beta1/nodes/node", asked.Load())
	require.Equal(t, int64(250), node.Usage.Cpu().MilliValue())
	require.Equal(t, int64(1024), node.Usage.Memory().Value())
}

func TestAReadThroughTheProxySendsItsQueryBesideThePath(t *testing.T) {
	asked := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked <- r.URL.Path + " " + r.URL.Query().Get("query")
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
	}))
	defer server.Close()
	routes := prometheusRoutes(t, &prometheusClient{}, server)
	const api = "/api/v1/namespaces/monitoring/services/prometheus:9090/proxy/api/v1/"
	require.NoError(t, routes["proxy instant"](t.Context()))
	require.Equal(t, api+"query up", <-asked)
	require.NoError(t, routes["proxy range"](t.Context()))
	require.Equal(t, api+"query_range up", <-asked)
}
