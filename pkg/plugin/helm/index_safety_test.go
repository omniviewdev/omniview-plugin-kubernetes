package helm

import (
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

// A text that aliases repeat takes gigabytes out of a small file. It is opened in another process, which ends.
func TestAnIndexThatGrowsIsRefused(t *testing.T) {
	cache := helmCacheFixture(t)
	var text strings.Builder
	text.WriteString("apiVersion: v1\nannotations:\n  a: &a " + strings.Repeat("x", 256<<10) + "\n")
	for i := range 2000 {
		text.WriteString("  k" + strconv.Itoa(i) + ": *a\n")
	}
	text.WriteString("entries: {}\n")
	many := "apiVersion: v1\nentries:\n  a:\n" + strings.Repeat("  - {}\n", 100_001)
	for name, body := range map[string]string{"aliases": text.String(), "versions": many} {
		require.NoError(t, os.WriteFile(filepath.Join(cache, name+"-index.yaml"), []byte(body), 0o600))
		_, err := loadIndex(t.Context(), name)
		require.ErrorIs(t, err, helmreleases.ErrIndexLimit, name)
	}
	// Each member of this one is empty, and takes twenty times its size once it is read.
	dense := `{"apiVersion":"v1","entries":{"web":[{"name":"web","version":"1.0.0","urls":["a"],"maintainers":[` + strings.Repeat("{},", 1<<20/3) + `{}]}]}}`
	require.NoError(t, os.WriteFile(filepath.Join(cache, "dense-index.yaml"), []byte(dense), 0o600))
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	index, err := loadIndex(t.Context(), "dense")
	runtime.ReadMemStats(&after)
	require.NoError(t, err)
	require.Len(t, index.Entries["web"][0].Maintainers, 16)
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(4<<20))

	require.NoError(t, os.WriteFile(filepath.Join(cache, "html-index.yaml"), []byte("<html>"), 0o600))
	_, err = loadIndex(t.Context(), "html")
	require.ErrorIs(t, err, helmreleases.ErrNoIndex)
}

func TestWhatDescribesAChartStandsWhereItIsRead(t *testing.T) {
	cache := helmCacheFixture(t)
	require.NoError(t, os.WriteFile(filepath.Join(cache, "a-index.yaml"), []byte(`apiVersion: v1
entries:
  web:
  - {name: web, version: 1.0.0, description: old, urls: [a, b]}
  - {name: web, version: 1.1.0+x-1, description: stable, urls: [c]}
  - {name: web, version: 2.0.0-rc.1, description: next, urls: [d]}
  - {name: other, version: 9.0.0, description: wrong}
  - {name: web, version: latest, description: wrong}
`), 0o600))
	index, err := loadIndex(t.Context(), "a")
	require.NoError(t, err)
	said := []string{}
	for _, v := range index.Entries["web"] {
		said = append(said, v.Version+" "+v.Description+" "+strings.Join(v.URLs, ","))
	}
	require.Equal(t, []string{"2.0.0-rc.1 next d", "1.1.0+x-1 stable c", "1.0.0  a"}, said)
	found, _ := matching(index, "stable", "")
	require.Len(t, found, 1)
}

// The list chooses a version for the person, so it is one that can be installed as it is.
func TestTheListProposesAVersionThatFits(t *testing.T) {
	entry := func(version, kube string, deprecated bool) *repo.ChartVersion {
		return &repo.ChartVersion{Metadata: &chart.Metadata{Name: "shop", Version: version, KubeVersion: kube, Deprecated: deprecated}}
	}
	index := repo.NewIndexFile()
	index.Entries["shop"] = repo.ChartVersions{entry("1.4.0-rc.1", "", false), entry("1.3.0", "", true), entry("1.2.0", ">=1.40.0", false), entry("1.1.0", "", false)}
	for kube, want := range map[string]string{"v1.34.0": "1.1.0", "v1.40.0": "1.2.0", "": "1.2.0"} {
		found, _ := matching(index, "", kube)
		require.Equal(t, want, found[0].Version, kube)
	}
	index.Entries["shop"] = index.Entries["shop"][:2]
	found, _ := matching(index, "", "")
	require.Equal(t, "1.3.0", found[0].Version, "without one it is the newest")
}
