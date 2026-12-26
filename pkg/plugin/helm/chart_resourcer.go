package helm

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"
)

// ChartResourcer reads chart metadata independently of mutation support.
// It reads chart metadata from Helm's local repo index cache files.
type ChartResourcer struct {
	log *zap.SugaredLogger
}

// NewChartResourcer creates a new ChartResourcer.
func NewChartResourcer(logger *zap.SugaredLogger) *ChartResourcer {
	return &ChartResourcer{
		log: logger.Named("HelmChartResourcer"),
	}
}

// loadConfiguredIndex loads the cached index of one configured repository.
// ok is false when the repository is not configured or has no cached index.
// Only the requested index is read, so the limit on one index file applies per
// repository and not to the sum over every configured repository.
func loadConfiguredIndex(ctx context.Context, name string) (idx *repo.IndexFile, ok bool, err error) {
	f, err := loadRepoFile()
	if err != nil {
		return nil, false, err
	}
	if !f.Has(name) {
		return nil, false, nil
	}
	idx, err = loadIndex(ctx, name)
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return idx, true, nil
}

// chartVersionToMap converts a ChartVersion into a flat map suitable for the SDK.
// Values remain native until the canonical SDK codec preserves their scalar intent.
func chartVersionToMap(repoName string, cv *repo.ChartVersion) map[string]interface{} {
	m := map[string]interface{}{
		"id":          repoName + "/" + cv.Name,
		"name":        cv.Name,
		"description": cv.Description,
		"version":     cv.Version,
		"appVersion":  cv.AppVersion,
		"repository":  repoName,
		"deprecated":  cv.Deprecated,
		"type":        cv.Type,
	}

	if cv.Icon != "" {
		m["icon"] = cv.Icon
	}
	if cv.Home != "" {
		m["home"] = cv.Home
	}
	if len(cv.Keywords) > 0 {
		keywords := make([]interface{}, len(cv.Keywords))
		for i, kw := range cv.Keywords {
			keywords[i] = kw
		}
		m["keywords"] = keywords
	}
	if cv.KubeVersion != "" {
		m["kubeVersion"] = cv.KubeVersion
	}
	if len(cv.Maintainers) > 0 {
		maintainers := make([]interface{}, 0, len(cv.Maintainers))
		for _, maint := range cv.Maintainers {
			entry := map[string]interface{}{"name": maint.Name}
			if maint.Email != "" {
				entry["email"] = maint.Email
			}
			if maint.URL != "" {
				entry["url"] = maint.URL
			}
			maintainers = append(maintainers, entry)
		}
		m["maintainers"] = maintainers
	}

	return m
}

// ChartResourcerWithActions combines ChartResourcer with action support.
type ChartResourcerWithActions struct {
	ChartResourcer
}

// NewChartResourcerWithActions creates a new ChartResourcerWithActions.
func NewChartResourcerWithActions(logger *zap.SugaredLogger) *ChartResourcerWithActions {
	return &ChartResourcerWithActions{
		ChartResourcer: *NewChartResourcer(logger),
	}
}

func (r *ChartResourcerWithActions) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	versionParams := &sdkaction.Schema{
		Properties: map[string]sdkaction.SchemaProperty{
			"version": {Type: sdkaction.SchemaString, Description: "Chart version (defaults to latest)"},
		},
	}

	return []sdkaction.Descriptor{
		{
			ID:           "get-values",
			Label:        "Get Default Values",
			Description:  "Get the default values.yaml for this chart",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        20,
			OpenWorld:    true,
			ParamsSchema: versionParams,
		},
		{
			ID:           "get-readme",
			Label:        "Get README",
			Description:  "Get the README for this chart",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        30,
			OpenWorld:    true,
			ParamsSchema: versionParams,
		},
		{
			ID:          "get-versions",
			Label:       "Get All Versions",
			Description: "Get all available versions of this chart",
			Icon:        "list-ordered",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectRead,
			Group:       "inspection",
			Order:       40,
			ParamsSchema: &sdkaction.Schema{
				Properties:           map[string]sdkaction.SchemaProperty{"kubeVersion": {Type: sdkaction.SchemaString, Description: "The Kubernetes of the cluster, to mark the versions that do not allow it"}},
				AdditionalProperties: new(false),
			},
		},
		{
			ID:           "get-chart-detail",
			Label:        "Get Chart Detail",
			Description:  "Get values, readme, versions, and dependencies for a chart in one call",
			Icon:         "info",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        10,
			OpenWorld:    true,
			ParamsSchema: versionParams,
		},
	}, nil
}

func (r *ChartResourcerWithActions) Action(
	ctx context.Context,
	_ *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	parts := strings.SplitN(input.Reference.Address.ID, "/", 2)
	if len(parts) != 2 {
		return resource.Value{}, fmt.Errorf("chart ID must be in the form repo/chart, got %q", input.Reference.Address.ID)
	}
	repoName, chartName := parts[0], parts[1]

	switch input.Action {
	case "get-values":
		return r.executeGetValues(ctx, repoName, chartName, input)
	case "get-readme":
		return r.executeGetReadme(ctx, repoName, chartName, input)
	case "get-versions":
		return r.executeGetVersions(ctx, repoName, chartName, clusterOf(input))
	case "get-chart-detail":
		return r.executeGetChartDetail(ctx, repoName, chartName, input)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// readChart answers what is asked of a chart of a configured repository. The
// package is opened in a process of its own, never in this one.
func readChart(ctx context.Context, repoName, chartName string, input resource.ActionRequest, wanted ...string) (helmreleases.ChartContents, error) {
	var none helmreleases.ChartContents
	params, err := actionParams(input)
	if err != nil {
		return none, err
	}
	asked, _ := params["version"].(string)
	version := asked
	index, ok, err := loadConfiguredIndex(ctx, repoName)
	if err != nil {
		return none, err
	}
	if ok { // A version can be left out, or be a range.
		found, err := index.Get(chartName, asked)
		if err != nil {
			err = chartRefusal("NOT_FOUND", "version", "The index of this repository has no such version of the chart. Refresh the repository.")
			chartLoadFailed(ctx, "locate", err)
			return none, err
		}
		version = found.Version
	}
	fetched, err := FetchChart(ctx, host.ChartRef{Repository: repoName, Chart: chartName, Version: version})
	if err != nil {
		chartLoadFailed(ctx, "locate", err)
		return none, err
	}
	chartLocated(ctx, asked)
	contents, err := helmreleases.ReadChart(ctx, fetched.Data)
	for _, name := range contents.Large {
		if slices.Contains(wanted, name) {
			err = resource.NewError("RESOURCE_LIMIT", "The "+name+" of this chart is too large to be shown.")
		}
	}
	if err != nil {
		chartLoadFailed(ctx, "load", err)
		return none, err
	}
	return contents, nil
}

func (r *ChartResourcerWithActions) executeGetValues(ctx context.Context, repoName, chartName string, input resource.ActionRequest) (resource.Value, error) {
	ch, err := readChart(ctx, repoName, chartName, input, "values.yaml")
	if err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"values": ch.Values,
		},
	})
}

func (r *ChartResourcerWithActions) executeGetReadme(ctx context.Context, repoName, chartName string, input resource.ActionRequest) (resource.Value, error) {
	ch, err := readChart(ctx, repoName, chartName, input, "README")
	if err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"readme": ch.Readme,
		},
	})
}

// clusterOf is the Kubernetes that a reader says its cluster has, or nothing.
func clusterOf(input resource.ActionRequest) string { return input.Input.Map["kubeVersion"].String }

func (r *ChartResourcerWithActions) executeGetVersions(ctx context.Context, repoName, chartName, cluster string) (resource.Value, error) {
	idx, ok, err := loadConfiguredIndex(ctx, repoName)
	if err != nil {
		return resource.Value{}, err
	}
	if !ok {
		return resource.Value{}, fmt.Errorf("repository %s not found in local cache", repoName)
	}

	versions, found := idx.Entries[chartName]
	if !found {
		return resource.Value{}, fmt.Errorf("chart %s not found in repository %s", chartName, repoName)
	}

	// An index has the newest version first.
	total := len(versions)
	versions = versions[:min(total, 256)]
	allVersions := make([]interface{}, 0, len(versions))
	for _, v := range versions {
		entry := map[string]interface{}{
			"version":    v.Version,
			"appVersion": v.AppVersion,
			"created":    v.Created.Format(time.RFC3339),
			"deprecated": v.Deprecated,
		}
		if v.KubeVersion != "" {
			entry["kubeVersion"] = v.KubeVersion
			entry["excluded"] = helmreleases.Excludes(v.KubeVersion, cluster)
		}
		if v.Digest != "" {
			entry["digest"] = v.Digest
		}
		if v.Type != "" {
			entry["type"] = v.Type
		}
		allVersions = append(allVersions, entry)
	}
	newest := new(chart.Metadata)
	if total > 0 {
		newest = versions[0].Metadata
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"versions": allVersions,
			"total":    total,
			"icon":     facts.IconAddress(newest.Icon),
			"sources":  manifests.List(facts.SourceLocations(newest.Sources)),
		},
	})
}

func (r *ChartResourcerWithActions) executeGetChartDetail(ctx context.Context, repoName, chartName string, input resource.ActionRequest) (resource.Value, error) {
	ch, err := readChart(ctx, repoName, chartName, input, "values.yaml", "README", "dependencies")
	if err != nil {
		return resource.Value{}, err
	}

	var deps []interface{}
	for _, d := range ch.Dependencies {
		entry := map[string]interface{}{
			"name":       d.Name,
			"repository": d.Repository,
		}
		if d.Version != "" {
			entry["version"] = d.Version
		}
		if d.Condition != "" {
			entry["condition"] = d.Condition
		}
		deps = append(deps, entry)
	}

	// Get all versions from the index
	versionsResult, err := r.executeGetVersions(ctx, repoName, chartName, "")
	if err != nil {
		return resource.Value{}, err
	}

	versionData, err := nativeObject(versionsResult.Map["data"])
	if err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"values":       ch.Values,
			"readme":       ch.Readme,
			"versions":     versionData["versions"],
			"total":        versionData["total"],
			"dependencies": deps,
		},
	})
}
