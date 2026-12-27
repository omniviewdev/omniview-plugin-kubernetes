package releases

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Rows come from the labels first. Payloads follow while somebody looks at a list: what changed and
// what has a problem by name, then the rest in pages, which cost one request for many records.
const (
	// Records in one page. Each can hold about 1 MiB before it is expanded.
	pageRecords = 25
	// Records that one step reads by name.
	maxNamed = 50
	// Failures in a row after which the cluster, and not a record, is the problem.
	maxFailures = maxReads
	maxPause    = 30 * time.Second
	// How often one answer goes on with pages after one that failed.
	maxPasses = 4
	// A changed row waits this long for its payload before it is told without it.
	patience = time.Second
)

var errContinue = errors.New("the API server forgot where the pages were")

func pauseBefore(attempt int) time.Duration {
	return min(250*time.Millisecond<<min(attempt, 10), maxPause)
}

// failure is a payload that was asked for and did not come.
type failure struct {
	mark    mark
	payload Payload
	problem string
	tries   int
	until   time.Time
}

// outage stops reads of payloads while the cluster answers none.
type outage struct {
	tries int
	until time.Time
}

type filler struct {
	stop   context.CancelFunc
	signal chan struct{}
	// resume is where the pages of a scope go on after one that failed.
	resume map[string]string
	// problems counts rows with a problem that were read before the others.
	problems int
}

// paged says that pages of all releases in a scope cost fewer requests than its missing records by name.
func (r *Reader) paged(scope Scope, missing, releases int) bool {
	return missing > maxReads && missing > releases/pageRecords+1 && !r.shares(scope)
}

func (r *Reader) enter(ctx context.Context) error {
	select {
	case r.reads <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *Reader) leave() { <-r.reads }

// shown answers what is known of the newest revision now. It is called with Reader.mu held.
func (r *Reader) shown(k Key, stored map[int]mark) Row {
	row := r.known(k, stored)
	row.From = r.origin(row.Release, stored[row.Revision])
	return r.stamped(row)
}

// origin is the source of the chart of a revision that Omniview made. While it is not deployed that says nothing.
func (r *Reader) origin(row Release, at mark) host.Home {
	if row.Status != "deployed" {
		return host.Home{}
	}
	return r.from.Origin(row.Revision, string(at.uid))
}

func (r *Reader) known(k Key, stored map[int]mark) Row {
	revision := newestOf(stored)
	at := stored[revision]
	if at.mislabeled {
		return Row{Release: unreadable(k, revision, problemLabels), UID: string(at.uid)}
	}
	if held, ok := r.rows[k]; ok && held.revision == revision && held.mark == at {
		return Row{Release: held.row, UID: string(at.uid), Plan: held.plan, Kept: held.kept}
	}
	if lost, ok := r.failed[k]; ok && lost.mark == at {
		return labeled(k, revision, at, lost.payload, lost.problem)
	}
	return labeled(k, revision, at, PayloadPending, "")
}

// missing says that a payload is not known, and when it may be asked for. It is called with Reader.mu held.
func (r *Reader) missing(k Key, stored map[int]mark) (bool, time.Time) {
	switch r.shown(k, stored).Payload {
	case PayloadRead, PayloadUnreadable:
		return false, time.Time{}
	}
	if lost, ok := r.failed[k]; ok && lost.mark == stored[newestOf(stored)] {
		return true, lost.until
	}
	return true, time.Time{}
}

// learn keeps a decoded row and tells it to the readers of lists. It is called with Reader.mu held.
func (r *Reader) learn(k Key, row decoded) {
	r.rows[k] = row
	delete(r.failed, k)
	r.tellPayload(k)
}

// lose says that a record did not come as it was asked for, and when to ask again. It is called with Reader.mu held.
func (r *Reader) lose(k Key, at mark, payload Payload, problem string) {
	lost := failure{mark: at, payload: payload, problem: problem, tries: 1}
	if before, ok := r.failed[k]; ok && before.mark == at {
		lost.tries = before.tries + 1
	}
	pause := maxPause
	if payload != PayloadPending { // Only an event helps the others, and it brings another state.
		pause = r.pause(lost.tries)
	}
	lost.until = time.Now().Add(pause)
	r.failed[k] = lost
	r.tellPayload(k)
}

// keep stores a record that was read when the metadata named the state at. When it is another state by
// now, the row waits for the event that says so, and is not asked for again without a pause: a watch
// that is down never says it. It is called with Reader.mu held.
func (r *Reader) keep(k Key, at mark, row decoded) {
	row.at, row.quick = time.Now(), 1
	if last, ok := r.rows[k]; ok && row.at.Sub(last.at) < 2*r.rest(last)+proven {
		row.quick = last.quick + 1
	}
	r.learn(k, row)
	if row.mark != at {
		r.lose(k, at, PayloadPending, "")
	}
}

// rest is how long a record that changes all the time is left alone. The writes of one operation are not that.
func (r *Reader) rest(row decoded) time.Duration {
	if row.quick <= 3 {
		return 0
	}
	return r.pause(row.quick - 3)
}

func (r *Reader) fail(k Key, at mark, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	payload, problem := PayloadFailed, problemFailed
	switch {
	case apierrors.IsForbidden(err):
		payload, problem = PayloadDenied, problemDenied
	case cluster.LoginRefused(err):
		payload, problem = PayloadLogin, problemLogin
	}
	r.lose(k, at, payload, problem)
}

// load reads the payloads that a list needs now. It answers no error for a record, only for the context.
func (r *Reader) load(ctx context.Context, scope Scope, stored marks) error {
	want := func() (keys []Key) {
		r.mu.Lock()
		defer r.mu.Unlock()
		now := time.Now()
		for k := range stored {
			if missing, until := r.missing(k, stored[k]); missing && !now.Before(until) {
				keys = append(keys, k)
			}
		}
		slices.SortFunc(keys, manifests.Key.Compare)
		return keys
	}
	// A record that went away meanwhile makes an older one the newest.
	for range 3 {
		keys := want()
		if r.paged(scope, len(keys), len(stored)) {
			// Another reader may bring them while this one waits for its turn.
			pays := func() bool { return r.paged(scope, len(want()), len(stored)) }
			from := ""
			for tries := 0; pays() && tries < maxPasses; tries++ {
				var done bool
				if from, done = r.pages(ctx, scope, from, func(k Key) map[int]mark { return stored[k] }, pays, func() {}); done {
					break
				}
				// A page that fails can hold one bad record, so its neighbours are read by name.
				some := want()
				r.named(ctx, some[:min(len(some), maxNamed)], func(k Key) map[int]mark { return stored[k] })
				if r.holds() || ctx.Err() != nil {
					break
				}
			}
			keys = want()
		}
		gone := r.named(ctx, keys, func(k Key) map[int]mark { return stored[k] })
		if ctx.Err() != nil {
			return ctx.Err()
		}
		r.current(stored)
		if len(gone) == 0 {
			return nil
		}
		for _, k := range gone {
			stored.drop(k, newestOf(stored[k]))
		}
	}
	return nil
}

// current takes over the state of records that changed after they were listed. A single answer hears of
// no later event, and it holds the newer record already.
func (r *Reader) current(stored marks) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, revisions := range stored {
		newest := newestOf(revisions)
		held, ok := r.rows[k]
		if lost, waits := r.failed[k]; ok && waits && lost.payload == PayloadPending && lost.mark == revisions[newest] && held.revision == newest {
			revisions[newest] = held.mark
		}
	}
}

// pages reads records in pages and keeps the ones that the metadata names as the newest. It stops when a
// page does not come, and answers where to go on and whether that was the end.
func (r *Reader) pages(ctx context.Context, scope Scope, from string, stored func(Key) map[int]mark, pays func() bool, between func()) (string, bool) {
	select {
	case r.paging <- struct{}{}:
		defer func() { <-r.paging }()
	case <-ctx.Done():
		return from, false
	}
	if !pays() {
		return "", true
	}
	options := r.store.options(scope)
	options.LabelSelector += ",status!=superseded"
	options.Limit, options.Continue = pageRecords, from
	for tries := 0; ; {
		next, err := r.page(ctx, scope, options, stored)
		switch {
		case ctx.Err() != nil:
			return options.Continue, false
		case errors.Is(err, errContinue):
			return "", false // What was read is kept, so another pass from the start decodes only the rest.
		case err != nil:
			if tries++; tries > 1 || !wait(ctx, r.pause(tries)) {
				return options.Continue, false
			}
			continue
		case next == "":
			return "", true
		}
		tries, options.Continue = 0, next
		between()
	}
}

func (r *Reader) page(ctx context.Context, scope Scope, options metav1.ListOptions, stored func(Key) map[int]mark) (string, error) {
	if err := r.enter(ctx); err != nil {
		return "", err
	}
	defer r.leave()
	page, next, err := r.store.list(ctx, r.from, scope.Namespace, options)
	if apierrors.IsGone(err) || apierrors.IsResourceExpired(err) {
		return "", errContinue
	}
	if err != nil {
		return "", r.store.failure(ctx, err)
	}
	for s := range page {
		if !s.of(scope) || ctx.Err() != nil {
			continue
		}
		marks := stored(s.key)
		if newestOf(marks) != s.revision {
			continue
		}
		r.mu.Lock()
		missing, until := r.missing(s.key, marks)
		r.mu.Unlock()
		if !missing || marks[s.revision] != s.mark && time.Now().Before(until) {
			continue
		}
		row := r.decode(s)
		r.mu.Lock()
		r.keep(s.key, marks[s.revision], row)
		r.mu.Unlock()
	}
	return next, nil
}

func wait(ctx context.Context, pause time.Duration) bool {
	timer := time.NewTimer(pause)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// named reads payloads by name and answers the keys whose record is gone.
func (r *Reader) named(ctx context.Context, keys []Key, stored func(Key) map[int]mark) (gone []Key) {
	r.mu.Lock()
	probing := r.hold.tries != 0
	r.mu.Unlock()
	if probing && len(keys) > 1 { // One read shows whether it is over.
		gone = r.named(ctx, keys[:1], stored)
		if keys = keys[1:]; r.holds() || ctx.Err() != nil {
			return gone
		}
	}
	var mu sync.Mutex
	failures := 0
	next := make(chan Key)
	var workers sync.WaitGroup
	for range min(maxReads, len(keys)) {
		workers.Go(func() {
			for k := range next {
				marks := stored(k)
				revision := newestOf(marks)
				if revision == 0 {
					continue
				}
				found, err := r.row(ctx, k, revision, marks[revision])
				mu.Lock()
				switch {
				case ctx.Err() != nil: // Its reader left, which says nothing about the cluster.
				case err != nil:
					failures++
				case !found:
					gone = append(gone, k)
				default:
					failures = 0
				}
				mu.Unlock()
			}
		})
	}
	for _, k := range keys {
		mu.Lock()
		stop := failures >= maxFailures
		mu.Unlock()
		if stop || ctx.Err() != nil {
			break
		}
		select {
		case next <- k:
		case <-ctx.Done():
		}
	}
	close(next)
	workers.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	switch {
	case ctx.Err() != nil || len(keys) == 0:
	case failures >= maxFailures, failures != 0 && r.hold.tries != 0:
		r.hold.tries++
		r.hold.until = time.Now().Add(r.pause(r.hold.tries))
	default:
		r.hold = outage{}
	}
	return gone
}

// row decodes one state of a record once, however many readers ask for it.
func (r *Reader) row(ctx context.Context, k Key, revision int, at mark) (bool, error) {
	for {
		r.mu.Lock()
		delete(r.due, k)
		if held, ok := r.rows[k]; at.mislabeled || ok && held.revision == revision && held.mark == at {
			r.mu.Unlock()
			return true, nil
		}
		busy, ok := r.loading[k]
		if !ok {
			r.loading[k] = make(chan struct{})
			r.mu.Unlock()
			break
		}
		r.mu.Unlock()
		select {
		case <-busy:
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
	s, found, err := r.record(ctx, k, revision, at)
	if err != nil && ctx.Err() == nil {
		r.fail(k, at, err)
	}
	var row decoded
	if found {
		row = r.decode(s)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	switch {
	case found:
		r.keep(k, at, row)
	case err == nil: // An event will say that it is gone.
		r.lose(k, at, PayloadPending, "")
	}
	close(r.loading[k])
	delete(r.loading, k)
	return found, err
}

// fill runs while at least one reader of a list is there.
func (r *Reader) fill(ctx context.Context, f *filler) {
	stored := func(k Key) map[int]mark {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.followed(k)
	}
	soon := func() {
		r.mu.Lock()
		keys, _ := r.changed(time.Now())
		r.mu.Unlock()
		if len(keys) > maxNamed {
			return // They are part of what is left after the pages.
		}
		r.named(ctx, keys, stored)
	}
	for ctx.Err() == nil {
		keys, scope, pause := r.plan(f)
		switch {
		case scope != nil:
			pays := func() bool { missing, releases := r.absent(*scope); return r.paged(*scope, len(missing), releases) }
			at := scope.Namespace + "/" + strings.Join(scope.Names, ",")
			next, done := r.pages(ctx, *scope, f.resume[at], stored, pays, soon)
			f.resume[at] = next
			// What no page held: an older record that became the newest. After a page that failed its
			// neighbours are read, and then the pages go on.
			rest, _ := r.absent(*scope)
			if !done {
				rest = rest[:min(len(rest), maxNamed)]
			}
			for some := range slices.Chunk(rest, maxNamed) {
				soon()
				if r.holds() || ctx.Err() != nil {
					break
				}
				r.named(ctx, some, stored)
			}
		case len(keys) != 0:
			r.named(ctx, keys, stored)
		default:
			timer := time.NewTimer(pause)
			select {
			case <-f.signal:
			case <-timer.C:
			case <-ctx.Done():
			}
			timer.Stop()
		}
	}
}

func (r *Reader) holds() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return time.Now().Before(r.hold.until)
}

// changed answers the releases that changed and are quiet since, and when the next one is. It is
// called with Reader.mu held.
func (r *Reader) changed(now time.Time) (keys []Key, pause time.Duration) {
	pause = time.Hour
	for k, since := range r.fresh {
		if quiet := settle - now.Sub(since); quiet > 0 {
			pause = min(pause, quiet)
			continue
		}
		if row, ok := r.rows[k]; ok {
			if quiet := row.at.Add(r.rest(row)).Sub(now); quiet > 0 {
				pause = min(pause, quiet)
				continue
			}
		}
		delete(r.fresh, k)
		if stored := r.followed(k); stored != nil {
			if missing, _ := r.missing(k, stored); missing {
				keys = append(keys, k)
				r.due[k] = struct{}{} // A row that is told before the read is claimed would only flicker.
				continue
			}
		}
		r.tellPayload(k)
	}
	slices.SortFunc(keys, manifests.Key.Compare)
	return keys, pause
}

// plan answers what to read next: some records by name, or a scope in pages, or how long to wait.
func (r *Reader) plan(f *filler) ([]Key, *Scope, time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	// An event shows that the cluster answers, so what changed does not wait for the end of an outage.
	urgent, pause := r.changed(now)
	if len(urgent) != 0 && len(urgent) <= maxNamed {
		return urgent, nil, 0
	}
	if held := r.hold.until.Sub(now); held > 0 {
		return nil, nil, min(pause, held)
	}
	var problems, rest []Key
	var widest *Scope
	most := 0
	for _, scope := range r.lists() {
		count, releases := 0, 0
		r.each(scope, func(k Key) {
			releases++
			stored := r.source(k)
			missing, until := r.missing(k, stored)
			if _, waits := r.fresh[k]; !missing || waits {
				return
			}
			if wait := until.Sub(now); wait > 0 {
				pause = min(pause, wait)
				return
			}
			count++
			switch stored[newestOf(stored)].status {
			case "failed", "pending-install", "pending-upgrade", "pending-rollback", "uninstalling", statusUnknown:
				if f.problems < maxNamed && len(problems) < maxNamed-f.problems {
					problems = append(problems, k)
				}
			}
			if len(rest) < maxNamed {
				rest = append(rest, k)
			}
		})
		if count > most && r.paged(scope, count, releases) {
			most, widest = count, &scope
		}
	}
	switch {
	case len(problems) != 0:
		f.problems += len(problems)
		return problems, nil, 0
	case widest != nil:
		return nil, widest, 0
	}
	return rest, nil, pause
}

// absent answers what is still missing in a scope and may be asked for, and how many releases it has.
func (r *Reader) absent(scope Scope) (keys []Key, releases int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	r.each(scope, func(k Key) {
		releases++
		stored := r.source(k)
		if _, waits := r.fresh[k]; waits {
			return
		}
		if missing, until := r.missing(k, stored); missing && !now.Before(until) {
			keys = append(keys, k)
		}
	})
	slices.SortFunc(keys, manifests.Key.Compare)
	return keys, releases
}

// lists answers the scopes that readers of lists have open, without the ones inside of another. It
// is called with Reader.mu held.
func (r *Reader) lists() (scopes []Scope) {
	for f := range r.follows {
		for w := range f.readers {
			for i, joined := range w.follows {
				if joined != f || !w.payloads || slices.ContainsFunc(scopes, func(s Scope) bool { return s.covers(w.scopes[i]) }) {
					continue
				}
				scopes = slices.DeleteFunc(scopes, w.scopes[i].covers)
				scopes = append(scopes, w.scopes[i])
			}
		}
	}
	return scopes
}

// each visits what the open watches know of a scope. It is called with Reader.mu held.
func (r *Reader) each(scope Scope, visit func(Key)) {
	for f := range r.follows {
		if f.marks == nil || !f.scope.covers(scope) {
			continue
		}
		for k := range f.marks {
			if scope.has(k) {
				visit(k)
			}
		}
		return
	}
}

// source answers what the watch that heard last knows of a release. Two that overlap can know different
// states, and a payload that is asked for by one and then by the other would never be there. It is called
// with Reader.mu held.
func (r *Reader) source(k Key) map[int]mark {
	var best *follow
	for f := range r.follows {
		if f.marks[k] == nil {
			continue
		}
		if best == nil || f.live && !best.live || f.live == best.live && f.lost.After(best.lost) {
			best = f
		}
	}
	if best == nil {
		return nil
	}
	return best.marks[k]
}

// followed answers a copy of it.
func (r *Reader) followed(k Key) map[int]mark { return maps.Clone(r.source(k)) }
