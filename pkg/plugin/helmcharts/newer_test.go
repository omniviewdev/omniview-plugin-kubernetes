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
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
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
		{"old", "1.0.0", "", "1.0.1  patch deprecated listed"},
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
	// On the page of the chart a person looks at this one, and its registry has the version or has not.
	require.Equal(t, []string{"front true", "other false"}, column(versions["releases"], "name", "listed"))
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
