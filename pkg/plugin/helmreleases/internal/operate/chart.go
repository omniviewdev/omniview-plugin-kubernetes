package operate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Masterminds/semver/v3"
	"helm.sh/helm/v4/pkg/chart/loader/archive"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/chart/v2/loader"
	sorting "helm.sh/helm/v4/pkg/release/v1/util"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Where the chart of an upgrade comes from.
const (
	FromRelease    = "release"
	FromRepository = "repository"
	FromRegistry   = "oci"
	// FromHub is a chart that Artifact Hub names. Its repository becomes a source when the install starts.
	FromHub = "hub"
)

const (
	// Limits of a package once it is unpacked, with every package inside of it. A record holds 1 MiB, compressed.
	maxUnpacked     = 100 << 20
	maxPackageFiles = 20_000

	maxDefinitions      = 100
	maxDefinitionFields = 20
)

// Source names the chart of an upgrade.
type Source struct {
	Kind string
	host.ChartRef
	// Digest is what the package has to be, when a person states it.
	Digest string
}

var (
	repositoryName = regexp.MustCompile(`^[^/\x00-\x20]{1,250}$`)
	hubName        = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,99}$`)
	chartName      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$`)
	versionText    = regexp.MustCompile(`^v?[0-9][0-9A-Za-z.+-]{0,127}$`)
	// A reference has no login, no tag and no digest in it. The first colon can only be that of a port.
	referenceText = regexp.MustCompile(`^oci://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?(/(\*\*\*|[a-z0-9]([a-z0-9._-]*[a-z0-9])?)(~[0-9a-f]{12})?){1,16}$`)
	digestText    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

func (u Upgrade) valid() error {
	s := u.Source
	switch s.Kind {
	case FromRelease:
		return u.printable()
	case FromRepository:
		if !repositoryName.MatchString(s.Repository) || !chartName.MatchString(s.Chart) {
			return invalid("source", "Name a configured repository and a chart of it.")
		}
	case FromHub:
		if !hubName.MatchString(s.Repository) || !chartName.MatchString(s.Chart) {
			return invalid("source", "Name a repository of Artifact Hub and a chart of it.")
		}
	case FromRegistry:
		if !referenceText.MatchString(s.Reference) {
			return invalid("reference", "Write the chart as oci://host/path/chart, without a login, a tag or a digest.")
		}
	default:
		return invalid("source", "Choose where the chart comes from: the release, a repository or a registry.")
	}
	if !versionText.MatchString(s.Version) {
		return invalid("version", "Name one version. A range, or the latest one, can be another chart the next time.")
	}
	if s.Digest != "" && !digestText.MatchString(s.Digest) {
		return invalid("digest", "Write the digest as sha256: and 64 digits.")
	}
	return u.printable()
}

const maxValuesText = 1 << 20

func (u Upgrade) printable() error {
	if len(u.Values) > maxValuesText {
		return invalid("values", "The values have more than 1 MiB.")
	}
	if strings.Contains(u.Values, manifests.HiddenText) || strings.Contains(u.Values, "<hidden name ") {
		return invalid("values", "The values hold <hidden>, which stands for a value that is not shown. Leave it out, and the release keeps its own.")
	}
	return nil
}

// chartFacts is what may be told of a chart, and what is known of where it comes from.
type chartFacts struct {
	source, origin, address           string
	digest, manifestDigest, signature string
	// keep is the repository to keep when the plan starts: its name and its address.
	keep, home string
	// asked is how a person chose it. A chart of the release itself was not chosen.
	asked host.ChartRef
	from  identityOfChart
	described
}

// described is what a chart says of itself.
type described struct {
	Name, Version, AppVersion, KubeVersion string
	Deprecated                             bool
	Dependencies                           []dependency
	// Icon and Sources are as the chart declares them. A page is told what the host lets through (host.Facts).
	Icon    string
	Sources []string
}

// look is what decides how a page shows the chart, also when no record of the release is left.
func (d described) look() map[string]any {
	return map[string]any{"name": d.Name, "icon": d.Icon, "sources": manifests.List(d.Sources)}
}

type identityOfChart struct{ name, version, appVersion string }

type dependency struct {
	Name, Version     string
	Enabled, Included bool
}

func (d described) title() string { return d.Name + " " + d.Version }

func (f chartFacts) answer() map[string]any {
	parts := make([]any, len(f.Dependencies))
	for i, d := range f.Dependencies {
		parts[i] = map[string]any{"name": d.Name, "version": d.Version, "enabled": d.Enabled, "included": d.Included}
	}
	return map[string]any{
		"source": f.source, "origin": f.origin, "address": f.address, "name": f.Name, "version": f.Version, "appVersion": f.AppVersion, "kubeVersion": f.KubeVersion,
		"deprecated": f.Deprecated, "digest": f.digest, "manifestDigest": f.manifestDigest, "signature": f.signature,
		"from": map[string]any{"name": f.from.name, "version": f.from.version, "appVersion": f.from.appVersion}, "dependencies": parts,
	}
}

func nameOf(c *chart.Chart) identityOfChart {
	return identityOfChart{manifests.Clip(c.Metadata.Name, manifests.MaxText), manifests.Clip(c.Metadata.Version, manifests.MaxText), manifests.Clip(c.Metadata.AppVersion, manifests.MaxText)}
}

func older(version, than string) bool {
	a, err := semver.NewVersion(version)
	b, other := semver.NewVersion(than)
	return err == nil && other == nil && a.LessThan(b)
}

const (
	unsigned    = "unsigned"
	notVerified = "notVerified"
	notChecked  = "notChecked"
)

// fetch answers the package of the upgrade, and whether the plan can go on with it. The chart that a release has stored
// needs none.
func (w *work) fetch() ([]byte, bool, error) {
	u := w.upgrade
	facts := &u.chart
	if facts.source, facts.signature = u.Source.Kind, notChecked; w.base != nil {
		facts.from = nameOf(w.base.Chart)
	}
	if u.Source.Kind == FromRelease {
		return nil, true, nil
	}
	asked := u.Source.ChartRef
	asked.Hub, asked.Digest = u.Source.Kind == FromHub, u.Source.Digest
	facts.asked = asked
	found, err := u.charts.Chart(w.ctx, asked)
	if err != nil {
		return nil, false, err
	}
	if asked.Hub {
		facts.keep, facts.home = asked.Repository, found.Repository
	}
	sum := sha256.Sum256(found.Data)
	facts.digest, facts.manifestDigest, facts.origin, facts.address, facts.signature = "sha256:"+hex.EncodeToString(sum[:]), found.ManifestDigest, manifests.Clip(found.Origin, manifests.MaxText), manifests.Clip(found.Address, 2048), found.Signature
	same := check{id: "digest", state: pass, blocks: true, text: "The package has the digest that its source states."}
	switch {
	case found.Digest != "" && found.Digest != facts.digest:
		same.state, same.text = fail, "The package is not the one that its source states: the digest differs. It can be damaged or replaced. Nothing of it was used."
	case u.Source.Digest != "" && u.Source.Digest != facts.digest && u.Source.Digest != facts.manifestDigest:
		same.state, same.text = fail, "The package does not have the digest that was asked for. Nothing of it was used."
	case found.Digest == "" && u.Source.Digest == "":
		same.state, same.text = unknown, "The source states no digest, so nobody can tell whether the package came over whole."
	case found.Digest == "":
		same.text = "The package has the digest that was asked for."
	}
	if w.say(same); same.state == fail {
		return nil, false, nil
	}
	signed := check{id: "signature", state: unknown}
	switch facts.signature {
	case unsigned:
		signed.text = "The source has no provenance file of Helm for this package. Nobody can say who made it."
	case notVerified:
		signed.text = "The source has a provenance file for this package, and Omniview did not verify its signature."
	default:
		facts.signature, signed.text = notChecked, "Omniview did not check whether this package is signed."
	}
	w.say(signed)
	return found.Data, true, nil
}

// unpack answers the chart of the upgrade, or nothing when a check of it blocks.
func (m *maker) unpack() *chart.Chart {
	opened := check{id: "chart", state: pass, text: "The package was opened."}
	refuse := func(text string) *chart.Chart {
		opened.state, opened.text = fail, text
		m.say(opened)
		return nil
	}
	if m.Source.Kind == FromRelease {
		next, err := copied(m.Base.Chart)
		if err != nil {
			return refuse("The chart that is stored in the release cannot be read.")
		}
		m.Chart = describe(next)
		if lacksParts(m.Base) {
			return refuse("This chart has subcharts, and Helm does not store them with the release. Choose " + m.Chart.title() + " from the repository or registry that it came from.")
		}
		opened.text = "The chart is the one that is stored in revision " + strconv.Itoa(m.Base.Revision) + "."
		m.say(opened)
		return next
	}
	next, problem := load(m.Package)
	if problem != "" {
		return refuse(problem)
	}
	m.Package = nil
	m.Chart = describe(next)
	switch {
	case next.Metadata.Type == "library":
		return refuse("The chart is a library for other charts. It cannot be installed.")
	case next.Name() != m.Source.name(), strings.TrimPrefix(next.Metadata.Version, "v") != strings.TrimPrefix(m.Source.Version, "v"):
		return refuse("The package says that it is " + m.Chart.title() + ", which is not what was asked for.")
	}
	m.say(opened)
	parts := check{id: "dependencies", state: pass, text: "The chart has no dependencies."}
	if len(m.Chart.Dependencies) != 0 {
		parts.text = "The package has every subchart that it names."
	}
	var missing []string
	for _, d := range m.Chart.Dependencies {
		if !d.Included {
			missing = append(missing, d.Name)
		}
	}
	if len(missing) != 0 {
		parts.state, parts.text = fail, "The package lacks "+list(missing)+", which it names as a dependency."
	}
	if m.say(parts); parts.state == fail {
		return nil
	}
	return next
}

// name is that of the chart that was asked for. In a registry it is the end of the reference.
func (s Source) name() string {
	if s.Kind == FromRepository || s.Kind == FromHub {
		return s.Chart
	}
	name, _, _ := strings.Cut(path.Base(s.Reference), "~") // What names a masked source is no part of it.
	return name
}

func describe(c *chart.Chart) described {
	m, of := c.Metadata, nameOf(c)
	out := described{Name: of.name, Version: of.version, AppVersion: of.appVersion, KubeVersion: manifests.Clip(m.KubeVersion, 80), Deprecated: m.Deprecated, Icon: m.Icon, Sources: m.Sources}
	for _, d := range m.Dependencies {
		if d == nil || len(out.Dependencies) == maxDefinitions {
			continue
		}
		included := slices.ContainsFunc(c.Dependencies(), func(c *chart.Chart) bool { return c.Name() == d.Name })
		name := d.Name
		if d.Alias != "" {
			name = d.Alias
		}
		out.Dependencies = append(out.Dependencies, dependency{Name: manifests.Clip(name, manifests.MaxText), Version: manifests.Clip(d.Version, 80), Included: included})
	}
	return out
}

// lacksParts says that a stored chart had subcharts. Helm leaves them out of the record, and also the names of the
// ones that were off, but the lock names all. One that no file names shows in what it rendered.
func lacksParts(r formerRevision) bool {
	c, parts := r.Chart, r.Chart.Name()+"/charts/"
	return len(c.Metadata.Dependencies) != 0 || c.Lock != nil && len(c.Lock.Dependencies) != 0 || strings.Contains("\n"+r.Manifest, "\n# Source: "+parts) ||
		slices.ContainsFunc(r.Hooks, func(path string) bool { return strings.HasPrefix(path, parts) })
}

// load opens a package in memory. Helm refuses paths out of it, and one budget counts it and every package in it.
func load(data []byte) (made *chart.Chart, problem string) {
	defer func() {
		if recover() != nil {
			made, problem = nil, "The package is damaged."
		}
	}()
	budget := archive.NewBudgetedReader(maxUnpacked, maxPackageFiles)
	files, err := archive.LoadArchiveFilesWithBudget(bytes.NewReader(data), budget)
	if err == nil {
		if made, err = loader.LoadFilesWithBudget(files, budget); err == nil {
			return made, ""
		}
	}
	text := err.Error()
	switch {
	case strings.Contains(text, "illegally"), strings.Contains(text, "not in base directory"):
		return nil, "The package has files that would lie outside of it. It is not safe."
	case strings.Contains(text, "exceed"), strings.Contains(text, "larger than"), strings.Contains(text, "more than"), strings.Contains(text, "maximum"):
		return nil, "The package is larger than Omniview unpacks: " + strconv.Itoa(maxUnpacked>>20) + " MiB, " + strconv.Itoa(maxPackageFiles) + " files, or charts in charts at most " + strconv.Itoa(archive.MaxChartDependencyDepth) + " deep."
	}
	return nil, "The package is damaged, or it is no chart."
}

// crd is a definition in the crds folder of a chart. Helm makes it with an install, and never looks at it again.
type crd struct {
	name, state      string
	changed          bool
	versions, served []string
	fields           manifests.ThreeList
	stated           map[string]any
	// action is what an install does with it.
	action string
}

const differs = "differs"

func (c *crd) answer() map[string]any {
	out := map[string]any{
		"name": c.name, "state": c.state, "versions": manifests.List(c.versions), "servedVersions": manifests.List(c.served),
		"fields": c.fields.List(), "moreFields": int64(c.fields.More),
	}
	if c.action == "" {
		out["changedInChart"] = c.changed
	} else {
		out["action"] = c.action
	}
	return out
}

func definitionsOf(c *chart.Chart) []*crd {
	var out []*crd
	for _, file := range c.CRDObjects() {
		var parser manifests.Parser
		docs := sorting.SplitManifests(string(file.File.Data))
		names := make([]string, 0, len(docs))
		for name := range docs {
			names = append(names, name)
		}
		slices.Sort(names)
		for _, name := range names {
			entries, _, _ := parser.Read([]byte(docs[name]))
			for _, e := range entries {
				// Two subcharts can bring the same one. Helm makes the first.
				if e.Kind == definition && len(out) < maxDefinitions && !slices.ContainsFunc(out, func(c *crd) bool { return c.name == e.Name }) {
					out = append(out, &crd{name: manifests.Clip(e.Name, 253), stated: e.Fields, versions: versionsOf(e.Fields)})
				}
			}
		}
	}
	return out
}

func versionsOf(fields map[string]any) []string {
	spec, _ := fields["spec"].(map[string]any)
	all, _ := spec["versions"].([]any)
	var out []string
	for _, v := range all {
		version, _ := v.(map[string]any)
		if name, _ := version["name"].(string); name != "" && manifests.Tellable(name) && len(out) < maxDefinitionFields {
			out = append(out, name)
		}
	}
	return out
}

// definition reads one definition as the cluster has it.
func (g *getter) definition(ctx context.Context, name string) ([]byte, error) {
	found, err := g.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	return found.RESTClient().Get().AbsPath("/apis/apiextensions.k8s.io/v1/customresourcedefinitions", name).Do(ctx).Raw()
}

// definitions compares the definitions of the chart with those of the cluster.
func (w *work) definitions(of []madeDefinition) {
	found := make([]*crd, len(of))
	for i, d := range of {
		found[i] = &crd{name: d.Name, changed: d.Changed, versions: d.Versions}
	}
	w.upgrade.crds = found
	left := maxPlanFields
	lives := make([]map[string]any, len(found))
	if each(w.ctx, len(found), func(i int) {
		c := found[i]
		c.state = unknown
		body, err := w.reads.definition(w.ctx, c.name)
		if apierrors.IsNotFound(err) {
			c.state = "missing"
		} else if err == nil {
			if lives[i], err = numbers(body); err != nil {
				lives[i] = nil
			}
		}
	}) != nil {
		return
	}
	for i, c := range found {
		c.fields = manifests.NewThreeList(maxDefinitionFields, &left)
		stated, err := numbers(of[i].Stated)
		if err != nil {
			continue
		}
		if lives[i] == nil {
			if w.op == installs {
				c.stated = stated
			}
			continue
		}
		c.served = versionsOf(lives[i])
		is := manifests.Own(lives[i])
		will, _ := guess(is, nil, manifests.Own(stated)).(map[string]any)
		if c.state = same; !equal(is, will) {
			c.state = differs
			manifests.Masker{}.CompareThree(&c.fields, manifests.Object{APIVersion: "apiextensions.k8s.io/v1", Kind: definition, Name: c.name}, nil, is, will)
		}
	}
}
