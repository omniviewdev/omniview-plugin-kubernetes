package operate

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"text/template"
	"time"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/chart/common"
	"helm.sh/helm/v4/pkg/chart/common/util"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	chartutil "helm.sh/helm/v4/pkg/chart/v2/util"
	"helm.sh/helm/v4/pkg/engine"
	"helm.sh/helm/v4/pkg/kube"
	releases "helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	sorting "helm.sh/helm/v4/pkg/release/v1/util"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	masking "github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Upgrade is what a person asks an upgrade for.
type Upgrade struct {
	Source Source
	// Values is the text that was typed.
	Values string
	// Emptied are the places of a copy that a person left empty, and where the first release has a value.
	Emptied [][]string
}

// upgrade is what only the planning of an upgrade has.
type upgrade struct {
	Upgrade
	// asked is what the digest of the plan has of it.
	asked    []any
	charts   host.Charts
	chart    chartFacts
	files    map[string]string // what the templates gave, by their path
	caps     *common.Capabilities
	values   valuesTold
	size     int // of what the separate process answered
	crds     []*crd
	unsteady map[string]bool // ids of the objects that render differently each time
	renamed  map[string]bool // ids of those that get another name each time
	lookups  int
	// elsewhere is every Secret that the templates read, and then what they read in other namespaces.
	elsewhere []string
	secrets   int
	clock     bool
	undo      map[string]any
}

func (u *upgrade) sentence() string {
	from, to := u.chart.from, u.chart
	switch {
	case to.Name == "":
		return "Upgrades " + from.name
	case to.source == FromRelease:
		return "Changes the values of " + to.title()
	case from.name != to.Name:
		return "Replaces " + from.name + " by " + to.title()
	}
	return "Upgrades " + to.Name + " to " + to.Version
}

// PlanUpgrade answers what an upgrade would do, and changes nothing. The chart is fetched and rendered here, and never
// again.
func (o *Operations) PlanUpgrade(ctx context.Context, from host.Connection, key Key, options Options, asked Upgrade) (map[string]any, error) {
	if err := asked.valid(); err != nil {
		return nil, err
	}
	return o.plan(ctx, from, &work{key: key, op: upgrades, Options: options, made: o.Run(key), upgrade: &upgrade{Upgrade: asked, asked: []any{asked}, charts: from}})
}

// start says whether there is a revision to upgrade from.
func (w *work) start() {
	revision := strconv.Itoa(w.baseMark.revision)
	base := check{id: "base", state: pass, blocks: true, text: "The upgrade starts from revision " + revision + "."}
	switch status := w.headMark.status; {
	case w.base == nil:
		base.state, base.text = fail, "The record of revision "+revision+", which the upgrade starts from, cannot be read."
	case w.deployedMark.name == "" && status != releases.StatusFailed.String() && status != releases.StatusSuperseded.String():
		if pending(status) {
			break // The check before says so.
		}
		base.state, base.text = fail, "The newest revision is "+manifests.Clip(status, 40)+", and none is deployed. There is nothing to upgrade."
		w.base = nil
	}
	w.say(base)
	if w.OnFailure != RollBack {
		return
	}
	back := check{id: "rollback", state: pass, blocks: true, text: "Revision " + revision + " is deployed, and can be gone back to when the upgrade fails."}
	if w.deployed == nil {
		back.state, back.text = fail, "No deployed revision can be read, so there is none to go back to when the upgrade fails."
	}
	w.say(back)
}

// rendered is what an upgrade stores and applies.
type rendered struct {
	release *release.Release
	files   map[string]string
	caps    *common.Capabilities
}

// compose makes the new revision: it fetches the chart, and has it opened, merged with the values and rendered in a
// process of its own. When a check of it blocks, there is none.
func (w *work) compose() error {
	u := w.upgrade
	data, ok, err := w.fetch()
	if err != nil || !ok {
		return err
	}
	if u.caps, err = w.capabilities(); err != nil {
		return err
	}
	do := &task{
		Package: data, Source: u.Source, Values: u.Values, Emptied: u.Emptied, Strategy: w.Strategy, Caps: u.caps,
		Name: w.key.Name, Namespace: w.key.Namespace, Next: w.headMark.revision + 1,
	}
	if w.op == installs {
		do.Install, do.SkipCRDs, do.Strategy = true, w.fresh.SkipDefinitions, Reset
	} else {
		do.Base = formerRevision{Revision: w.baseMark.revision, Chart: w.base.Chart, Config: w.base.Config, Manifest: w.base.Manifest}
		for _, h := range w.base.Hooks {
			do.Base.Hooks = append(do.Base.Hooks, h.Path)
		}
	}
	out, err := w.confine(do)
	if err != nil || out == nil {
		return err
	}
	u.unsteady, u.renamed, u.clock, u.lookups = out.Unsteady, out.Renamed, out.Clock, out.Lookups
	w.learn(progress{Checks: out.Checks, Chart: out.Chart, Values: out.Values})
	if out.Next == nil {
		return nil
	}
	next := &release.Release{
		Name: w.key.Name, Namespace: w.key.Namespace, Version: w.headMark.revision + 1, Chart: out.Next.Chart, Config: out.Next.Config, Manifest: out.Next.Manifest, Hooks: out.Next.Hooks,
		ApplyMethod: string(release.ApplyMethodClientSideApply),
		Info:        &release.Info{LastDeployed: time.Now(), Status: w.op.pending, Description: "Preparing upgrade", Notes: out.Next.Notes},
	}
	if w.op == installs {
		next.Info.FirstDeployed, next.Info.Description, w.fresh.notes = next.Info.LastDeployed, "Initial install underway", out.NotesTold
	} else {
		next.Info.FirstDeployed = w.base.Info.FirstDeployed
		if w.head.ApplyMethod == string(release.ApplyMethodServerSideApply) {
			next.ApplyMethod = w.head.ApplyMethod
		}
	}
	if err := w.fits(next); err != nil {
		return err
	}
	u.files = out.Next.Files
	w.definitions(out.Definitions)
	w.target = next
	return nil
}

func (w *work) capabilities() (*common.Capabilities, error) {
	found, err := w.reads.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	version, err := found.ServerVersion()
	if err != nil {
		return nil, err
	}
	served, err := action.GetVersionSet(found)
	if err != nil {
		return nil, err
	}
	slices.Sort(served) // Helm answers them in another order each time, and a template can see it.
	return &common.Capabilities{
		APIVersions: served, HelmVersion: common.DefaultCapabilities.HelmVersion,
		KubeVersion: common.KubeVersion{Version: version.GitVersion, Major: version.Major, Minor: version.Minor},
	}, nil
}

func (m *maker) fitsCluster(made *chart.Chart) bool {
	version := m.Caps.KubeVersion.String()
	asks := manifests.Clip(made.Metadata.KubeVersion, 80)
	state := check{id: "kubeVersion", state: pass, blocks: true, text: "The chart allows Kubernetes " + version + "."}
	switch {
	case asks == "":
		state.text = "The chart does not say which versions of Kubernetes it is for."
	case !chartutil.IsCompatibleRange(made.Metadata.KubeVersion, version):
		state.state, state.text = fail, "The chart asks for Kubernetes "+asks+", and this cluster has "+version+"."
	}
	m.say(state)
	return state.state == pass
}

// otherTime is a year, a month, a day, an hour, a minute and a second: a date in any format is another one.
const otherTime = (365+31+1)*24*time.Hour + time.Hour + time.Minute + time.Second

// maxRendered is more than a record can hold of a manifest that nobody could compress.
const maxRendered = 16 << 20

// render makes the new revision. The second rendering only shows what differs from one to the next, and nothing of it
// is kept.
func (m *maker) render(made *chart.Chart, config map[string]any, values common.Values) bool {
	state := check{id: "render", state: pass}
	files, err := m.templates(made, values)
	if err == nil && manyMarks(files) {
		m.say(check{id: "limits", state: fail, text: objectsTooLarge})
		return false
	}
	var hooks []*release.Hook
	var manifest, notes string
	if err == nil {
		notes = files[path.Join(made.Name(), "templates", notesFile)]
		hooks, manifest, err = sorted(files)
	}
	if err != nil {
		if state.state, state.text = fail, whereRendered(err); m.refused != "" {
			state.text = "A template looked something up in the cluster. " + m.refused
		}
		m.say(state)
		return false
	}
	next := &madeRevision{Chart: made, Config: config, Manifest: manifest, Hooks: hooks, Notes: notes, Files: files}
	if text := tooLarge(next); text != "" {
		m.say(check{id: "limits", state: fail, text: text})
		return false
	}
	// The second time is another day, so that a template which uses the clock differs as well.
	m.later = otherTime
	again, err := m.templates(made, values)
	if m.later = 0; err != nil { // Such as a chart that refuses to be used after a date.
		again, err = m.templates(made, values)
	}
	if err == nil {
		if others, text, err := sorted(again); err == nil {
			m.Unsteady, m.Renamed = differing(hooks, manifest, others, text)
		}
	}
	_, entries := idsOf(manifest, m.Namespace)
	state.text = "The templates gave " + count(len(entries), "object") + " and " + count(len(hooks), "hook") + "."
	m.say(state)
	m.made.Next = next
	return true
}

const notesFile = "NOTES.txt"

// templates renders a chart once.
func (m *maker) templates(made *chart.Chart, values common.Values) (files map[string]string, err error) {
	defer func() {
		if recover() != nil {
			files, err = nil, errRender
		}
	}()
	renderer := engine.Engine{CustomTemplateFuncs: template.FuncMap{"lookup": m.lookup, "now": func() time.Time { m.Clock = true; return time.Now().Add(m.later) }}}
	if files, err = renderer.RenderWithContext(context.Background(), made, values); err != nil {
		return nil, err
	}
	size := 0
	for name, text := range files {
		if size += len(text); strings.TrimSpace(text) == "" {
			delete(files, name)
		}
	}
	if size > maxRendered {
		return nil, errTooMuch
	}
	return files, nil
}

var (
	errRender  = errors.New("the templates failed")
	errTooMuch = errors.New("the templates gave more than a release can hold")
)

// sorted answers the hooks and the manifest that Helm makes of rendered templates, to the byte. A run compares with
// what Helm itself makes of them, and stores nothing when they differ.
func sorted(files map[string]string) ([]*release.Hook, string, error) {
	files = maps.Clone(files)
	maps.DeleteFunc(files, func(name, _ string) bool { return strings.HasSuffix(name, notesFile) })
	hooks, objects, err := sorting.SortManifests(files, nil, sorting.InstallOrder)
	if err != nil {
		return nil, "", err
	}
	var out strings.Builder
	for _, m := range objects {
		fmt.Fprintf(&out, "---\n# Source: %s\n%s\n", m.Name, m.Content)
	}
	return hooks, out.String(), nil
}

// basis is what a plan was made of: the records, the chart, the values, what is live, and what the templates make of it.
// What they draw anew for each plan is left out, so that two plans of one change are the same. So is what a person chose
// or accepted for it: a choice that changes nothing else is no news to them.
func (w *work) basis(objects, hooks []any) []any {
	var unsteady map[string]bool
	parts := []any{w.key, w.store.kind, w.headMark.revision, w.headMark.status, w.headMark.uid, w.deployedMark.revision, w.baseMark.revision, w.To, len(w.stored)}
	if u := w.upgrade; u != nil {
		unsteady = u.unsteady
		parts = append(parts, u.asked, u.chart.digest)
		for _, c := range u.crds {
			parts = append(parts, c.name, c.state)
		}
	}
	if w.head != nil {
		body, _ := content(w.head)
		parts = append(parts, string(body))
	}
	for i, it := range w.objects {
		if !unsteady[it.id] {
			parts = append(parts, objects[i], it.live, it.who.uid)
		} else if it.exists {
			parts = append(parts, it.id, it.live, it.who.uid)
		}
	}
	for i, h := range w.hooks {
		if !unsteady[h.id] {
			parts = append(parts, hooks[i])
		}
	}
	for _, c := range w.checks {
		if !c.live {
			parts = append(parts, c.id, cmp.Or(c.about, c.state), c.needs)
		}
	}
	if w.target == nil {
		return parts
	}
	manifest := []string{w.target.Manifest}
	for _, h := range w.target.Hooks {
		manifest = append(manifest, h.Manifest)
	}
	for _, text := range manifest {
		_, entries := idsOf(text, "")
		for _, e := range entries {
			if !unsteady[e.ID()] {
				parts = append(parts, e.ID(), e.Body)
			}
		}
	}
	return parts
}

// differing answers the ids of what two renderings of the same templates disagree on, and which of them only the first has.
func differing(hooks []*release.Hook, manifest string, others []*release.Hook, again string) (unsteady, renamed map[string]bool) {
	bodies := func(hooks []*release.Hook, manifest string) map[string]manifests.Digest {
		out := make(map[string]manifests.Digest)
		_, entries := idsOf(manifest, "")
		for _, h := range hooks {
			_, found := idsOf(h.Manifest, "")
			entries = append(entries, found...)
		}
		for _, e := range entries {
			out[e.ID()] = e.Body
		}
		return out
	}
	unsteady, renamed = make(map[string]bool), make(map[string]bool)
	one, two := bodies(hooks, manifest), bodies(others, again)
	for id, body := range one {
		if other, ok := two[id]; !ok || other != body {
			unsteady[id] = true
			if !ok {
				renamed[id] = true
			}
		}
	}
	return unsteady, renamed
}

var renderedAt = regexp.MustCompile(`\(([A-Za-z0-9][A-Za-z0-9._/-]{0,250}\.[a-z]+(?::[0-9]+){0,2})\)|^([A-Za-z0-9][A-Za-z0-9._/-]{0,250}\.[a-z]+:[0-9]+(?::[0-9]+)?)|YAML parse error on ([A-Za-z0-9][A-Za-z0-9._/-]{0,250})`)

// whereRendered says at which place the templates failed. The message can quote a value, so it is not told.
func whereRendered(err error) string {
	if errors.Is(err, errTooMuch) {
		return "The templates give more than " + strconv.Itoa(maxRendered>>20) + " MiB."
	}
	text := err.Error()
	what := "A template failed"
	if strings.Contains(text, "YAML parse error") {
		what = "A template does not give valid YAML"
	} else if strings.HasPrefix(text, "execution error at") {
		what = "The chart refuses these values"
	}
	if at := renderedAt.FindStringSubmatch(text); at != nil {
		if name := at[1] + at[2] + at[3]; manifests.Tellable(strings.NewReplacer(":", ".").Replace(name)) {
			return what + " at " + name + ". Its message can hold a value, so it is not shown. The Helm client shows it with a dry run."
		}
	}
	return what + ". Its message can hold a value, so it is not shown. The Helm client shows it with a dry run."
}

// stand answers a chart whose templates answer the texts of the plan, because Helm renders templates itself.
func (r *rendered) stand(config *action.Configuration) *chart.Chart {
	config.Capabilities = r.caps
	config.CustomTemplateFuncs = template.FuncMap{"reviewed": func(name string) string { return r.files[name] }}
	reviewed := &chart.Chart{Metadata: &chart.Metadata{APIVersion: chart.APIVersionV2, Name: r.release.Chart.Name(), Version: r.release.Chart.Metadata.Version}}
	for name := range r.files {
		if inner, ok := strings.CutPrefix(name, reviewed.Name()+"/"); ok && !strings.HasSuffix(name, notesFile) {
			reviewed.Templates = append(reviewed.Templates, &common.File{Name: inner, Data: []byte("{{ reviewed .Template.Name }}")})
		}
	}
	return reviewed
}

// upgrade has Helm store and apply what was rendered for the plan.
func (r *rendered) upgrade(config *action.Configuration, p *plan) error {
	reviewed := r.stand(config)
	change := action.NewUpgrade(config)
	change.Namespace = p.key.Namespace
	change.ResetValues = true // The values are in the texts already.
	change.Timeout = p.options.Timeout
	change.WaitStrategy = kube.StatusWatcherStrategy
	change.WaitForJobs = true
	change.TakeOwnership = p.adopts
	_, err := change.Run(p.key.Name, reviewed, map[string]any{})
	return err
}

// complete gives the record that Helm is about to store what only the plan knows of it. What it applies is compared
// with the plan afterwards.
func (r *rendered) complete(given *release.Release) {
	given.Chart, given.Config, given.Info.Notes = r.release.Chart, r.release.Config, r.release.Info.Notes
}

// upgradeAnswer adds what only the plan of an upgrade has.
func (w *work) upgradeAnswer(p *plan, answer map[string]any) {
	u := w.upgrade
	p.chart = u.chart
	if w.target != nil {
		p.next, p.size = &rendered{release: w.target, files: u.files, caps: u.caps}, u.size
	}
	crds := make([]any, len(u.crds))
	for i, c := range u.crds {
		crds[i] = c.answer()
	}
	answer["base"], answer["chart"], answer["values"], answer["crds"] = revisionAnswer(w.baseMark, w.base), u.chart.answer(), u.values.answer(w.Strategy), crds
	answer["rollback"] = nil
	if u.undo != nil {
		answer["rollback"] = u.undo
	}
}

func (w *work) upgradeInput(p *plan) {
	p.input["chart"] = p.chart.title()
	if p.chart.origin != "" {
		p.input["source"] = p.chart.origin
	}
	if p.chart.digest != "" {
		p.input["package"] = p.chart.digest
	}
}

const (
	maxText  = 16 << 10
	maxTexts = 512 << 10
)

// texts adds the masked text of what no cluster and no revision has yet: the hooks and the objects that are new.
func (w *work) texts(objects, hooks []any) {
	if w.target == nil {
		return
	}
	var documents []string
	var to []map[string]any
	byID := make(map[string]map[string]any)
	for i, o := range w.objects {
		if o.action == create {
			byID[o.id] = objects[i].(map[string]any)
		}
	}
	manifests.Split(w.target.Manifest, func(document []byte) {
		var parser manifests.Parser
		found, _, _ := parser.Read(document)
		var of map[string]any
		if len(found) == 1 {
			of = byID[found[0].ID()]
		}
		documents, to = append(documents, string(document)), append(to, of) // All of them: one that cannot be judged hides the values of all.
	})
	for i, h := range w.hooks {
		documents, to = append(documents, h.manifest), append(to, hooks[i].(map[string]any))
	}
	left := maxTexts
	for i, text := range masking.RedactManifests(documents...) {
		if to[i] == nil {
			continue
		}
		if left < maxText {
			break
		}
		text = manifests.Clip(text, maxText)
		left -= len(text)
		to[i]["text"] = text
	}
}

// beside says what a person should know of an upgrade beside what it does to the objects.
func (w *work) beside() error {
	u := w.upgrade
	warn := func(id, text, detail string, objects ...string) {
		w.warnings = append(w.warnings, warning{id, text, detail, objects})
	}
	if from, to := u.chart.from, u.chart; from.name != to.Name {
		warn("otherChart", "The chart "+to.Name+" replaces "+from.name, "It is another chart. What only the former one has is deleted.")
	} else if older(to.Version, from.version) {
		warn("downgrade", "Goes back from "+from.version+" to "+to.Version, "A chart is seldom made to go back to an older version. A rollback goes back to a revision as it was.")
	}
	if u.chart.Deprecated {
		warn("deprecated", "The chart is marked as deprecated", "Its makers do not maintain it any more.")
	}
	if w.deployedMark.name == "" {
		warn("notDeployed", "Starts from a revision that is not deployed", "Revision "+strconv.Itoa(w.baseMark.revision)+" is "+manifests.Clip(w.baseMark.status, 40)+". What it left half done is not known.")
	}
	var missing, others []string
	for _, c := range u.crds {
		switch c.state {
		case "missing":
			missing = append(missing, c.name)
		case differs:
			others = append(others, c.name)
		}
	}
	if len(missing)+len(others) != 0 {
		var parts []string
		if len(missing) != 0 {
			parts = append(parts, list(missing)+" missing in the cluster")
		}
		if len(others) != 0 {
			parts = append(parts, list(others)+" other than in the chart")
		}
		warn("crds", "Helm does not upgrade the definitions of the chart", "Definitions: "+strings.Join(parts, "; ")+". Apply them yourself before the upgrade, if the chart needs them.")
	}
	w.warnOfRendering(warn)
	u.values.warn(warn)
	return w.leftBehind(warn)
}

func (w *work) warnOfRendering(warn func(id, text, detail string, objects ...string)) {
	u := w.upgrade
	if len(u.elsewhere) != 0 {
		text := "Reads other namespaces while rendering"
		if u.secrets != 0 {
			text = "Reads Secrets while rendering"
		}
		warn("reads", text, strings.Join(u.elsewhere, ", ")+". A chart can copy what it reads into its own objects.")
	}
	if len(u.unsteady) != 0 || u.lookups != 0 || u.clock {
		var parts []string
		if n := len(u.unsteady); n == 1 {
			parts = append(parts, "1 object renders differently each time.")
		} else if n != 0 {
			parts = append(parts, count(n, "object")+" render differently each time.")
		}
		if u.lookups != 0 {
			parts = append(parts, "The templates looked something up in the cluster.")
		}
		if u.clock {
			parts = append(parts, "The templates used the time.")
		}
		warn("renders", "The templates do not always give the same", strings.Join(parts, " ")+" What this plan shows is what is applied.", slices.Sorted(maps.Keys(u.unsteady))...)
	}
}

// leftBehind looks for what a newer revision that failed has made. Helm compares with the deployed one, so it never
// deletes that.
func (w *work) leftBehind(warn func(id, text, detail string, objects ...string)) error {
	if w.baseMark.revision == w.headMark.revision {
		return nil
	}
	known := make(map[string]bool)
	for _, o := range w.objects {
		known[o.place()] = true
		if o.who.uid != "" {
			known[o.who.uid] = true // It can be served by another group as well.
		}
	}
	for at := range w.moved {
		known[at] = true
	}
	var left []*object
	looked := 0
	for _, m := range w.stored {
		if m.revision <= w.baseMark.revision || looked == maxHookRevisions {
			break
		}
		looked++
		r := w.head
		if m.revision != w.headMark.revision {
			var err error
			if r, err = w.store.read(w.ctx, m); err != nil {
				continue
			}
		}
		infos, err := build(w.dry.client, r.Manifest, false)
		if err != nil {
			continue
		}
		found, _ := idsOf(r.Manifest, w.key.Namespace)
		for _, info := range infos {
			if known[placeOf(info)] || len(left) == maxNotUndone {
				continue
			}
			known[placeOf(info)] = true
			live, err := read(info)
			if err != nil {
				continue
			}
			if notOwn(live, w.key) == "" && !known[identityOf(live).uid] {
				left = append(left, &object{Object: objectOf(info), id: found.of(info).id})
			}
		}
	}
	if len(left) != 0 {
		warn("leftBehind", list(names(left))+number(len(left), " stays", " stay")+" from a failed revision", "A revision after "+strconv.Itoa(w.baseMark.revision)+" made "+number(len(left), "it. The new chart does not have it, and Helm does not delete it.", "them. The new chart does not have them, and Helm does not delete them."), idsFrom(left)...)
	}
	return w.ctx.Err()
}

// renderValues answers what the templates get, when the chart accepts it.
func (m *maker) renderValues(made *chart.Chart, config map[string]any) (common.Values, bool) {
	state := check{id: "values", state: pass, text: "The values are valid. The chart has no schema."}
	values, err := util.ToRenderValuesWithSchemaValidation(made, config, common.ReleaseOptions{
		Name: m.Name, Namespace: m.Namespace, Revision: m.task.Next, IsInstall: m.Install && !m.Again, IsUpgrade: !m.Install || m.Again,
	}, m.Caps, true)
	if err != nil {
		state.state, state.text = fail, "The values of a subchart are no map, so Helm cannot merge them."
		m.say(state)
		return nil, false
	}
	merged, _ := values["Values"].(common.Values)
	m.values.compare(merged)
	m.values.judge(func(path []string) bool { return knownTo(made, path) })
	if hasSchema(made) {
		state.text = "The values fit the schema of the chart."
		if err := util.ValidateAgainstSchema(made, merged); err != nil {
			state.state, state.text = fail, "The schema of the chart refuses the values."
			state.places = refusedPlaces(err.Error(), m.values.told)
		}
	}
	m.say(state)
	return values, state.state == pass
}

func hasSchema(c *chart.Chart) bool {
	return len(c.Schema) != 0 || slices.ContainsFunc(c.Dependencies(), hasSchema)
}

// copied answers a chart that nothing else holds, as a record would give it back.
func copied(c *chart.Chart) (*chart.Chart, error) {
	body, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	out := &chart.Chart{}
	return out, json.Unmarshal(body, out)
}

// Excludes says that a chart asks for another Kubernetes than that of the cluster. What nobody stated excludes nothing.
func Excludes(asks, cluster string) bool {
	return asks != "" && cluster != "" && !chartutil.IsCompatibleRange(asks, cluster)
}
