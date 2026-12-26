package helmreleases

import (
	"testing"
	"testing/synctest"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// A page of several clusters reads each of them by the plain list. It costs one metadata watch, which the list of the
// one cluster, its sidebar and an open release share, and it follows no workload.
func TestAPageOfSeveralClustersSharesTheWatchOfTheList(t *testing.T) {
	synctest.Test(t, aPageOfSeveralClusters)
}

func aPageOfSeveralClusters(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1), deployed("shop", "web", 1))
	server.Serve("apps/v1", "Deployment", "deployments", true)
	page := open(t, p, ctx, target)
	arrive(t, page, "payments/checkout 1", "shop/web 1")
	synctest.Wait() // The watch is open.
	asked(t, server, map[string]int{"list secrets metadata": 1, "list configmaps metadata": 1, "watch secrets metadata": 1, "list secrets in payments": 1, "list secrets in shop": 1})

	list, names, again := target, target, target
	list.Representation, names.Representation = healthFormat.ID, indexFormat.ID
	arrive(t, open(t, p, ctx, list), "payments/checkout 1", "shop/web 1")
	arrive(t, open(t, p, ctx, again), "payments/checkout 1", "shop/web 1")
	expect(t, open(t, p, ctx, names), "payments/checkout 1 skipped", "shop/web 1 skipped", "end exhausted")
	one := target
	one.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
	arrive(t, open(t, p, ctx, one), "payments/checkout 1")
	synctest.Wait() // Nobody asks for anything more.
	if counts, _ := server.Requests(); counts["watch secrets metadata"] != 0 || counts["list secrets metadata"] != 0 || counts["list secrets in payments"] != 0 || counts["list secrets in shop"] != 0 {
		t.Fatalf("a second reader of the releases asked again: %v", counts)
	}
	if server.Watches() != 1 {
		t.Fatalf("%d watches", server.Watches())
	}
}
