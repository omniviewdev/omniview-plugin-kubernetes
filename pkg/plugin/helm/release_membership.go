package helm

import (
	"net/url"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"

	"github.com/Masterminds/semver/v3"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/release"
)

const (
	// membershipManifestObjects bounds the objects of a manifest whose
	// members are read; a release with more proves no membership.
	membershipManifestObjects = 4096
	membershipChartLimit      = 256
	membershipChartSources    = 8
)

type manifestMember struct {
	namespace, name, group, kind string
}

// releaseChart is what release storage proves about a chart that rendered
// members: its coordinates, the sources the installed chart declares and the
// repository a dependency was declared from. Storage keeps no dependency's
// metadata, so a dependency has no sources or icon.
type releaseChart struct {
	name, version string
	sources       []string
	repository    string
}

type releaseMember struct {
	manifestMember
	chart string // template path of the supplying chart
}

// releaseMembership is the rendered members of a deployed release, each with
// the chart whose template rendered it.
type releaseMembership struct {
	root    string
	charts  map[string]*releaseChart
	members []releaseMember
}

// membershipOf reads the members of a deployed release from the objects of its manifest and
// the supplying chart of each from the template path Helm records in the
// "# Source:" header. It never reads resource bodies. A member rendered twice,
// or by a chart storage does not prove, has no supplying chart and is left
// out. It returns nil for a release that is not deployed or proves nothing.
func membershipOf(rel *release.Release, objects []manifests.Entry) *releaseMembership {
	if rel.Info == nil || rel.Info.Status != release.StatusDeployed || rel.Chart == nil || rel.Chart.Metadata == nil ||
		len(objects) == 0 || len(objects) > membershipManifestObjects {
		return nil
	}
	root := rel.Chart.Name()
	if !chartSegment(root) {
		return nil
	}
	charts := make(map[string]*releaseChart)
	collectCharts(charts, root, rel.Chart)
	if charts[root] == nil {
		return nil
	}

	indices := make(map[manifestMember]int)
	var members []releaseMember
	for _, object := range objects {
		if len(object.Name) > 253 || len(object.Namespace) > 63 || len(object.Kind) > 128 || len(object.APIVersion) > 320 {
			continue
		}
		group, version, hasGroup := strings.Cut(object.APIVersion, "/")
		if !hasGroup {
			group, version = "", group
		}
		if version == "" || strings.Contains(version, "/") {
			continue
		}
		member := manifestMember{object.Namespace, object.Name, group, object.Kind}
		if prior, exists := indices[member]; exists {
			if prior >= 0 {
				members[prior].chart = ""
			}
			continue
		}
		supplying := templateChart(object.Header, root)
		if supplying == "" || charts[supplying] == nil {
			indices[member] = -1
			continue
		}
		indices[member] = len(members)
		members = append(members, releaseMember{manifestMember: member, chart: supplying})
	}
	kept := members[:0]
	for _, member := range members {
		if member.chart != "" {
			kept = append(kept, member)
		}
	}
	if len(kept) == 0 {
		return nil
	}
	return &releaseMembership{root: root, charts: charts, members: kept}
}

func chartSegment(name string) bool {
	return name != "" && len(name) <= 253 && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\r\n")
}

// templateChart returns the template path of the chart that rendered a
// manifest document, from its single "# Source:" header.
func templateChart(header, root string) string {
	var source string
	for line := range strings.Lines(header) {
		if path, ok := strings.CutPrefix(strings.TrimSpace(line), "# Source: "); ok {
			if source != "" || len(path) == 0 || len(path) > 1024 {
				return ""
			}
			source = path
		}
	}
	chartPath, template, ok := strings.Cut(source, "/templates/")
	if !ok || template == "" || (chartPath != root && !strings.HasPrefix(chartPath, root+"/charts/")) {
		return ""
	}
	return chartPath
}

// chartLocation keeps public-shaped chart coordinates without authentication
// or query data.
func chartLocation(raw string) bool {
	if len(raw) > 256 || strings.ContainsAny(raw, "?#%\\") {
		return false
	}
	location, err := url.Parse(raw)
	return err == nil && location.User == nil && location.Host != "" && (location.Scheme == "https" || location.Scheme == "oci")
}

// chartIcon returns the icon URL a chart declares when it is a public HTTPS
// location; the host decides whether and from where it fetches artwork.
func chartIcon(raw string) (string, bool) {
	if !chartLocation(raw) {
		return "", false
	}
	if location, _ := url.Parse(raw); location.Scheme != "https" {
		return "", false
	}
	return raw, true
}

func collectCharts(charts map[string]*releaseChart, path string, installed *chart.Chart) {
	meta := installed.Metadata
	if meta == nil || !chartSegment(meta.Name) || len(meta.Version) > 128 {
		return
	}
	if _, err := semver.StrictNewVersion(meta.Version); err != nil {
		return
	}
	charts[path] = &releaseChart{name: meta.Name, version: meta.Version, sources: chartSources(meta.Sources)}

	// Release storage serializes metadata and lock, not Chart.Dependencies().
	// A locked version or an exact bundled dependency pin can corroborate a
	// rendered child chart path; neither supplies a child icon.
	if len(meta.Dependencies) > membershipChartLimit || (installed.Lock != nil && len(installed.Lock.Dependencies) > membershipChartLimit) {
		return
	}
	for _, dep := range meta.Dependencies {
		if dep == nil || !chartSegment(dep.Name) {
			continue
		}
		segment := dep.Name
		if dep.Alias != "" {
			segment = dep.Alias
		}
		if !chartSegment(segment) {
			continue
		}
		var version string
		if installed.Lock != nil {
			for _, pin := range installed.Lock.Dependencies {
				if pin != nil && pin.Name == dep.Name && pin.Repository == dep.Repository {
					if version != "" && version != pin.Version {
						version = ""
						break
					}
					version = pin.Version
				}
			}
		} else {
			version = dep.Version
		}
		if len(version) > 128 {
			continue
		}
		if _, err := semver.StrictNewVersion(version); err != nil {
			continue
		}
		key := path + "/charts/" + segment
		if _, duplicate := charts[key]; duplicate {
			charts[key] = nil
			continue
		}
		dependency := &releaseChart{name: dep.Name, version: version}
		if chartLocation(dep.Repository) {
			dependency.repository = dep.Repository
		}
		charts[key] = dependency
	}
}
