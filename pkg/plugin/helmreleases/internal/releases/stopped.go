package releases

import (
	"cmp"
	"slices"
	"strings"
	"time"
)

// Where an operation without a good end stopped. Nothing says so: Helm notes the last run of each hook, runs them in a known
// order, and goes on only after each one before has passed. So a stage is told where every way to these runs ends in it.
const (
	stoppedBefore = "before"
	stoppedAfter  = "after"
)

// worksOf are the operations that can have made a record with this status. Helm begins the sentence of a failure with its
// verb, and says `Release` of an install and of a rollback.
func worksOf(status, description string) []string {
	switch status {
	case "pending-install":
		return []string{"install"}
	case "pending-upgrade":
		return []string{"upgrade"}
	case "pending-rollback":
		return []string{"rollback"}
	case "uninstalling":
		return []string{"delete"}
	case "failed":
		switch verb, _, _ := strings.Cut(description, " "); verb {
		case "Upgrade":
			return []string{"upgrade"}
		case "Rollback":
			return []string{"rollback"}
		case "Release":
			return []string{"install", "rollback"}
		}
		return []string{"install", "upgrade", "rollback"}
	}
	return nil
}

// stoppedAt answers the stage of the hooks at which the operation of a record stopped, or nothing where the record allows
// another reading: also where every hook before the objects passed, since nobody knows how many objects were written then.
func stoppedAt(r *record) string {
	began := r.Info.LastDeployed.Time
	if r.Info.Status == "uninstalling" {
		began = r.Info.Deleted.Time
	}
	if began.IsZero() || len(r.Hooks) > maxHooks {
		return ""
	}
	found := make(map[string]bool)
	for _, work := range worksOf(r.Info.Status, r.Info.Description) {
		before, after := r.hooksAt("pre-"+work), r.hooksAt("post-"+work)
		for n := range before {
			if ran := before[:n+1]; r.ranAs(ran, began) {
				last := r.Hooks[before[n]].LastRun.Phase
				// Of the last one a client that is gone, or still at work, had nothing to write any more.
				if n+1 < len(before) || last == "Failed" {
					found[stoppedBefore] = true
				} else {
					found[""] = true
				}
			}
		}
		for n := range after {
			if r.ranAs(slices.Concat(before, after[:n+1]), began) {
				found[stoppedAfter] = true
			}
		}
	}
	if len(found) != 1 {
		return ""
	}
	return map[bool]string{found[stoppedBefore]: stoppedBefore, found[stoppedAfter]: stoppedAfter}[true]
}

// hooksAt are the places of the hooks of an event in the order in which Helm runs them. One that is a test too can have run later.
func (r *record) hooksAt(event string) []int {
	var out []int
	for i := range r.Hooks {
		if slices.Contains(r.Hooks[i].Events, event) && !slices.Contains(r.Hooks[i].Events, "test") {
			out = append(out, i)
		}
	}
	slices.SortStableFunc(out, func(a, b int) int {
		return cmp.Or(cmp.Compare(r.Hooks[a].Weight, r.Hooks[b].Weight), cmp.Compare(r.Hooks[a].Name, r.Hooks[b].Name))
	})
	return out
}

// ranAs says whether the runs that are noted since the operation began are what is left of these, one after another.
func (r *record) ranAs(order []int, began time.Time) bool {
	last := make(map[int]int, len(order))
	for at, i := range order {
		last[i] = at
	}
	for i := range r.Hooks {
		_, is := last[i]
		// A rollback copies the runs of the older revision.
		ran := !r.Hooks[i].LastRun.StartedAt.IsZero() && !r.Hooks[i].LastRun.StartedAt.Before(began)
		if ran != is && !slices.Contains(r.Hooks[i].Events, "test") {
			return false
		}
	}
	var past time.Time
	for at, i := range order {
		if last[i] != at {
			continue // It ran again.
		}
		run := &r.Hooks[i].LastRun
		if run.StartedAt.Before(past) || at < len(order)-1 && run.Phase != "Succeeded" {
			return false
		}
		past = run.StartedAt.Time
	}
	return true
}
