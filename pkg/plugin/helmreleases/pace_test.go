package helmreleases

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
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
