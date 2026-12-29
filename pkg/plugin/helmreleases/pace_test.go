package helmreleases

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// sent counts what a page got.
type sent struct {
	page
	answers, bytes int
}

func (s *sent) Changes(ctx context.Context, changes []resource.SourceChange, coverage *resource.SourceCoverage) error {
	err := s.page.Changes(ctx, changes, coverage)
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, _ := json.Marshal(s.body)
	s.answers, s.bytes = s.answers+1, s.bytes+len(raw)
	return err
}

// A release with 1,000 objects of which ten change in each second, for a minute.
func TestALargeReleaseThatNeverRestsIsToldAtAPace(t *testing.T) { synctest.Test(t, aLargeRelease) }

func aLargeRelease(t *testing.T) {
	const pairs, second = manifests.MaxObjects / 2, 10
	server := kubetest.InMemory(t)
	everyKind(server)
	deployment := func(name string, ready int) {
		var from []any
		for i := range 8 {
			from = append(from, map[string]any{"configMapRef": map[string]any{"name": fmt.Sprintf("settings-%d", i)}})
		}
		server.Object("/apis/apps/v1/namespaces/payments/deployments/"+name, ofCheckout("Deployment", "apps/v1", name, map[string]any{
			"spec":   map[string]any{"replicas": 9999, "template": map[string]any{"metadata": map[string]any{"labels": map[string]any{"app": name}}, "spec": map[string]any{"containers": []any{map[string]any{"name": "app", "envFrom": from}}}}},
			"status": map[string]any{"replicas": 9999, "readyReplicas": ready, "updatedReplicas": 9999},
		}))
	}
	var manifest []string
	for i := range pairs {
		name := fmt.Sprintf("app-%03d", i)
		manifest = append(manifest, "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: "+name+"}", "apiVersion: v1\nkind: Service\nmetadata: {name: "+name+"}")
		deployment(name, 1)
		server.Object("/api/v1/namespaces/payments/services/"+name, ofCheckout("Service", "v1", name, map[string]any{"spec": map[string]any{"selector": map[string]any{"app": name}}}))
	}
	server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": strings.Join(manifest, "\n---\n")}))
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
	target.Representation = liveFormat.ID
	out := &sent{}
	follow(t, p, ctx, target, out)
	out.until(t, `"ready":1`, "objects")
	time.Sleep(time.Minute)

	out.mu.Lock()
	out.answers, out.bytes = 0, 0
	out.mu.Unlock()
	deployment("app-000", 2)
	time.Sleep(time.Second)
	if !strings.Contains(out.says("objects"), `"ready":2`) {
		t.Error("a change after a rest waits")
	}
	for i := range 60 * second {
		deployment(fmt.Sprintf("app-%03d", i%pairs), 1000+i)
		time.Sleep(time.Second / second)
	}
	out.mu.Lock()
	answers, bytes := out.answers, out.bytes
	out.mu.Unlock()
	t.Logf("%d answers and %d KB in a minute", answers, bytes>>10)
	if bytes > 61*liveBytes*5/4 {
		t.Errorf("%d answers and %d KB in a minute", answers, bytes>>10)
	}
	time.Sleep(2 * liveRest)
	if last := fmt.Sprintf(`"ready":%d`, 1000+60*second-1); !strings.Contains(out.says("objects"), last) {
		t.Errorf("the last state did not come: %s", last)
	}
}

// seen notes when a page says each revision.
type seen struct {
	page
	mu sync.Mutex
	at map[int]time.Time
}

func (s *seen) Changes(ctx context.Context, changes []resource.SourceChange, coverage *resource.SourceCoverage) error {
	err := s.page.Changes(ctx, changes, coverage)
	s.page.mu.Lock()
	revision, _ := strconv.Atoi(fmt.Sprint(s.body["revision"]))
	s.page.mu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.at[revision]; !ok {
		s.at[revision] = time.Now()
	}
	return err
}

// A release that is upgraded in each second for five minutes. An open page stays a few seconds behind, and what it asks stays small.
func TestAPageStaysNearAReleaseThatNeverRests(t *testing.T) {
	const minutes, kept = 5, 10
	for _, format := range []string{detailFormat.ID, liveFormat.ID} {
		t.Run(format, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				server := kubetest.InMemory(t)
				everyKind(server)
				upgrade := func(revision int) {
					if revision > 1 {
						server.Put(helmtest.Release("payments", "checkout", revision-1, "superseded", nil))
					}
					server.Put(helmtest.Release("payments", "checkout", revision, "deployed", nil))
					if revision > kept {
						server.Delete("payments", fmt.Sprintf("sh.helm.release.v1.checkout.v%d", revision-kept))
					}
				}
				for revision := range kept {
					upgrade(revision + 1)
				}
				p := testProviderOn(t, server.Config)
				ctx, target := start(t, p)
				target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
				target.Representation = format
				out := &seen{at: map[int]time.Time{}}
				follow(t, p, ctx, target, out)
				time.Sleep(time.Minute)
				stored, last := map[int]time.Time{}, kept
				for range minutes * 60 {
					last++
					stored[last] = time.Now()
					upgrade(last)
					time.Sleep(time.Second)
				}
				time.Sleep(time.Minute)
				out.mu.Lock()
				defer out.mu.Unlock()
				behind, reads := time.Duration(0), len(out.at)
				for revision := kept + 1; revision <= last; revision++ {
					told, ok := time.Time{}, false
					for later := revision; later <= last && !ok; later++ {
						told, ok = out.at[later]
					}
					if !ok {
						t.Fatalf("r%d was never told", last)
					}
					behind = max(behind, told.Sub(stored[revision]))
				}
				if behind > quickRest+time.Second || reads > 14*minutes {
					t.Errorf("%d reads in %d minutes, at most %s behind", reads, minutes, behind)
				}
			})
		})
	}
}
