package helmcharts

import (
	"cmp"
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/chartutil"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	maxQuery      = 100
	defaultListed = 100
	maxListed     = 200
	maxVersions   = 1000
)

// Installs are the releases of a connection as somebody holds them now. Known is false when nobody does.
type Installs struct {
	Releases   []helmreleases.Installed
	All, Known bool
}

func (i Installs) state() string {
	switch {
	case !i.Known:
		return "unknown"
	case !i.All:
		return "partial"
	}
	return "known"
}

// of lists the releases with a chart of this name, and counts them by its version.
func (i Installs) of(name string) (releases []any, counts map[string]int64) {
	releases, counts = make([]any, 0), make(map[string]int64)
	for _, r := range i.Releases {
		if r.Chart != name {
			continue
		}
		counts[r.Version]++
		releases = append(releases, map[string]any{"namespace": r.Namespace, "name": r.Name, "version": r.Version, "appVersion": r.App, "revision": int64(r.Revision), "firstDeployed": r.First, "from": map[string]any{"source": r.From.ID, "mark": r.From.Mark}})
	}
	return releases, counts
}

type query struct {
	// kube is the Kubernetes of the cluster, or nothing.
	kube               string
	words              []string
	text               string
	sources            []string
	deprecated, sort   string
	installed, updates bool
	offset, limit      int
}

type match struct {
	source    *searched
	chart     *chart
	rank      int
	installed int
	update    bool
}

type searched struct {
	source
	state   string
	index   *index
	matched int
}

func (s searched) answer() map[string]any {
	out := map[string]any{"id": s.id, "kind": s.kind(), "label": s.label, "host": hostOf(s.address), "mark": s.mark, "chart": s.chart, "state": s.state, "charts": int64(0)}
	if s.index != nil {
		out["charts"], out["fetched"] = int64(len(s.index.charts)), s.index.at.Format(time.RFC3339)
	}
	return out
}

// patience is how long a search waits for the indexes that are being read.
var patience = 250 * time.Millisecond

func waitFor(ctx context.Context, limit time.Duration, all []<-chan struct{}) error {
	end := time.NewTimer(limit)
	defer end.Stop()
	for _, done := range all {
		select {
		case <-done:
		case <-end.C:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// read answers every source with its index, as far as that is read already.
func (m *Module) read(ctx context.Context) ([]searched, error) {
	all, err := m.configured()
	if err != nil {
		return nil, err
	}
	sources := make([]searched, len(all))
	var waits []<-chan struct{}
	for i, s := range all {
		sources[i] = searched{source: s, state: notListed}
		if !s.registry() {
			if _, _, done := m.indexes.now(s.path); done != nil {
				waits = append(waits, done)
			}
		}
	}
	// A small index is read in this time, and a large one is told as reading: the others do not wait for it.
	if err := waitFor(ctx, patience, waits); err != nil {
		return nil, err
	}
	for i, s := range all {
		if !s.registry() {
			sources[i].index, sources[i].state, _ = m.indexes.now(s.path)
		}
	}
	return sources, nil
}

// search looks into every index that is on this machine. It fetches nothing.
func (m *Module) search(ctx context.Context, q query, installs Installs) (map[string]any, error) {
	sources, err := m.read(ctx)
	if err != nil {
		return nil, err
	}
	releases := make(map[string][]inUse, len(installs.Releases))
	for _, r := range installs.Releases {
		c := installed{r.Chart, r.Version, r.App}
		at := slices.IndexFunc(releases[r.Chart], func(known inUse) bool { return known.installed == c })
		if at < 0 {
			at = len(releases[r.Chart])
			releases[r.Chart] = append(releases[r.Chart], inUse{installed: c, homes: m.homes(sources, c)})
		}
		releases[r.Chart][at].count++
	}
	total := 0
	var found []match
	snapshot := ""
	for i := range sources {
		s := &sources[i]
		snapshot += s.id + " " + s.state
		if s.index == nil {
			continue
		}
		snapshot += " " + s.index.mark + "\n"
		total += len(s.index.charts)
		wanted := len(q.sources) == 0 || slices.Contains(q.sources, s.id)
		for j := range s.index.charts {
			c := &s.index.charts[j]
			rank := c.rank(q)
			if rank < 0 || q.deprecated == "no" && c.latest().deprecated || q.deprecated == "only" && !c.latest().deprecated {
				continue
			}
			one := match{source: s, chart: c, rank: rank}
			if versions := releases[c.name]; versions != nil {
				one.installed, one.update = c.installed(versions, q.kube)
			}
			if q.installed && one.installed == 0 || q.updates && !one.update {
				continue
			}
			if s.matched++; wanted {
				found = append(found, one)
			}
		}
	}
	slices.SortFunc(found, q.order)
	page := found[min(q.offset, len(found)):min(q.offset+q.limit, len(found))]
	charts := make([]any, len(page))
	for i, one := range page {
		charts[i] = one.answer()
	}
	told := make([]any, len(sources))
	for i, s := range sources {
		one := s.answer()
		one["matched"] = int64(s.matched)
		told[i] = one
	}
	out := map[string]any{"charts": charts, "matched": int64(len(found)), "total": int64(total), "snapshot": digestOf([]byte(snapshot)), "installs": installs.state(), "sources": told, "hub": m.hub.listed()}
	if q.offset == 0 && len(q.words) == 0 && out["hub"] == true {
		out["wellKnown"] = m.suggested(sources)
	}
	if end := q.offset + len(page); end < len(found) {
		out["next"] = int64(end)
	}
	return out, nil
}

// rank says how well a chart answers a search: the smaller the better, and less than nothing when it does not.
func (c *chart) rank(q query) int {
	named := 0
	for _, word := range q.words {
		switch {
		case strings.Contains(c.lower, word):
			named++
		case !strings.Contains(c.keywords, word) && !strings.Contains(c.about, word):
			return -1
		}
	}
	switch {
	case len(q.words) == 0, c.lower == q.text:
		return 0
	case strings.HasPrefix(c.lower, q.text):
		return 1
	case named == len(q.words):
		return 2
	case strings.Contains(c.keywords, q.text):
		return 3
	}
	return 4
}

func (q query) order(a, b match) int {
	// Of charts with one name the one that is still published comes first.
	byName := func() int {
		return cmp.Or(cmp.Compare(a.chart.name, b.chart.name), cmp.Compare(b.chart.latest().created, a.chart.latest().created), cmp.Compare(a.source.id, b.source.id))
	}
	switch q.sort {
	case "name":
		return byName()
	case "updated":
		return cmp.Or(cmp.Compare(b.chart.latest().created, a.chart.latest().created), byName())
	}
	last := func(m match) int {
		if m.chart.latest().deprecated {
			return 1
		}
		return 0
	}
	return cmp.Or(cmp.Compare(a.rank, b.rank), cmp.Compare(last(a), last(b)), byName())
}

// inUse is a chart that runs in one version, with how many releases have it and how many sources can be theirs.
type inUse struct {
	installed
	count, homes int
}

// homes counts the sources that an installed chart can be from.
func (m *Module) homes(sources []searched, c installed) (count int) {
	for _, s := range sources {
		if versions := m.known(s, c.name); versions != nil && slices.ContainsFunc(versions, c.is) {
			count++
		}
	}
	return count
}

// installed counts the releases with a version that this source lists, and says whether one can take a newer one. With
// two sources that have it nobody knows whose it is, so none of them has an update for it.
func (c *chart) installed(all []inUse, kube string) (count int, update bool) {
	best := slices.IndexFunc(c.versions, func(v version) bool { return helmreleases.Offered(v.text, v.kube, v.deprecated, kube) })
	for _, r := range all {
		if at := slices.IndexFunc(c.versions, r.is); at >= 0 {
			count += r.count
			update = update || r.homes == 1 && best >= 0 && at > best
		}
	}
	return count, update
}

func (m match) answer() map[string]any {
	c, v := m.chart, m.chart.latest()
	kind := "application"
	if c.library {
		kind = "library"
	}
	about := c.description
	if v.deprecated {
		about, _ = givenUp(about) // A mark says it.
	}
	return map[string]any{
		"source": m.source.id, "name": c.name, "version": v.text, "appVersion": v.app, "description": shortened(about), "type": kind,
		"deprecated": v.deprecated, "created": instant(v.created), "versions": int64(len(c.versions)), "installed": int64(m.installed), "update": m.update,
		"icon": c.icon, "sources": manifests.List(c.sources),
	}
}

var givenUpText = regexp.MustCompile(`(?i)^[^\pL\pN]*deprecated\b[^\pL\pN]*`)

// givenUp takes the word off a description that begins with it, which is how many authors say that they gave a chart up.
func givenUp(text string) (rest string, said bool) {
	rest = givenUpText.ReplaceAllString(text, "")
	return rest, rest != text
}

func shortened(text string) string {
	if utf8.RuneCountInString(text) <= maxDescription {
		return text
	}
	return string([]rune(text)[:maxDescription-1]) + "…"
}

func instant(seconds int64) string {
	if seconds == 0 {
		return ""
	}
	return time.Unix(seconds, 0).UTC().Format(time.RFC3339)
}

// fits says whether a chart allows a version of Kubernetes. known is false when nobody read what it asks for.
func fits(asks, cluster string, known bool) string {
	switch {
	case !known:
		return "unknown"
	case asks == "":
		return "unstated"
	case cluster == "":
		return "unknown"
	case chartutil.IsCompatibleRange(asks, cluster):
		return "yes"
	}
	return "no"
}

// versions lists the versions of a chart, the newest first: those of the index, or the tags of the registry.
func (m *Module) versions(ctx context.Context, id, mark, name, cluster string, installs Installs) (map[string]any, error) {
	if !chartName.MatchString(name) {
		return nil, refused("INVALID_INPUT", "name", "This is no name of a chart.")
	}
	s, err := m.sourceOf(id, mark)
	if err != nil {
		return nil, err
	}
	var list []version
	state, partial := ready, false
	var icon string
	var sources []string
	known := s.kind() == "repository"
	var ofHub map[string]any
	switch {
	case s.kind() == hubKind:
		p, err := m.hub.chart(ctx, s, name, "")
		fault := hubFault{}
		switch {
		case errors.As(err, &fault):
			if state = fault.state; state == unreadable {
				state = away
			}
		case err != nil:
			return nil, err
		default:
			list, ofHub, icon, s.address = p.list(), p.facts(), p.icon(), p.Repository.URL
		}
	case known:
		var x *index
		if x, state, err = m.indexes.load(ctx, s.path); err != nil {
			return nil, err
		}
		if state == ready {
			if c := x.find(name); c != nil {
				list, icon, sources = c.versions, c.icon, c.sources
			} else {
				state = notFound
			}
		}
	default:
		found, err := m.tags.of(ctx, s.reference(name))
		if err != nil {
			if state = stateOf(err); state == "" {
				return nil, err
			}
			if own, is := m.itself(ctx, s, name, state); is {
				found, state, s.chart = own, ready, name
			}
		}
		partial = found.partial
		for _, text := range found.Versions {
			list = append(list, version{text: text})
		}
	}
	releases, counts := installs.of(name)
	told := make([]any, 0, min(len(list), maxVersions))
	for _, v := range list[:min(len(list), maxVersions)] {
		one := map[string]any{"version": v.text, "appVersion": v.app, "kubeVersion": v.kube, "fits": fits(v.kube, cluster, known), "created": instant(v.created), "deprecated": v.deprecated, "installed": counts[v.text]}
		if v.stated {
			one["digest"] = "sha256:" + hexOf(v.digest[:])
		}
		told = append(told, one)
	}
	return map[string]any{"hub": ofHub, "address": s.address, "mark": s.mark, "label": s.label, "chart": s.chart, "source": s.id, "icon": icon, "sources": manifests.List(sources), "state": state, "versions": told, "total": int64(len(list)), "partial": partial, "cluster": cluster, "installs": installs.state(), "releases": releases}, nil
}

// knowChart is helm.KnowChart. A test has a list of its own.
var knowChart = helm.KnowChart

// itself looks once at the address of a source whose last part is the name of a chart that is not below it: a person can
// have added the chart itself, and nobody asked it since. Some registries say of what is not there that it is forbidden.
func (m *Module) itself(ctx context.Context, s source, name, state string) (listed, bool) {
	if s.chart != "" || !strings.HasSuffix(s.id, "/"+name) || state != notFound && state != denied && state != needsLogin {
		return listed{}, false
	}
	if !knowChart(ctx, s.id) { // An image has versions too, so these alone say nothing.
		return listed{}, false
	}
	s.chart = name
	found, err := m.tags.of(ctx, s.reference(name))
	return found, err == nil
}

// stateOf says what a registry that listed no tags is, or nothing for an error that is about something else.
func stateOf(err error) string {
	if errors.Is(err, helm.ErrNoTags) {
		return notListed
	}
	if helmsources.NeedsLogin(err) {
		return needsLogin
	}
	switch resource.ErrorCode(err) {
	case "UNAUTHORIZED":
		return denied
	case "NOT_FOUND":
		return notFound
	case "UNAVAILABLE", "TIMEOUT", "UNSUPPORTED":
		return away
	}
	return ""
}

func number(value any, otherwise int) int {
	switch n := value.(type) {
	case int64:
		return int(n)
	case uint64:
		return int(min(n, 1<<31))
	case float64:
		return int(n)
	}
	return otherwise
}
