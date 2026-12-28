package helmreleases

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// told keeps the health of one release as a page got it, one text for each frame.
type told struct {
	resource.SourceEmitter
	mu     sync.Mutex
	states []string
}

func (s *told) keep(record resource.SourceRecord) {
	health := record.Body.Map["health"].Map
	text := health["state"].String + " " + health["reason"].String
	if v := health["value"].Map; health["state"].String == "known" {
		number := func(name string) string { return cmp.Or(v[name].Int, "0") }
		text = strings.TrimSpace(v["word"].String + " " + number("ready") + "/" + number("desired") + " " + v["cause"].Map["reason"].String)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.states) == 0 || s.states[len(s.states)-1] != text {
		s.states = append(s.states, text)
	}
}

func (s *told) Snapshot(_ context.Context, rows []resource.SourceObservation) error {
	for _, row := range rows {
		s.keep(row.Record)
	}
	return nil
}

func (s *told) EndSnapshot(context.Context, resource.SourceCoverage, string) error { return nil }

func (s *told) Changes(_ context.Context, changes []resource.SourceChange, _ *resource.SourceCoverage) error {
	for _, change := range changes {
		if change.Observation != nil {
			s.keep(change.Observation.Record)
		}
	}
	return nil
}

// until waits for a state, and answers every one that came since the last call.
func (s *told) until(t *testing.T, want string) []string {
	t.Helper()
	for range 1000 {
		s.mu.Lock()
		if n := len(s.states); n != 0 && s.states[n-1] == want {
			out := slices.Clone(s.states)
			s.states = s.states[n-1:]
			s.mu.Unlock()
			return out
		}
		s.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	t.Fatalf("%q, want %q", s.states, want)
	return nil
}

// workload is the Deployment, its ReplicaSets and its Pods on the fake server.
type workload struct{ server *kubetest.Server }

func (w workload) deployment(owner string, generation, observed, desired, ready int, progress string) {
	w.server.Object("/apis/apps/v1/namespaces/payments/deployments/web", map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{
			"name": "web", "uid": "web", "generation": generation,
			"annotations": map[string]any{"meta.helm.sh/release-name": owner, "meta.helm.sh/release-namespace": "payments"},
		},
		"spec": map[string]any{"replicas": desired},
		"status": map[string]any{
			"observedGeneration": observed, "replicas": desired, "updatedReplicas": desired, "readyReplicas": ready, "availableReplicas": ready, "unavailableReplicas": desired - ready,
			"conditions": []any{map[string]any{"type": "Progressing", "status": "True", "reason": progress}},
		},
	})
}

func (w workload) replicaSet(name string, revision int) {
	w.server.Object("/apis/apps/v1/namespaces/payments/replicasets/"+name, map[string]any{
		"apiVersion": "apps/v1", "kind": "ReplicaSet",
		"metadata": map[string]any{
			"name": name, "uid": name, "annotations": map[string]any{"deployment.kubernetes.io/revision": fmt.Sprint(revision)},
			"ownerReferences": []any{map[string]any{"uid": "web", "controller": true}},
		},
	})
}

func (w workload) pod(name, set, waiting string) {
	ready, container := "True", map[string]any{"name": "app", "ready": true}
	if waiting != "" {
		ready, container = "False", map[string]any{"name": "app", "ready": false, "state": map[string]any{"waiting": map[string]any{"reason": waiting}}}
	}
	w.server.Object("/api/v1/namespaces/payments/pods/"+name, map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": name, "uid": name, "ownerReferences": []any{map[string]any{"uid": set, "controller": true}}},
		"spec":     map[string]any{"containers": []any{map[string]any{"name": "app", "image": "x:1"}}},
		"status": map[string]any{
			"phase": "Running", "startTime": "2026-12-23T10:00:00Z", "containerStatuses": []any{container},
			"conditions": []any{map[string]any{"type": "Ready", "status": ready, "lastTransitionTime": "2026-12-23T10:00:00Z"}},
		},
	})
}

// A page says by itself what happens to a workload after its release was read: in the list, and in the open release.
func TestTheStateFollowsTheWorkloads(t *testing.T) {
	for _, format := range []string{healthFormat.ID, liveFormat.ID} {
		t.Run(format, func(t *testing.T) {
			t.Parallel()
			synctest.Test(t, func(t *testing.T) {
				server := kubetest.Unserved(t)
				server.Serve("v1", "Pod", "pods", true)
				server.Serve("apps/v1", "Deployment", "deployments", true)
				server.Serve("apps/v1", "ReplicaSet", "replicasets", true)
				server.Serve("policy/v1", "PodDisruptionBudget", "poddisruptionbudgets", true)
				server.Serve("autoscaling/v1", "HorizontalPodAutoscaler", "horizontalpodautoscalers", true)
				server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"}))
				w := workload{server}
				w.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
				w.replicaSet("web-1", 1)
				w.pod("web-1-a", "web-1", "")

				p := testProviderOn(t, kubetest.Local(t, server))
				ctx, target := start(t, p)
				target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
				target.Representation = format
				page := &told{}
				follow(t, p, ctx, target, page)
				page.until(t, "ready 1/1")
				watches := map[string]int{healthFormat.ID: 2, liveFormat.ID: 6}[format] // of the records, and of the kinds
				for server.Watches() != watches {
					time.Sleep(time.Millisecond)
				}
				synctest.Wait()
				server.Requests()

				w.deployment("checkout", 2, 1, 3, 1, "NewReplicaSetAvailable") // The controller has not seen it yet.
				page.until(t, "progressing 1/3")
				w.deployment("checkout", 2, 2, 3, 1, "NewReplicaSetAvailable") // It has, and reports no rollout.
				time.Sleep(500 * time.Millisecond)                             // The page can say it before the new Pods are there.
				w.pod("web-1-b", "web-1", "ContainerCreating")
				w.pod("web-1-c", "web-1", "ContainerCreating")
				seen := page.until(t, "progressing 1/3 ContainerCreating")
				w.pod("web-1-b", "web-1", "")
				w.pod("web-1-c", "web-1", "")
				w.deployment("checkout", 2, 2, 3, 3, "NewReplicaSetAvailable")
				for _, state := range append(seen, page.until(t, "ready 3/3")...) {
					if strings.HasPrefix(state, "degraded") {
						t.Errorf("a scale-up looked broken: %s", state)
					}
				}

				w.replicaSet("web-2", 2)
				w.pod("web-2-a", "web-2", "ImagePullBackOff")
				w.deployment("checkout", 3, 3, 3, 2, "ReplicaSetUpdated")
				page.until(t, "degraded 2/3 ImagePullBackOff")

				w.deployment("another", 3, 3, 3, 3, "NewReplicaSetAvailable")
				page.until(t, "unknown Deployment/web belongs to release payments/another.")
				w.deployment("checkout", 3, 3, 3, 3, "NewReplicaSetAvailable")
				page.until(t, "ready 3/3")

				server.Object("/apis/apps/v1/namespaces/payments/deployments/web", nil)
				page.until(t, "missing 0/0")

				synctest.Wait()
				counts, _ := server.Requests()
				for words := range counts { // The list looks at Pods from the first workload that is not healthy.
					if format == liveFormat.ID || !strings.Contains(words, "pods") && !strings.Contains(words, "replicasets") {
						t.Errorf("the changes cost %v", counts)
					}
				}
			})
		})
	}
}
