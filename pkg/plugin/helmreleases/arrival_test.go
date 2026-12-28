package helmreleases

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const (
	// Nothing follows these kinds: a page reads them by name.
	byName = oneDeployment + "\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: conf}" +
		"\n---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: runs}" +
		"\n---\napiVersion: db.test/v1\nkind: Database\nmetadata: {name: store}"
)

func pageOf(t *testing.T, prepare func(*kubetest.Server)) (*kubetest.Server, *page) {
	t.Helper()
	server := kubetest.InMemory(t)
	everyKind(server)
	server.Serve("v1", "ServiceAccount", "serviceaccounts", true)
	server.Serve("db.test/v1", "Database", "databases", true)
	prepare(server)
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	target.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
	target.Representation = liveFormat.ID
	out := &page{}
	follow(t, p, ctx, target, out)
	return server, out
}

func putByName(s *kubetest.Server) {
	s.Object("/api/v1/namespaces/payments/configmaps/conf", ofCheckout("ConfigMap", "v1", "conf", nil))
	s.Object("/api/v1/namespaces/payments/serviceaccounts/runs", ofCheckout("ServiceAccount", "v1", "runs", nil))
	s.Object("/apis/db.test/v1/namespaces/payments/databases/store", ofCheckout("Database", "db.test/v1", "store", nil))
}

func (p *page) allThere(t *testing.T) {
	t.Helper()
	until(t, func() bool { return p.count("observed") == 4 }, func() string { return p.says("objects") })
}

func (p *page) count(state string) (n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	objects, _ := p.body["objects"].([]any)
	for _, o := range objects {
		if o.(map[string]any)["state"] == state {
			n++
		}
	}
	return n
}

// A record settles before it is told, and a workload is told at once. Both change at the end of an install.
func TestAPageThatWaitsForAnInstallSeesItsObjects(t *testing.T) {
	server, page := pageOf(t, func(*kubetest.Server) {})
	server.Put(helmtest.Release("payments", "checkout", 1, "pending-install", map[string]any{"manifest": byName}))
	until(t, func() bool { return page.count("absent") == 4 }, func() string { return page.says("objects") })
	putByName(server)
	server.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": byName}))
	workload{server}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
	page.until(t, "deployed", "status")
	page.allThere(t)
}

func TestAnOpenPageSeesWhatAnUpgradeAdds(t *testing.T) {
	server, page := pageOf(t, func(s *kubetest.Server) {
		s.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": oneDeployment}))
		workload{s}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
	})
	until(t, func() bool { return page.count("observed") == 1 }, func() string { return page.says("objects") })
	putByName(server)
	server.Put(helmtest.Release("payments", "checkout", 1, "superseded", map[string]any{"manifest": oneDeployment}), helmtest.Release("payments", "checkout", 2, "deployed", map[string]any{"manifest": byName}))
	workload{server}.deployment("checkout", 2, 2, 2, 2, "NewReplicaSetAvailable")
	page.allThere(t)
}

// A person or a controller makes again what was missing. No record changes then.
func TestAnObjectThatComesAfterItsRecordIsSeen(t *testing.T) {
	server, page := pageOf(t, func(s *kubetest.Server) {
		s.Put(helmtest.Release("payments", "checkout", 1, "deployed", map[string]any{"manifest": byName}))
		workload{s}.deployment("checkout", 1, 1, 1, 1, "NewReplicaSetAvailable")
	})
	until(t, func() bool { return page.count("absent") == 3 }, func() string { return page.says("objects") })
	putByName(server)
	page.allThere(t)
}
