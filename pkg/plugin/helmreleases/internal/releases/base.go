package releases

import (
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What a revision changed is told against the last one before it that finished too. One that failed is passed over, however far
// it came: Helm 3 does not look at what it left, and no record says how much that is.

// tellChanges gives each revision its change and what is proven of it, and answers the account of the newest. The rows are the newest first.
func tellChanges(rows []Revision) account {
	var told account
	bases := make([]base, len(rows))
	past := before{runs: make(map[run]bool)}
	nothing := base{at: -1, change: Change{First: true}}
	now, whole := nothing, true // whole: every older revision was read.
	quiet := true               // No revision since then deleted anything.
	for i := len(rows) - 1; i >= 0; i-- {
		row := &rows[i]
		if older := row.Revision - 1; older > 0 && (i == len(rows)-1 || rows[i+1].Revision != older) {
			now, whole = lost(older), false
		}
		bases[i] = now
		if row.contents.did == nil {
			told, whole, now = account{}, false, lost(row.Revision)
			continue
		}
		did := row.contents.did.among(rows, i, whole, now.change.First, past.runs)
		past.lost = !whole && !hasRevision(rows[i+1:], did.goesTo())
		told = did.account(past)
		row.Operation, row.Finished, row.StoppedAt = told.work, told.finished, told.stoppedAt
		switch {
		case told.work == "install":
			bases[i] = nothing
		case told.work == "rollback" && now.at >= 0: // It deletes what the revision before it lists, and an upgrade what the cluster has.
			bases[i].from, bases[i].quiet = &rows[i+1].contents, quiet
		}
		switch {
		case told.work == "delete" && told.finished || did.replaced:
			now = nothing
		case told.work == "delete" || did.doubted():
			now = lost(row.Revision)
		case told.finished:
			now, quiet = base{at: i, had: &row.contents, change: Change{Against: row.Revision}, left: bases[i].leaves(row.contents)}, true
		case told.stoppedAt != stoppedBefore && !did.refused():
			quiet = false
		}
		for n := range did.hooks {
			if h := &did.hooks[n]; !h.started.IsZero() {
				past.runs[runOf(h)] = true
			}
		}
	}
	names := maxAllChanges
	for i := range rows {
		if rows[i].Change = bases[i].change; bases[i].at >= 0 {
			rows[i].Change = compare(rows[i].contents, &bases[i], &names)
		}
	}
	return told
}

// base is the revision that a change is told against.
type base struct {
	// at is the place of the revision, or -1 where it is none or not known.
	at     int
	had    *contents
	change Change
	// left is what no revision has any more and Helm did not delete.
	left map[part]manifests.Digest
	// from is the revision that Helm looks in for what is to be deleted, where it is another one.
	from *contents
	// quiet says that no revision since then can have deleted anything.
	quiet bool
}

func lost(revision int) base { return base{at: -1, change: Change{Unproven: revision}} }

func (b *base) object(object part) (manifests.Digest, bool) {
	if body, ok := b.had.objects[object]; ok {
		return body, true
	}
	body, ok := b.left[object]
	return body, ok
}

// dropped answers what became of an object that the next revision does not have.
func (b *base) dropped(object part) string {
	if b.had.keeps[object] {
		return changeKept
	}
	if b.from != nil {
		if _, listed := b.from.objects[object]; !listed {
			if b.quiet {
				return changeKept
			}
			return changeDropped
		}
	}
	return manifests.Removed
}

// leaves are the objects that stay in the cluster although the next revision does not have them.
func (b *base) leaves(next contents) map[part]manifests.Digest {
	if b.at < 0 || len(b.had.keeps) == 0 && len(b.left) == 0 && b.from == nil {
		return nil
	}
	var out map[part]manifests.Digest
	leave := func(object part, body manifests.Digest) {
		if _, has := next.objects[object]; !has {
			if out == nil {
				out = make(map[part]manifests.Digest)
			}
			out[object] = body
		}
	}
	for object, body := range b.left {
		leave(object, body)
	}
	for object, body := range b.had.objects {
		if !object.Hook && b.dropped(object) == changeKept {
			leave(object, body)
		}
	}
	return out
}

func hasRevision(rows []Revision, revision int) bool {
	return slices.ContainsFunc(rows, func(row Revision) bool { return row.Revision == revision && row.contents.did != nil })
}
