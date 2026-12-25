package helm

import (
	"cmp"
	"context"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	maxSearch       = 100
	defaultListed   = 100
	maxToldOfChart  = 300 // characters of a description
	maxAddressBytes = 2048
)

// executeListCharts answers the charts of a repository that match a search. It reads the index that is on this machine
// and fetches nothing.
func (r *RepoResourcerWithActions) executeListCharts(ctx context.Context, input resource.ActionRequest) (resource.Value, error) {
	name := input.Reference.Address.ID
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	index, ok, err := loadConfiguredIndex(ctx, name)
	if err != nil {
		return resource.Value{}, err
	}
	if !ok {
		return resource.Value{}, noIndex(name)
	}
	limit := defaultListed
	switch given := params["limit"].(type) {
	case int64:
		limit = int(given)
	case uint64:
		limit = int(given)
	case float64:
		limit = int(given)
	}
	search, _ := params["search"].(string)
	if len(search) > maxSearch {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "Search with at most 100 characters.")
	}
	kube, _ := params["kubeVersion"].(string)
	found, total := matching(index, search, kube)
	charts := make([]interface{}, 0, min(len(found), limit))
	for _, version := range found[:min(len(found), limit)] {
		charts = append(charts, map[string]interface{}{
			"id": name + "/" + version.Name, "name": manifests.Clip(manifests.Plain(version.Name), manifests.MaxText), "repository": name,
			"version": manifests.Clip(manifests.Plain(version.Version), manifests.MaxText), "appVersion": manifests.Clip(manifests.Plain(version.AppVersion), manifests.MaxText),
			"description": shortened(version.Description, maxToldOfChart), "deprecated": version.Deprecated, "icon": iconAddress(version.Icon),
		})
	}
	refreshed := ""
	if info, err := os.Stat(filepath.Join(cli.New().RepositoryCache, name+"-index.yaml")); err == nil {
		refreshed = info.ModTime().UTC().Format(time.RFC3339)
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data":    map[string]interface{}{"charts": charts, "total": int64(total), "matched": int64(len(found)), "refreshed": refreshed},
	})
}

func noIndex(name string) error {
	if file, err := loadRepoFile(); err == nil {
		switch entry := file.Get(name); {
		case entry == nil:
			return resource.NewError("NOT_FOUND", "No repository of this name is configured.")
		case registry.IsOCI(entry.URL):
			return resource.NewError("NOT_FOUND", "A registry has no list of charts. Name the chart and its version.")
		}
	}
	return resource.NewError("NOT_FOUND", "The index of this repository was not fetched yet. Refresh the repository.")
}

// matching answers the version to take of each chart that has every word of a search, and how many charts there are. A
// library is not one of them, because it cannot be installed.
func matching(index *repo.IndexFile, search, kube string) (found []*repo.ChartVersion, total int) {
	words := strings.Fields(strings.ToLower(search))
	for _, versions := range index.Entries {
		if len(versions) == 0 {
			continue
		}
		newest := versions[0] // Helm sorts them when it reads the index.
		// One that this cluster can take, else one that another can, else the newest release.
		for _, good := range []func(*repo.ChartVersion) bool{
			func(v *repo.ChartVersion) bool {
				return helmreleases.Offered(v.Version, v.KubeVersion, v.Deprecated, kube)
			},
			func(v *repo.ChartVersion) bool { return helmreleases.Offered(v.Version, "", v.Deprecated, "") },
			func(v *repo.ChartVersion) bool { return helmreleases.Stable(v.Version) },
		} {
			if at := slices.IndexFunc(versions, good); at >= 0 {
				newest = versions[at]
				break
			}
		}
		if newest.Type == "library" {
			continue
		}
		total++
		text := strings.ToLower(newest.Name + "\n" + newest.Description + "\n" + strings.Join(newest.Keywords, "\n"))
		if !slices.ContainsFunc(words, func(word string) bool { return !strings.Contains(text, word) }) {
			found = append(found, newest)
		}
	}
	first := strings.ToLower(strings.TrimSpace(search))
	begins := func(v *repo.ChartVersion) int {
		if strings.HasPrefix(strings.ToLower(v.Name), first) {
			return 0
		}
		return 1
	}
	slices.SortFunc(found, func(a, b *repo.ChartVersion) int {
		return cmp.Or(cmp.Compare(begins(a), begins(b)), cmp.Compare(a.Name, b.Name))
	})
	return found, total
}

func shortened(text string, limit int) string {
	text = strings.Join(strings.Fields(manifests.Plain(text)), " ")
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit-1]) + "…"
}

// iconAddress answers an address that a page can offer to load. Nothing here loads it.
func iconAddress(text string) string {
	address, err := url.Parse(text)
	if err != nil || address.Scheme != "https" || address.Host == "" || address.User != nil || len(text) > maxAddressBytes {
		return ""
	}
	return text
}
