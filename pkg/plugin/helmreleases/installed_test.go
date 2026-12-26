package helmreleases

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func TestInstalledChartsAreThoseThatAnOpenListHolds(t *testing.T) { synctest.Test(t, installedCharts) }

func installedCharts(t *testing.T) {
	server := kubetest.InMemory(t)
	server.Put(helmtest.Release("a", "one", 1, "deployed", nil), helmtest.Release("a", "gone", 2, "uninstalled", nil), helmtest.Release("b", "two", 1, "failed", nil))
	from, err := helmtest.Connect(server.Config)
	if err != nil {
		t.Fatal(err)
	}
	c := NewClient(from, NewOperations(), NewLoans())
	held := func(all, known bool, count int) bool {
		t.Helper()
		synctest.Wait() // The requests of an open list have come.
		server.Requests()
		installed, isAll, isKnown := c.Installed()
		if after, _ := server.Requests(); len(after) != 0 {
			t.Fatalf("the cluster was asked: %v", after)
		}
		return isAll == all && isKnown == known && len(installed) == count
	}
	if !held(false, false, 0) {
		t.Fatal("nobody follows the releases, so nobody knows what is installed")
	}
	follow := func(scope releases.Scope, payloads bool) *releases.View {
		view, err := c.reader.Follow(t.Context(), []releases.Scope{scope}, payloads)
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	until := func(what string, all, known bool, count int) {
		t.Helper()
		for range 500 {
			if held(all, known, count) {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		installed, all, known := c.Installed()
		t.Fatalf("%s: %v %v %v", what, installed, all, known)
	}
	names := follow(releases.Scope{}, false)
	if !held(false, false, 0) {
		t.Fatal("the labels name no chart")
	}
	names.Close()
	part := follow(releases.Scope{Namespace: "a"}, true)
	until("one namespace is a part", false, true, 1)
	part.Close()
	whole := follow(releases.Scope{}, true)
	until("the whole list", true, true, 2)
	if installed, _, _ := c.Installed(); installed[0].Chart != "example" || installed[0].Version != "1.0.0" {
		t.Fatal(installed)
	}
	whole.Close()
	if !held(false, false, 0) {
		t.Fatal("a list that is closed says nothing of now")
	}
}
