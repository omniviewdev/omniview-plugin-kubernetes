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
	nobody := true              // Helm has no revision deployed, so an upgrade begins from the one before it.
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
		did := row.contents.did.among(rows, i, whole, nobody, past.runs)
		past.lost = !whole && !hasRevision(rows[i+1:], did.goesTo())
		told = did.account(past)
		row.Operation, row.Finished, row.StoppedAt = told.work, told.finished, told.stoppedAt
		if told.work == "install" {
			bases[i] = nothing
		}
		b := &bases[i]
		if b.finished = told.finished; b.at >= 0 {
			if b.from = b.had; nobody || told.work == "rollback" {
				b.from = &rows[i+1].contents
			}
		}
		verb, _ := did.failure()
		switch {
		case told.work == "delete" && told.finished || did.replaced:
			now, nobody = nothing, true
		case told.work == "delete" || did.doubted():
			now, nobody = lost(row.Revision), true
		case told.finished:
			now, nobody = base{at: i, had: &row.contents, change: Change{Against: row.Revision}, left: b.leaves(row.contents)}, false
		default:
			if b.at >= 0 && told.stoppedAt != stoppedBefore {
				now.tries = append(slices.Clone(now.tries), try{revision: row.Revision, made: &row.contents, from: b.from, applied: told.stoppedAt == stoppedAfter, refused: did.refused()})
			}
			// Helm calls the revision before a refused rollback superseded.
			nobody = nobody || verb == "Rollback" && b.at == i+1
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
	// from is the revision that Helm looks in for what is to be deleted.
	from *contents
	// tries are the revisions since then that failed at their objects or after them.
	tries []try
	// finished says that the operation which is told against it came to a good end.
	finished bool
}

type try struct {
	revision   int
	made, from *contents
	// applied says that all of its objects were taken, so Helm deleted what it dropped too. refused says that Helm deleted nothing.
	applied, refused bool
}

func lost(revision int) base { return base{at: -1, change: Change{Unproven: revision}} }

func (b *base) object(object part) (manifests.Digest, bool) {
	if body, ok := b.had.objects[object]; ok {
		return body, true
	}
	body, ok := b.left[object]
	return body, ok
}

// deletes says that Helm deletes an object where the next revision does not have it.
func (c *contents) deletes(object part) bool {
	_, listed := c.objects[object]
	return listed && !c.keeps[object]
}

// dropped answers what became of an object that the next revision does not have.
func (b *base) dropped(object part) string {
	if b.had.keeps[object] {
		return changeKept
	}
	if b.from.deletes(object) {
		return manifests.Removed
	}
	became := changeKept
	for _, t := range b.tries {
		if _, has := t.made.objects[object]; has {
			if became == manifests.Removed { // It made it anew, and may have cleaned up.
				became = changeMayRemain
			}
		} else if t.from.deletes(object) && !t.refused {
			if t.applied {
				became = manifests.Removed
			} else if became == changeKept {
				became = changeMayRemain
			}
		}
	}
	return became
}

// behind answers what failed revisions made that neither this base nor the next revision has, and that Helm does not delete now.
func (b *base) behind(next contents, names *int) (out Behind) {
	of := make(map[part]int)
	for _, t := range b.tries {
		for object := range t.made.objects {
			_, had := b.object(object)
			if _, has := next.objects[object]; !object.Hook && !had && !has && !b.from.deletes(object) {
				of[object] = t.revision
			}
		}
	}
	for object, revision := range of {
		out.Objects = append(out.Objects, object.Object)
		if !slices.Contains(out.Of, revision) {
			out.Of = append(out.Of, revision)
		}
	}
	slices.Sort(out.Of)
	slices.SortFunc(out.Objects, manifests.Object.Compare)
	out.Count = len(out.Objects)
	out.Objects = out.Objects[:min(out.Count, maxChanges, *names)]
	*names -= len(out.Objects)
	return out
}

// leaves are the objects that stay in the cluster although the next revision does not have them.
func (b *base) leaves(next contents) map[part]manifests.Digest {
	if b.at < 0 || len(b.had.keeps) == 0 && len(b.left) == 0 && b.from == b.had {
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
