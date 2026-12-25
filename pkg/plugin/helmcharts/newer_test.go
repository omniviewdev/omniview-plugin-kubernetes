package helmcharts

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	helmchart "helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
)

func running(charts ...[3]string) map[string]any {
	out := make([]any, len(charts))
	for i, c := range charts {
		out[i] = map[string]any{"name": c[0], "version": c[1], "appVersion": c[2]}
	}
	return map[string]any{"charts": out}
}

func TestTheStepToTheNewestVersion(t *testing.T) {
	l := newLab(t)
	with := func(name, version, app string, deprecated bool) *repo.ChartVersion {
		c := meta(name, version)
		c.AppVersion, c.Deprecated = app, deprecated
		return c
	}
	l.source("lab", "https://unused.invalid",
		with("shop", "1.9.0", "", false), with("shop", "1.10.2", "7", false), with("shop", "2.0.0-rc.1", "", false),
		with("built", "1.0.1+build-7", "", false),
		with("early", "0.1.0-alpha", "", false),
		with("old", "1.0.0", "", false), with("old", "1.0.1", "", true),
		with("back", "1.0.0", "", true), with("back", "1.0.1", "", false),
	)
	for _, c := range []struct{ name, version, app, want string }{
		{"shop", "2.0.0-beta.1", "", "1.10.2 7 preRelease"}, // There is a newer one, and it is no release.
		{"shop", "1.10.1", "", "1.10.2 7 patch"},
		{"shop", "1.9.0", "", "1.10.2 7 minor listed"},
		{"shop", "0.9.0", "", "1.10.2 7 major"},
		{"shop", "1.10.2", "", "1.10.2 7 current listed"},
		// Two charts can have one name and one version. The app that they run tells them apart, where both say it.
		{"shop", "1.10.2", "7", "1.10.2 7 current listed"},
		{"shop", "1.10.2", "8", "1.10.2 7 current"},
		{"shop", "1.9.0", "8", "1.10.2 7 minor listed"},
		{"shop", "2.0.0-rc.1", "", "1.10.2 7 current listed"},
		{"shop", "1.10.2-rc.1", "", "1.10.2 7 patch"},
		{"shop", "1.10.2+other", "", "1.10.2 7 current"},
		{"shop", "main", "", "1.10.2 7 unknown"},
		{"built", "1.0.0", "", "1.0.1+build-7  patch"}, // The dash is in the build, so it is no pre-release.
		{"early", "0.0.9", "", "  preRelease"},
		{"old", "1.0.0", "", "1.0.0  current deprecated listed"}, // Only the one that was given up is newer.
		{"back", "1.0.1", "", "1.0.1  current listed"},
		{"stranger", "1.0.0", "", ""},
	} {
		source := l.must(newerAction, running([3]string{"other", "1.0.0", ""}, [3]string{c.name, c.version, c.app}))["sources"].([]any)[0].(map[string]any)
		require.Equal(t, "https://unused.invalid", source["address"])
		got := ""
		for _, item := range source["installed"].([]any) {
			one := item.(map[string]any)
			require.Equal(t, int64(1), one["at"])
			got = fmt.Sprintf("%s %s %s", one["newest"], one["appVersion"], one["step"])
			for _, mark := range []string{"deprecated", "listed"} {
				if one[mark] == true {
					got += " " + mark
				}
			}
		}
		require.Equal(t, c.want, got, "%s %s %s", c.name, c.version, c.app)
	}
}

// A page can stay open while another source takes the name of the one that it shows.
func TestAChartIsNotReadFromAnotherSourceOfTheName(t *testing.T) {
	l := newLab(t)
	l.source("lab", "https://unused.invalid/charts", meta("web", "1.0.0"))
	asked := func(mark string) map[string]any {
		return map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0", "path": "values.yaml", "from": "0.9.0", "to": "1.0.0", "mark": mark}
	}
	l.must(versionsAction, asked(helmsources.AddressMark("https://unused.invalid/charts")))
	for _, id := range []string{versionsAction, readAction, fileAction, compareAction} {
		_, err := l.ask(id, asked(helmsources.AddressMark("https://gone.invalid/charts")))
		require.Equal(t, "CONFLICT", resource.ErrorCode(err), id)
	}
}

// The author gave the newest one up, and the cluster cannot take the one before it.
func TestOnlyAVersionThatCanBeTakenIsOffered(t *testing.T) {
	l := newLab(t)
	with := func(name, version, kube string, deprecated bool) *repo.ChartVersion {
		return meta(name, version, func(m *helmchart.Metadata) { m.KubeVersion, m.Deprecated = kube, deprecated })
	}
	l.source("lab", "https://unused.invalid",
		with("shop", "1.4.0-rc.1", "", false), with("shop", "1.3.0", "", true), with("shop", "1.2.0", ">=1.40.0", false), with("shop", "1.1.0", ">=1.20.0", false), with("shop", "1.0.0", "", false),
		with("ahead", "1.1.0", ">=1.40.0", false), with("ahead", "1.0.0", "", false))
	for _, c := range []struct{ name, version, kube, want string }{
		{"shop", "1.0.0", "v1.34.0", "1.1.0 minor true"}, {"shop", "1.0.0", "v1.41.0", "1.2.0 minor true"}, {"shop", "1.0.0", "", "1.2.0 minor true"},
		{"shop", "1.1.0", "v1.34.0", "1.1.0 unfit true"}, {"shop", "1.2.0", "v1.41.0", "1.2.0 current true"},
		{"ahead", "1.0.0", "v1.34.0-gke.1", "1.0.0 unfit false"}, {"ahead", "1.0.0", "v1.40.0", "1.1.0 minor false"},
	} {
		in := running([3]string{c.name, c.version, ""})
		in["charts"].([]any)[0].(map[string]any)["kubeVersion"] = c.kube
		found := l.must(newerAction, in)["sources"].([]any)[0].(map[string]any)["installed"]
		require.Equal(t, []string{c.want}, column(found, "newest", "step", "deprecated"), "%s %s on %q", c.name, c.version, c.kube)
	}
	l.installs = Installs{Known: true, All: true, Releases: []helmreleases.Installed{{Namespace: "a", Name: "one", Chart: "shop", Version: "1.1.0"}, {Namespace: "a", Name: "two", Chart: "ahead", Version: "1.0.0"}}}
	updates := func(kube string) []string {
		return column(l.must(searchAction, map[string]any{"updates": true, "sort": "name", "kubeVersion": kube})["charts"], "name")
	}
	require.Empty(t, updates("v1.34.0"))
	require.Equal(t, []string{"ahead", "shop"}, updates("v1.41.0"))
}

func TestARegistryIsComparedOnlyWithTagsThatSomebodyListed(t *testing.T) {
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		_, _ = w.Write([]byte(`{"tags":["1.0.0","1.1.0","latest"]}`))
	}))
	defer server.Close()
	l := newLab(t)
	host := strings.TrimPrefix(server.URL, "http://")
	l.more = []Registry{{ID: "oci:" + host + "/x", Address: "oci://" + host + "/x"}}
	found := func() []any {
		return l.must(newerAction, running([3]string{"web", "1.0.0", "3"}))["sources"].([]any)[0].(map[string]any)["installed"].([]any)
	}
	require.Empty(t, found())
	require.Zero(t, asked.Load())
	l.must(versionsAction, map[string]any{"source": "oci:" + host + "/x", "name": "web"})
	// A tag says nothing of what is in it, so it does not make the registry the source of a release.
	require.Equal(t, []string{"1.1.0 minor false true"}, column(found(), "newest", "step", "listed", "has"))
	l.installs = Installs{Known: true, All: true, Releases: []helmreleases.Installed{{Namespace: "shop", Name: "front", Chart: "web", Version: "1.0.0"}, {Namespace: "shop", Name: "other", Chart: "web", Version: "0.9.0"}}}
	versions := l.must(versionsAction, map[string]any{"source": "oci:" + host + "/x", "name": "web"})
	require.Equal(t, "oci://"+host+"/x", versions["address"])
	require.EqualValues(t, 1, asked.Load())
}

func TestInstalledChartsAreNamedWhole(t *testing.T) {
	l := newLab(t)
	many := make([][3]string, maxInstalled+1)
	for i := range many {
		many[i] = [3]string{"web", "1.0.0", ""}
	}
	for _, input := range []map[string]any{{}, running(many...), running([3]string{"", "1.0.0", ""}), {"charts": []any{"shop"}}} {
		_, err := l.ask(newerAction, input)
		require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err))
	}
}
