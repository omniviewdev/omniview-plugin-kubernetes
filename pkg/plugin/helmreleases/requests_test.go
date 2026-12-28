package helmreleases

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	v1 "k8s.io/api/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// Whatever the API server does, open pages ask it little. The pauses are the real ones, and the first
// seconds of a fault are its busiest, so fewer requests than this in the test are fewer in a minute too.
func TestNoFaultMakesManyRequests(t *testing.T) {
	const (
		releases = 60
		watching = 12 * time.Second
		most     = 60 // of Helm's records
		each     = 12 // of any other collection, for the list and the open release together
	)
	watch := func(r *http.Request) bool { return r.URL.Query().Get("watch") != "" }
	payload := func(r *http.Request) bool {
		return !strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata")
	}
	running := func(name string) v1.Secret {
		return helmtest.Release("payments", name, 1, "deployed", map[string]any{"manifest": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: " + name + "}"})
	}
	put := func(server *kubetest.Server) { server.Put(running("app-7")) }
	answer := func(code int, which func(*http.Request) bool) func(*kubetest.Server, http.ResponseWriter, *http.Request) bool {
		return func(_ *kubetest.Server, w http.ResponseWriter, r *http.Request) bool {
			if !which(r) {
				return false
			}
			if code == 429 {
				w.Header().Set("Retry-After", "1")
			}
			http.Error(w, "private", code)
			return true
		}
	}
	every := func(*http.Request) bool { return true }
	for name, fault := range map[string]func(*kubetest.Server, http.ResponseWriter, *http.Request) bool{
		"none":           func(*kubetest.Server, http.ResponseWriter, *http.Request) bool { return false },
		"watch 503":      answer(503, watch),
		"watch 410":      answer(410, watch),
		"watch 403":      answer(403, watch),
		"payload 500":    answer(500, payload),
		"payload 429":    answer(429, payload),
		"payload 403":    answer(403, payload),
		"everything 500": answer(500, every),
		"everything 429": answer(429, every),
		"everything 401": answer(401, every),
		"watch ends at once": func(server *kubetest.Server, w http.ResponseWriter, r *http.Request) bool {
			return watch(r) // An empty stream.
		},
		"watch ends after an event": func(server *kubetest.Server, w http.ResponseWriter, r *http.Request) bool {
			if watch(r) {
				put(server)
				time.AfterFunc(300*time.Millisecond, server.CloseWatches)
			}
			return false
		},
		"versions change with each read": func(server *kubetest.Server, _ http.ResponseWriter, r *http.Request) bool {
			if payload(r) {
				put(server)
			}
			return false
		},
		"versions change and no watch": func(server *kubetest.Server, w http.ResponseWriter, r *http.Request) bool {
			if payload(r) {
				put(server)
			}
			return watch(r) && answer(503, watch)(server, w, r)
		},
		"a record changes ten times a second": func(server *kubetest.Server, _ http.ResponseWriter, r *http.Request) bool { return false },
		"slow": func(_ *kubetest.Server, _ http.ResponseWriter, r *http.Request) bool {
			if !watch(r) {
				time.Sleep(3 * time.Second)
			}
			return false
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			synctest.Test(t, func(t *testing.T) {
				server := kubetest.Unserved(t)
				for i := range releases {
					server.Put(running(fmt.Sprintf("app-%d", i)))
				}
				server.Serve("apps/v1", "Deployment", "deployments", true)
				server.Serve("apps/v1", "ReplicaSet", "replicasets", true)
				server.Serve("v1", "Pod", "pods", true)
				server.Object("/apis/apps/v1/namespaces/payments/deployments/app-7", map[string]any{
					"kind": "Deployment", "apiVersion": "apps/v1", "metadata": map[string]any{"name": "app-7", "uid": "u"}, "spec": map[string]any{"replicas": 1},
				})
				var on atomic.Bool
				var asked atomic.Int32
				var mu sync.Mutex
				followed := make(map[string]int)
				front := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if on.Load() {
						if strings.HasSuffix(r.URL.Path, "/secrets") {
							asked.Add(1)
						} else {
							verb := "list "
							if watch(r) {
								verb = "watch "
							}
							mu.Lock()
							followed[verb+r.URL.Path]++
							mu.Unlock()
						}
						if fault(server, w, r) {
							return
						}
					}
					server.ServeHTTP(w, r)
				}))
				p := testProviderOn(t, front)
				ctx, target := start(t, p)
				one := target
				one.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "app-7")}
				one.Representation = detailFormat.ID
				// One page is open before the fault, and the others open during it.
				open(t, p, ctx, one)
				time.Sleep(time.Second)
				on.Store(true)
				server.CloseWatches()
				put(server)
				open(t, p, ctx, target)
				health := target
				health.Representation = healthFormat.ID
				open(t, p, ctx, health)
				one.Representation = liveFormat.ID
				open(t, p, ctx, one)
				names := target
				names.Representation = indexFormat.ID
				open(t, p, ctx, names)
				if strings.HasPrefix(name, "a record") {
					for range int(watching / (100 * time.Millisecond)) {
						put(server)
						time.Sleep(100 * time.Millisecond)
					}
				} else {
					time.Sleep(watching)
				}
				n := asked.Load()
				mu.Lock()
				t.Logf("%d requests for records in %v, and %v", n, watching, followed)
				for collection, n := range followed {
					if n > each {
						t.Errorf("%s: %d requests in %v", collection, n, watching)
					}
				}
				mu.Unlock()
				if n > most {
					counts, _ := server.Requests()
					t.Errorf("%d requests in %v: %v", n, watching, counts)
				}
			})
		})
	}
}
