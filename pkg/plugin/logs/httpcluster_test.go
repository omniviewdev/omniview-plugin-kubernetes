package logs

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	logging "github.com/omniviewdev/plugin-sdk/log"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
)

// The paths of the API server that a session on the Deployment "web" of the namespace "ns" reads.
const (
	httpDeployment  = "/apis/apps/v1/namespaces/ns/deployments/web"
	httpReplicaSets = "/apis/apps/v1/namespaces/ns/replicasets"
	httpPods        = "/api/v1/namespaces/ns/pods"
)

// httpCluster is an API server that speaks HTTP, for what the fake clientset cannot say: the query of a
// request. It holds the Deployment "web" and no ReplicaSet and no pod, answers each list with the
// version 7, and holds each watch open until the client leaves. Anything else is refused.
type httpCluster struct {
	t        *testing.T
	server   *httptest.Server
	watching chan string // the path of each watch, as it starts

	mu       sync.Mutex
	requests []httpRequest
}

// httpRequest is a request the cluster got.
type httpRequest struct {
	path  string
	query url.Values
}

func newHTTPCluster(t *testing.T) *httpCluster {
	t.Helper()
	c := &httpCluster{t: t, watching: make(chan string, 16)}
	c.server = httptest.NewServer(http.HandlerFunc(c.serve))
	t.Cleanup(c.server.Close)
	return c
}

func (c *httpCluster) serve(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	c.requests = append(c.requests, httpRequest{path: r.URL.Path, query: r.URL.Query()})
	c.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Query().Get("watch") == "true" {
		c.watching <- r.URL.Path
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return
	}
	list := metav1.ListMeta{ResourceVersion: "7"}
	switch r.URL.Path {
	case httpDeployment:
		_, _ = w.Write(asJSON(c.t, "Deployment", "apps/v1", testDeployment("web", webLabels)))
	case httpReplicaSets:
		_, _ = w.Write(asJSON(c.t, "ReplicaSetList", "apps/v1", appsv1.ReplicaSetList{ListMeta: list}))
	case httpPods:
		_, _ = w.Write(asJSON(c.t, "PodList", "v1", corev1.PodList{ListMeta: list}))
	default:
		http.Error(w, "unexpected request "+r.URL.Path, http.StatusForbidden)
	}
}

// start lists the subject, follows it until the test ends, and returns once the engine has asked for
// n watches.
func (c *httpCluster) start(s subject, watches int) {
	c.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	e := &engine{log: logging.NewNop(), clock: timeutil.NewFakeClock(), jitter: noJitter}
	following, err := e.open(ctx, clientOf(c.t, c.server), s)
	if err != nil {
		cancel()
		require.NoError(c.t, err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		following.run(ctx, make(chan siglogs.SourceEvent, 16))
	}()
	c.t.Cleanup(func() {
		cancel()
		<-done
	})
	for range watches {
		select {
		case <-c.watching:
		case <-time.After(mustHappen):
			c.t.Fatal("a watch was not started")
		}
	}
}

// queries is the query of each list (watch false) or watch (watch true) of the path, in order.
func (c *httpCluster) queries(path string, watch bool) []url.Values {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []url.Values
	for _, r := range c.requests {
		if r.path == path && (r.query.Get("watch") == "true") == watch {
			out = append(out, r.query)
		}
	}
	return out
}

func TestTheWatchesAskForBookmarks(t *testing.T) {
	c := newHTTPCluster(t)

	c.start(subject{resourceDeployments, "web", "ns", nil, ""}, 2)

	for _, path := range []string{httpReplicaSets, httpPods} {
		watches := c.queries(path, true)
		require.Len(t, watches, 1, path)
		assert.Equal(t, "true", watches[0].Get("allowWatchBookmarks"), "%s: a watch that sees nothing is told the version it has got to", path)
		assert.Equal(t, "7", watches[0].Get("resourceVersion"), "%s: from the version of the list", path)
	}
}

func TestTheListsMayBeAnsweredFromTheCacheOfTheAPIServer(t *testing.T) {
	c := newHTTPCluster(t)

	c.start(subject{resourceDeployments, "web", "ns", nil, ""}, 2)

	for _, path := range []string{httpReplicaSets, httpPods} {
		lists := c.queries(path, false)
		require.Len(t, lists, 1, path)
		assert.Equal(t, "0", lists[0].Get("resourceVersion"), "%s: a list at no version is a read of etcd, and of every pod of the namespace", path)
	}
}
