package releases

import (
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What a revision changed is told against what was in the cluster before it. That is not always the revision before: one that
// stopped before its objects changed nothing, and of one that stopped among them nobody knows what is there.

// tellChanges gives each revision its change and answers what is proven of the newest. The rows are the newest first.
func tellChanges(rows []Revision) account {
	var told account
	bases := make([]base, len(rows))
	past := before{runs: make(map[run]bool)}
	now, whole := base{at: -1, change: Change{First: true}}, true // whole: every older revision was read.
	for i := len(rows) - 1; i >= 0; i-- {
		row := &rows[i]
		if older := row.Revision - 1; older > 0 && (i == len(rows)-1 || rows[i+1].Revision != older) {
			now, whole = lost(older), false
		}
		bases[i] = now
		did := row.contents.did
		if did == nil {
			told, whole, now = account{}, false, lost(row.Revision)
			continue
		}
		rollsBack := did.works()[0] == "rollback"
		past.lost = !whole && !hasRevision(rows[i+1:], did.goesTo())
		past.doubted = did.status == "superseded" && rollsBack && (i == 0 || rows[i-1].Revision != row.Revision+1 || rows[i-1].contents.did.failedToGoBack())
		told = did.account(past)
		// A rollback deletes what the revision before it lists, and an upgrade what the cluster has.
		if now.at >= 0 && rollsBack {
			bases[i].from = &rows[i+1].contents
		}
		switch {
		case told.work == "delete" || did.description == saidReplaced:
			now = lost(row.Revision)
		case told.stoppedAt == stoppedBefore:
			// The cluster has what it had.
		case told.finished, told.stoppedAt == stoppedAfter && (told.work == "install" || now.at >= 0 && !bases[i].lacks(row.contents)):
			now = base{at: i, had: &row.contents, change: Change{Against: row.Revision}, left: bases[i].leaves(row.contents)}
		default: // What a failure made can be deleted again, and no record says so.
			now = lost(row.Revision)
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

// base is what the cluster had before an operation.
type base struct {
	// at is the place of the revision, or -1 where it is none or not known.
	at     int
	had    *contents
	change Change
	// left is what no revision has any more and Helm did not delete.
	left map[part]manifests.Digest
	// from is the revision that Helm looks in for what is to be deleted, where it is another one.
	from *contents
}

func lost(revision int) base { return base{at: -1, change: Change{Unproven: revision}} }

func (b *base) object(object part) (manifests.Digest, bool) {
	if body, ok := b.had.objects[object]; ok {
		return body, true
	}
	body, ok := b.left[object]
	return body, ok
}

// keeps says that Helm does not delete an object that the next revision does not have.
func (b *base) keeps(object part) bool {
	if b.from != nil {
		if _, listed := b.from.objects[object]; !listed {
			return true
		}
	}
	return b.had.keeps[object]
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
		if !object.Hook && b.keeps(object) {
			leave(object, body)
		}
	}
	return out
}

// lacks says that a revision has an object that was not there.
func (b *base) lacks(next contents) bool {
	for object := range next.objects {
		if _, ok := b.object(object); !ok && !object.Hook {
			return true
		}
	}
	return !next.objectsKnown || !b.had.objectsKnown
}

func hasRevision(rows []Revision, revision int) bool {
	return slices.ContainsFunc(rows, func(row Revision) bool { return row.Revision == revision && row.contents.did != nil })
}
