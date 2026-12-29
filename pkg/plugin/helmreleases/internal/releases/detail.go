package releases

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	maxHistory = 200
	// Older revisions share this much expanded data. The latest has maxExpanded to itself.
	maxHistoryExpanded = 64 << 20
	maxHooks           = 200
	maxNotes           = 32 << 10
	// Releases whose detail is kept: the ones that somebody looks at.
	maxDetails = 8
	// Changed revisions that are read alone. More of them are read with the whole history.
	maxReread = 8
	// Objects and settings that a kept history may remember, about 100 bytes each.
	maxKept = 100_000

	statusUnread = "unread"

	problemBudget = "The history is larger than 64 MiB, so its older records were not read."
)

type Hook struct {
	Name, Kind string
	// APIVersion and Namespace are what the hook's own manifest says, and empty where it says nothing that can be read.
	APIVersion, Namespace     string
	Events                    []string
	Weight                    int
	Phase, Started, Completed string
	// Ran says that the run is of the operation that made the record, or ended it. Waited says that Helm stopped waiting for it.
	Ran, Waited bool
	// Stages says of each event what the hook did there, as far as it is proven.
	Stages map[string]string
}

// Revision is one stored revision and how it differs from the older one before it.
type Revision struct {
	Release
	Change Change
	// Operation, Finished and StoppedAt are what is proven of the operation that made it: see Detail.
	Operation, StoppedAt string
	Finished             bool
	contents             contents
}

// Detail is one release: its latest stored revision and what else is stored of it.
type Detail struct {
	Row
	FirstDeployed, Deleted, ChartDescription string
	Deprecated                               bool
	// Notes is text the chart wrote for the person who installed it, without what it rendered from
	// values. NotesHidden counts those places.
	Notes          string
	NotesTruncated bool
	NotesHidden    int
	// History is newest first and starts with the latest revision. Omitted counts
	// the older stored revisions beyond maxHistory.
	History []Revision
	Omitted int
	Objects []manifests.Object
	// Secrets says of what use the Secrets of the manifest are.
	Secrets map[manifests.Object]string
	// MoreObjects counts readable objects beyond manifests.MaxObjects. Skipped counts documents that
	// identify no object. ManifestCut says the rest of the manifest was not read.
	MoreObjects, Skipped int
	ManifestCut          bool
	Hooks                []Hook
	MoreHooks            int
	// StoppedAt is the stage of the hooks, before or after the objects, at which an operation without a good end stopped.
	StoppedAt string
	// Operation is what made the record, or ended the release, and Finished says that it came to a good end.
	Operation string
	Finished  bool
	// templates is what the newest revisions have for the Pods of each workload.
	templates map[manifests.Object][]manifests.StoredTemplate
}

func (d Detail) Object() map[string]any {
	out := d.Release.Object()
	out["firstDeployed"], out["deleted"] = d.FirstDeployed, d.Deleted
	out["chartDescription"], out["deprecated"] = d.ChartDescription, d.Deprecated
	out["notes"], out["notesTruncated"], out["notesHidden"] = d.Notes, d.NotesTruncated, d.NotesHidden
	history := make([]any, len(d.History))
	for i, r := range d.History {
		item := r.Object()
		delete(item, "metadata")
		delete(item, "storage")
		delete(item, "also")
		item["change"] = r.Change.object()
		item["operation"], item["finished"], item["stoppedAt"] = r.Operation, r.Finished, r.StoppedAt
		history[i] = item
	}
	objects := make([]any, len(d.Objects))
	for i, o := range d.Objects {
		objects[i] = map[string]any{"apiVersion": o.APIVersion, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace}
		if use := d.Secrets[o]; use != "" {
			objects[i].(map[string]any)["use"] = use
		}
	}
	hooks := make([]any, len(d.Hooks))
	for i, h := range d.Hooks {
		events := make([]any, len(h.Events))
		for j, event := range h.Events {
			events[j] = event
		}
		stages := make(map[string]any, len(h.Stages))
		for event, word := range h.Stages {
			stages[event] = word
		}
		hooks[i] = map[string]any{
			"apiVersion": h.APIVersion, "namespace": h.Namespace, "name": h.Name, "kind": h.Kind, "events": events, "weight": h.Weight,
			"phase": h.Phase, "started": h.Started, "completed": h.Completed, "ran": h.Ran, "waited": h.Waited, "stages": stages,
		}
	}
	out["history"], out["omitted"] = history, d.Omitted
	out["objects"], out["moreObjects"] = objects, d.MoreObjects
	out["skipped"], out["manifestCut"] = d.Skipped, d.ManifestCut
	out["hooks"], out["moreHooks"] = hooks, d.MoreHooks
	out["stoppedAt"], out["operation"], out["finished"] = d.StoppedAt, d.Operation, d.Finished
	return out
}

// entry is one stored revision with its payload.
type entry struct {
	key      Key
	revision int
	mark     mark
	data     []byte
	// by is the client that made the object.
	by string
}

// walk visits every stored revision of one release, one bounded page in memory at a time.
func (r *Reader) walk(ctx context.Context, k Key, stored map[int]mark, visit func(entry)) error {
	held := make([]entry, 0, len(stored))
	for revision, at := range stored {
		s, ok := r.shared(k, revision, at)
		if !ok {
			held = nil
			break
		}
		held = append(held, s)
	}
	if len(held) != 0 {
		for _, s := range held {
			if err := ctx.Err(); err != nil {
				return err
			}
			visit(s)
		}
		return nil
	}
	scope := Scope{k.Namespace, []string{k.Name}}
	options := r.store.options(scope)
	options.Limit = 50
	for {
		if err := r.enter(ctx); err != nil {
			return err
		}
		page, next, err := r.store.list(ctx, r.from, k.Namespace, options)
		r.leave()
		if err != nil {
			return r.store.failure(ctx, err)
		}
		for s := range page {
			if err := ctx.Err(); err != nil {
				return err
			}
			if s.of(scope) {
				visit(s)
			}
		}
		if next == "" {
			return nil
		}
		options.Continue = next
	}
}

// described is a detail and the exact records that it was made from.
type described struct {
	key    Key
	stored map[int]mark
	detail Detail
	// kept is every revision with what it is compared by, or nil when that was too much to keep.
	kept map[int]Revision
}

// Describe answers every stored revision of one release and the contents of the latest. While
// the stored records stay the same it reads their payload once, whoever asks. The answer is
// shared: a caller must not change it.
func (r *Reader) Describe(ctx context.Context, namespace, name string) (Detail, error) {
	k := Key{Namespace: namespace, Name: name}
	scope := Scope{namespace, []string{name}}
	if namespace == "" || name == "" || scope.check() != nil {
		return Detail{}, errors.New("a namespace and valid release name are required")
	}
	for {
		stored, err := r.stored(ctx, scope)
		if err != nil {
			return Detail{}, err
		}
		if len(stored) == 0 {
			return Detail{}, apierrors.NewNotFound(resource, name)
		}
		r.mu.Lock()
		i := slices.IndexFunc(r.details, func(d described) bool { return d.key == k })
		var before described
		if i >= 0 {
			if before = r.details[i]; maps.Equal(before.stored, stored[k]) {
				r.mu.Unlock()
				return before.detail, nil
			}
		}
		busy, ok := r.opening[k]
		if !ok {
			r.opening[k] = make(chan struct{})
		}
		r.mu.Unlock()
		if !ok {
			return r.open(ctx, k, stored[k], before)
		}
		select {
		case <-busy:
		case <-ctx.Done():
			return Detail{}, ctx.Err()
		}
	}
}

func (r *Reader) open(ctx context.Context, k Key, stored map[int]mark, before described) (Detail, error) {
	now, ok, err := r.reread(ctx, k, stored, before)
	if err == nil && !ok {
		now, err = r.describe(ctx, k, stored)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	close(r.opening[k])
	delete(r.opening, k)
	if err != nil {
		return Detail{}, err
	}
	r.details = slices.DeleteFunc(r.details, func(d described) bool { return d.key == k })
	if len(r.details) == maxDetails {
		r.details = slices.Delete(r.details, 0, 1)
	}
	r.details = append(r.details, now)
	newest := now.detail.Revision
	r.keep(k, now.stored[newest], decoded{revision: newest, mark: now.stored[newest], row: now.detail.Release, plan: now.detail.Plan, kept: now.detail.Kept})
	return now.detail, nil
}

// reread answers a history from the one before it and the few records that changed since. It answers
// false when that is not possible.
func (r *Reader) reread(ctx context.Context, k Key, stored map[int]mark, before described) (described, bool, error) {
	if before.kept == nil {
		return described{}, false, nil
	}
	now := described{key: k, stored: stored, detail: before.detail, kept: make(map[int]Revision, len(stored))}
	var changed []int
	for revision, at := range stored {
		if held, ok := before.kept[revision]; ok && before.stored[revision] == at {
			now.kept[revision] = held
		} else {
			changed = append(changed, revision)
		}
	}
	newest := newestOf(stored)
	if len(changed) > maxReread || newest != before.detail.Revision && !slices.Contains(changed, newest) {
		return described{}, false, nil
	}
	texts := manifests.NewDocuments()
	texts.Templates = true
	for _, revision := range changed {
		s, found, err := r.record(ctx, k, revision, stored[revision])
		if err != nil {
			return described{}, false, err
		}
		if !found || s.mark != stored[revision] {
			return described{}, false, nil // It changed again. The whole history is one consistent read.
		}
		if revision == newest {
			var latest contents
			texts.Renew()
			now.detail, latest = r.detail(s, texts)
			now.kept[revision] = Revision{Release: now.detail.Release, contents: latest}
			continue
		}
		row, body := project(s, maxExpanded)
		now.kept[revision] = Revision{Release: row, contents: contentsOf(texts, row, body)}
	}
	now.assemble(r.origin)
	return now, true, nil
}

// read answers what a revision is compared by.
func contentsOf(texts *manifests.Documents, row Release, body []byte) contents {
	var r record
	if row.Status == statusUnreadable || json.Unmarshal(body, &r) != nil {
		return contents{}
	}
	return kept(texts, &r, row)
}

// assemble puts the history of a detail together from its revisions.
func (d *described) assemble(origin func(row Release, at mark) host.Home) {
	rows := make([]Revision, 0, len(d.kept))
	size := 0
	for _, row := range d.kept {
		rows = append(rows, row)
		size += len(row.contents.objects) + len(row.contents.settings)
	}
	rows = newest(rows, maxHistory)
	d.detail.tell(tellChanges(rows))
	for i := range rows {
		rows[i].From = origin(rows[i].Release, d.stored[rows[i].Revision])
	}
	d.detail.From = rows[0].From
	d.detail.templates = make(map[manifests.Object][]manifests.StoredTemplate)
	for i := range rows {
		if i < maxTemplated {
			// Each workload has a place for every revision, so that one without its template can be told from one that nobody read.
			for object, print := range rows[i].contents.templates {
				if d.detail.templates[object] == nil {
					stored := make([]manifests.StoredTemplate, min(len(rows), maxTemplated))
					for j := range stored {
						stored[j].Revision = rows[j].Revision
					}
					d.detail.templates[object] = stored
				}
				d.detail.templates[object][i].Print = print
			}
		} else if held, ok := d.kept[rows[i].Revision]; ok {
			held.contents.templates = nil
			d.kept[rows[i].Revision] = held
		}
		rows[i].contents = contents{}
	}
	d.detail.History, d.detail.Omitted = rows, len(d.stored)-len(rows)
	if size > maxKept || d.detail.Omitted != 0 {
		d.kept = nil
	}
}

// tell says what the operation did that made the newest revision, or that ended the release.
func (d *Detail) tell(told account) {
	d.StoppedAt, d.Operation, d.Finished = told.stoppedAt, told.work, told.finished
	hooks := slices.Clone(d.Hooks) // Somebody can read those of the answer before.
	for i := range hooks {
		if i == len(told.hooks) {
			break
		}
		it := told.hooks[i]
		if hooks[i].Ran, hooks[i].Waited, hooks[i].Stages = it.ran, it.waited, it.stages; it.copied || it.unsure {
			hooks[i].Phase, hooks[i].Started, hooks[i].Completed = "", "", ""
		}
		if it.unsure {
			hooks[i].Phase = "Unknown"
		}
	}
	d.Hooks = hooks
}

func operationOf(r *record, row Release) *operation {
	said := strings.TrimSpace(r.Info.Description)
	if row.Note != "" { // The rest is of a person.
		said = row.Description
	}
	out := &operation{name: row.Name, status: r.Info.Status, description: said, target: r.Info.RollbackRevision, revision: row.Revision, first: r.Info.FirstDeployed.Time, began: r.Info.LastDeployed.Time, deleted: r.Info.Deleted.Time, hooks: make([]hookRun, len(r.Hooks))}
	for i, h := range r.Hooks {
		out.hooks[i] = hookRun{hookKey{h.Kind, h.Name, h.Path}, h.Events, h.Weight, h.LastRun.Phase, h.LastRun.StartedAt.Time}
	}
	return out
}

func (r *Reader) describe(ctx context.Context, k Key, known map[int]mark) (described, error) {
	var latest entry
	var older []Revision
	texts := manifests.NewDocuments()
	texts.Templates = true
	budget := maxHistoryExpanded
	stored := make(map[int]mark)
	// Pages arrive in name order (1, 10, 2), so the latest is known only at the end.
	// Hold its data alone, and decode every other revision once, as it is passed over.
	pass := func(s entry) {
		if s.revision == 0 {
			return
		}
		row := Revision{Release: Release{Revision: s.revision, Status: statusUnread, Payload: PayloadSkipped, Problem: problemBudget}}
		if budget > 0 {
			var body []byte
			row.Release, body = project(s, min(budget, maxExpanded))
			budget -= len(body)
			if row.Status == statusUnreadable && budget <= 0 {
				// The shared budget ended, not the record.
				row.Status, row.Payload, row.Problem = statusUnread, PayloadSkipped, problemBudget
			} else {
				row.contents = contentsOf(texts, row.Release, body)
			}
		}
		older = append(older, row)
		if len(older) >= 2*maxHistory {
			older = newest(older, maxHistory)
		}
	}
	err := r.walk(ctx, k, known, func(s entry) {
		stored[s.revision] = s.mark
		if s.revision > latest.revision {
			latest, s = s, latest
		}
		pass(s)
	})
	if err != nil {
		return described{}, err
	}
	if len(stored) == 0 {
		return described{}, apierrors.NewNotFound(resource, k.Name)
	}
	texts.Renew()
	detail, latestContents := r.detail(latest, texts)
	out := described{key: k, stored: stored, detail: detail, kept: map[int]Revision{latest.revision: {Release: detail.Release, contents: latestContents}}}
	for _, row := range newest(older, maxHistory-1) {
		out.kept[row.Revision] = row
	}
	out.assemble(r.origin)
	return out, nil
}

func newest(rows []Revision, limit int) []Revision {
	slices.SortFunc(rows, func(a, b Revision) int { return cmp.Compare(b.Revision, a.Revision) })
	return rows[:min(len(rows), limit)]
}

// record holds what a detail reads of a stored revision beside its summary.
type record struct {
	Info struct {
		Status, Description, Notes string
		FirstDeployed              stamp `json:"first_deployed"`
		LastDeployed               stamp `json:"last_deployed"`
		Deleted                    stamp
		RollbackRevision           int `json:"rollback_revision"`
	}
	Chart struct {
		Metadata struct {
			Description string
			Deprecated  bool
		}
		// Values are the defaults of the chart.
		Values json.RawMessage
	}
	Config   json.RawMessage
	Manifest string
	Hooks    []struct {
		Name, Kind, Path, Manifest string
		Events                     []string
		Weight                     int
		LastRun                    struct {
			StartedAt   stamp `json:"started_at"`
			CompletedAt stamp `json:"completed_at"`
			Phase       string
		} `json:"last_run"`
	}
}

func (r *Reader) detail(s entry, texts *manifests.Documents) (Detail, contents) {
	release, body := project(s, maxExpanded)
	detail := Detail{Row: r.stamped(Row{Release: release, UID: string(s.mark.uid)})}
	if release.Status == statusUnreadable {
		return detail, contents{}
	}
	var rest record
	// The state above stands even when an optional part has an unexpected shape.
	if json.Unmarshal(body, &rest) != nil {
		detail.ManifestCut = true
		return detail, contents{}
	}
	detail.Plan, detail.Kept = r.read(body, texts)
	detail.FirstDeployed, detail.Deleted = rest.Info.FirstDeployed.String(), rest.Info.Deleted.String()
	detail.ChartDescription, detail.Deprecated = manifests.Clip(rest.Chart.Metadata.Description, maxDescription), rest.Chart.Metadata.Deprecated
	detail.Notes, detail.NotesHidden = notes(manifests.Clip(rest.Info.Notes, maxNotes), body)
	detail.NotesTruncated = len(rest.Info.Notes) > maxNotes
	detail.Skipped, detail.ManifestCut = texts.Each(rest.Manifest, func(e manifests.Entry) {
		if len(detail.Objects) == manifests.MaxObjects {
			detail.MoreObjects++
		} else {
			detail.Objects = append(detail.Objects, e.Object)
			if e.Use != "" {
				if detail.Secrets == nil {
					detail.Secrets = make(map[manifests.Object]string)
				}
				detail.Secrets[e.Object] = e.Use
			}
		}
	})
	slices.SortStableFunc(detail.Objects, manifests.Object.Compare)
	// The aliases of all hooks share one budget. Each hook has its own separators, so a dense one takes nothing from the next.
	heads := new(manifests.Parser)
	for i, h := range rest.Hooks {
		if i == maxHooks {
			detail.MoreHooks = len(rest.Hooks) - maxHooks
			break
		}
		hook := Hook{
			Name: manifests.Clip(h.Name, manifests.MaxText), Kind: manifests.Clip(h.Kind, manifests.MaxText), Weight: h.Weight, Phase: manifests.Clip(h.LastRun.Phase, manifests.MaxText),
			Started: h.LastRun.StartedAt.String(), Completed: h.LastRun.CompletedAt.String(),
		}
		heads.NextManifest()
		// A manifest that does not read as the one object of the hook says nothing.
		if found, _, _ := heads.Read([]byte(h.Manifest)); len(found) == 1 && found[0].Kind == h.Kind && found[0].Name == h.Name {
			hook.APIVersion, hook.Namespace = found[0].APIVersion, found[0].Namespace
		}
		for _, event := range h.Events[:min(len(h.Events), 16)] {
			hook.Events = append(hook.Events, manifests.Clip(event, manifests.MaxText))
		}
		detail.Hooks = append(detail.Hooks, hook)
	}
	return detail, kept(texts, &rest, release)
}
