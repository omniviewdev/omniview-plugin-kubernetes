package releases

import (
	"context"
	"errors"
	"maps"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// Helm writes several records for one operation. Changes this close together are one.
	settle = 250 * time.Millisecond
	// A stream that lasted this long worked. The API server ends every one after a while.
	proven = 10 * time.Second
	// Attempts in a row that fail before the reader is told that its rows are old.
	quietAttempts = 1
	// A watch that is accepted answers at once. One that says nothing is behind something that holds it back.
	maxOpening = 30 * time.Second
)

// ErrNotFollowed says that the person may list the records of a scope and not watch them.
var ErrNotFollowed = errors.New("watching the storage of Helm is not permitted")

// follow is one metadata watch. Every reader of its scope, or of a part of it, shares it,
// and it ends with the last of them. Its fields below ready are guarded by Reader.mu.
type follow struct {
	scope   Scope
	stop    context.CancelFunc
	ready   chan struct{} // the first answer is in, or there is none
	settled bool
	readers map[*Watch]struct{}
	marks   marks
	// live is true while the stream is open: only then does marks say what is stored now.
	live bool
	// lost is when the stream ended, and stale is that time once it did not come back.
	lost, stale time.Time
	err         error
}

// Watch is one reader of the index. It hears which releases changed, never a payload.
type Watch struct {
	reader *Reader
	scopes []Scope
	// payloads says that the reader shows more than the labels, so they are read for it.
	payloads bool
	signal   chan struct{}
	// The rest is guarded by Reader.mu.
	follows []*follow // one for each scope
	changed map[Key]time.Time
	stale   time.Time // as it was last told
	poked   bool
	// Denied names the namespaces that refused the read while others answered. It does not change after Follow.
	Denied []string
}

// Follow opens, or joins, one metadata watch for each scope. The caller must Close it.
func (r *Reader) Follow(ctx context.Context, scopes []Scope, payloads bool) (*Watch, error) {
	for _, scope := range scopes {
		if err := scope.check(); err != nil {
			return nil, err
		}
	}
	w := &Watch{reader: r, scopes: scopes, payloads: payloads, signal: make(chan struct{}, 1), changed: make(map[Key]time.Time), follows: make([]*follow, len(scopes))}
	r.mu.Lock()
	for i := range scopes {
		r.join(w, i, nil)
	}
	r.mu.Unlock()
	var refused error
	for i, scope := range scopes {
		f, err := w.answer(ctx, i)
		switch {
		case err != nil:
		case f.marks != nil || f.err == nil:
		case apierrors.IsForbidden(f.err) && scope.Namespace != "":
			refused = f.err
			w.Denied = append(w.Denied, scope.Namespace)
		default:
			err = f.err
		}
		if err != nil {
			w.Close()
			return nil, err
		}
	}
	if refused != nil && len(w.Denied) == len(scopes) {
		w.Close()
		return nil, refused
	}
	if payloads {
		r.mu.Lock()
		if r.filling == nil {
			ctx, stop := context.WithCancel(context.Background())
			r.filling = &filler{stop: stop, signal: make(chan struct{}, 1), resume: make(map[string]string)}
			go r.fill(ctx, r.filling)
		}
		r.wakeFill()
		r.mu.Unlock()
	}
	return w, nil
}

// answer waits for the first answer in a scope. Meanwhile another watch can take the scope over.
func (w *Watch) answer(ctx context.Context, i int) (follow, error) {
	for {
		w.reader.mu.Lock()
		f := w.follows[i]
		if f.settled {
			state := follow{marks: f.marks, err: f.err}
			w.reader.mu.Unlock()
			return state, nil
		}
		w.reader.mu.Unlock()
		select {
		case <-f.ready:
		case <-ctx.Done():
			return follow{}, ctx.Err()
		}
	}
}

// join is called with Reader.mu held. A wider watch serves a reader once it has answered: until then
// nobody knows whether it will, and a person can have rights in the narrower scope alone. seed is what
// is known already.
func (r *Reader) join(w *Watch, i int, seed marks) {
	scope := w.scopes[i]
	for f := range r.follows {
		if f.scope.covers(scope) && (f.live || f.marks != nil && seed == nil || scope.covers(f.scope)) {
			w.follows[i] = f
			f.readers[w] = struct{}{}
			return
		}
	}
	ctx, stop := context.WithCancel(context.Background())
	f := &follow{scope: scope, stop: stop, ready: make(chan struct{}), readers: map[*Watch]struct{}{w: {}}, marks: seed}
	if seed != nil {
		f.lost = time.Now()
		f.answered()
	}
	w.follows[i] = f
	r.follows[f] = struct{}{}
	go func() {
		defer stop()
		err := r.track(ctx, f)
		r.mu.Lock()
		defer r.mu.Unlock()
		f.live = false
		_, open := r.follows[f]
		delete(r.follows, f)
		if open && (apierrors.IsForbidden(err) || errors.Is(err, ErrNotFollowed)) {
			r.narrow(f)
		}
		f.err = err
		f.answered()
		for reader := range f.readers {
			reader.wake()
		}
	}()
}

// narrow gives readers of a part of a refused scope a watch of their own. It is called with Reader.mu held.
func (r *Reader) narrow(f *follow) {
	for w := range f.readers {
		left := false
		for i, joined := range w.follows {
			switch {
			case joined != f:
			case w.scopes[i].covers(f.scope):
				left = true
			default:
				seed := make(marks)
				for k, stored := range f.marks {
					if w.scopes[i].has(k) {
						seed[k] = maps.Clone(stored)
					}
				}
				r.join(w, i, seed)
			}
		}
		if !left {
			delete(f.readers, w)
		}
	}
}

// widen moves the readers of narrower watches to one that serves them all. It is called with Reader.mu held.
func (r *Reader) widen(f *follow) {
	for g := range r.follows {
		if g == f || !f.scope.covers(g.scope) {
			continue
		}
		for w := range g.readers {
			for i, joined := range w.follows {
				if joined != g {
					continue
				}
				w.follows[i] = f
				f.readers[w] = struct{}{}
				if g.marks == nil {
					continue // It has no rows yet, so nothing changed for it.
				}
				for k, stored := range f.marks {
					if w.scopes[i].has(k) && !maps.Equal(stored, g.marks[k]) {
						w.tell(k)
					}
				}
				for k := range g.marks {
					if f.marks[k] == nil && w.scopes[i].has(k) {
						w.tell(k)
					}
				}
			}
			w.wake()
		}
		clear(g.readers)
		delete(r.follows, g)
		g.answered()
		g.stop()
	}
}

// answered is called with Reader.mu held.
func (f *follow) answered() {
	if !f.settled {
		f.settled = true
		close(f.ready)
	}
}

// Poke ends a Next that waits, without any change of a record.
func (w *Watch) Poke() {
	w.reader.mu.Lock()
	defer w.reader.mu.Unlock()
	w.poked = true
	w.wake()
}

func (w *Watch) wake() {
	select {
	case w.signal <- struct{}{}:
	default:
	}
}

// tell is called with Reader.mu held.
func (w *Watch) tell(k Key) {
	if _, ok := w.changed[k]; !ok {
		w.changed[k] = time.Now()
	}
	w.wake()
}

func (r *Reader) wakeFill() {
	if r.filling != nil {
		select {
		case r.filling.signal <- struct{}{}:
		default:
		}
	}
}

func (w *Watch) Close() {
	r := w.reader
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, f := range w.follows {
		if delete(f.readers, w); len(f.readers) == 0 {
			// Nobody may join a watch that is ending.
			delete(r.follows, f)
			f.stop()
		}
	}
	if r.filling != nil && len(r.lists()) == 0 {
		r.filling.stop()
		r.filling = nil
		clear(r.fresh)
		clear(r.due)
	}
}

// Stored is every release of the scopes. Changes heard before it are part of it.
func (w *Watch) Stored() []Key {
	w.reader.mu.Lock()
	defer w.reader.mu.Unlock()
	clear(w.changed)
	keys := make(map[Key]struct{})
	for i, f := range w.follows {
		for k := range f.marks {
			if w.scopes[i].has(k) {
				keys[k] = struct{}{}
			}
		}
	}
	return slices.SortedFunc(maps.Keys(keys), manifests.Key.Compare)
}

// Rows answers what is known now of the keys that are still stored. It reads nothing.
func (w *Watch) Rows(keys []Key) []Row {
	w.reader.mu.Lock()
	defer w.reader.mu.Unlock()
	rows := make([]Row, 0, len(keys))
	for _, k := range keys {
		stored := w.revisions(k)
		switch {
		case stored == nil:
		case w.payloads:
			rows = append(rows, w.reader.shown(k, stored))
		default:
			revision := newestOf(stored)
			rows = append(rows, w.reader.stamped(labeled(k, revision, stored[revision], PayloadSkipped, "")))
		}
	}
	return rows
}

// Stale answers since when the rows may be old, or the zero time.
func (w *Watch) Stale() time.Time {
	w.reader.mu.Lock()
	defer w.reader.mu.Unlock()
	return w.since()
}

// since is called with Reader.mu held.
func (w *Watch) since() (stale time.Time) {
	for _, f := range w.follows {
		if !f.stale.IsZero() && (stale.IsZero() || f.stale.Before(stale)) {
			stale = f.stale
		}
	}
	return stale
}

// revisions is called with Reader.mu held.
func (w *Watch) revisions(k Key) map[int]mark {
	for i, f := range w.follows {
		if held := f.marks[k]; held != nil && w.scopes[i].has(k) {
			return held
		}
	}
	return nil
}

// Next waits for the releases that changed, or for a change of Stale or a Poke, which can come without any.
// It ends with the error of a watch that ended.
func (w *Watch) Next(ctx context.Context) ([]Key, error) {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		keys, told, pause, err := w.take()
		if err != nil || told || len(keys) != 0 {
			return keys, err
		}
		timer.Reset(pause)
		select {
		case <-w.signal:
		case <-timer.C:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// take answers the changes that are ready to be told, and how long to wait for the others.
func (w *Watch) take() (keys []Key, told bool, pause time.Duration, err error) {
	r := w.reader
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, f := range w.follows {
		if f.err != nil && (f.marks != nil || !slices.Contains(w.Denied, w.scopes[i].Namespace)) {
			return nil, false, 0, f.err
		}
	}
	told, w.poked = w.poked, false
	if stale := w.since(); !stale.Equal(w.stale) {
		w.stale, told = stale, true
	}
	pause = time.Hour
	now := time.Now()
	for k, since := range w.changed {
		wait := settle - now.Sub(since)
		if stored := w.revisions(k); w.payloads && stored != nil {
			// Its payload is on the way. A row without it would only flicker.
			_, soon := r.fresh[k]
			_, due := r.due[k]
			if soon || due || r.loading[k] != nil {
				wait = patience - now.Sub(since)
			}
		}
		if wait > 0 {
			pause = min(pause, wait)
			continue
		}
		keys = append(keys, k)
		delete(w.changed, k)
		if w.revisions(k) == nil {
			delete(r.rows, k)
			delete(r.failed, k)
		}
	}
	slices.SortFunc(keys, manifests.Key.Compare)
	return keys, told, pause, nil
}

// held copies what an open watch knows of a scope.
func (r *Reader) held(scope Scope) (marks, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for f := range r.follows {
		if !f.live || !f.scope.covers(scope) {
			continue
		}
		out := make(marks)
		for k, stored := range f.marks {
			if scope.has(k) {
				out[k] = maps.Clone(stored)
			}
		}
		return out, true
	}
	return nil, false
}

// track lists a scope once and then watches it. It lists again only when the API server no
// longer has the changes since the last event. An outage never ends it: its readers hear since
// when their rows are old, and then that they are not any more.
func (r *Reader) track(ctx context.Context, f *follow) error {
	version, attempts, refusals, failures := "", 0, 0, 0
	for {
		if joined, err := r.joinShared(ctx, f); !errors.Is(err, cluster.ErrNotShared) {
			return err
		} else if joined {
			version = "" // It is from before the shared watch, which knew better.
		}
		var err error
		if version == "" {
			var found marks
			found, version, err = r.scan(ctx, f.scope)
			switch {
			case err == nil:
				r.forget(f.scope, found)
				r.replace(f, found)
			case apierrors.IsForbidden(err), errors.Is(err, ErrTooMany):
				return err
			case r.first(f) && !apierrors.IsUnauthorized(err):
				return err
			}
		}
		if err == nil {
			started := time.Now()
			var heard bool
			version, heard, err = r.stream(ctx, f, version)
			if apierrors.IsForbidden(err) {
				return ErrNotFollowed
			}
			switch lasted := time.Since(started) > proven; {
			case lasted && err == nil:
				attempts, refusals = 0, 0
				continue
			case lasted:
				attempts, refusals = 0, 0
			case heard: // It works, and ends too soon to be opened again at once.
				attempts, refusals = min(attempts, 3), 0
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		switch {
		case apierrors.IsUnauthorized(err):
			// A login helper can renew an expired login after the first refusal.
			if refusals++; refusals > 1 {
				return apierrors.NewUnauthorized("cluster authentication required")
			}
		case apierrors.IsGone(err), apierrors.IsResourceExpired(err):
			version = ""
		}
		if failures++; err == nil {
			failures = 0
		}
		if failures > quietAttempts {
			r.outdated(f)
		}
		attempts++
		if !wait(ctx, r.pause(attempts)) {
			return ctx.Err()
		}
	}
}

// joinShared follows the storage objects that another reader of the connection holds, for as long as it does. The
// records are in the same objects, so nothing is asked of the cluster meanwhile.
func (r *Reader) joinShared(ctx context.Context, f *follow) (synced bool, _ error) {
	first := make(marks)
	defer func() {
		if synced {
			r.mu.Lock()
			f.live, f.lost = false, time.Now()
			r.mu.Unlock()
		}
	}()
	_ = r.from.Join(ctx, cluster.Query{Kind: r.store.kind, Namespace: f.scope.Namespace}, func(event cluster.Event) error {
		switch {
		case event.Synced:
			synced = true
			r.forget(f.scope, first)
			r.replace(f, first)
			r.lives(f)
			first = nil
		case event.Gone != nil:
			// The name is the identity of a revision, and what is gone needs no other field.
			r.gone(f, *event.Gone)
		default:
			object := r.store.metadata(event.Set)
			if object == nil {
				return nil
			}
			if synced {
				r.apply(f, watch.Modified, object)
			} else if k, revision, at, ok := markOf(object, f.scope); ok {
				first.set(k, revision, at)
			}
		}
		return nil
	})
	if ctx.Err() != nil {
		return synced, ctx.Err()
	}
	return synced, cluster.ErrNotShared // Whatever ended it, the index goes on with a watch of its own.
}

func (r *Reader) gone(f *follow, ref cluster.Ref) {
	name, version, ok := cutLast(strings.TrimPrefix(ref.Name, storagePrefix), ".v")
	revision, err := strconv.Atoi(version)
	k := Key{Namespace: ref.Namespace, Name: name}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, had := f.marks[k][revision]; !ok || err != nil || !had {
		return
	}
	f.marks.drop(k, revision)
	r.tell(f, k)
}

// lives says that a follow hears every change from now on.
func (r *Reader) lives(f *follow) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, open := r.follows[f]; open {
		f.live = true
		if !f.stale.IsZero() {
			f.stale = time.Time{}
			for w := range f.readers {
				w.wake()
			}
		}
		r.widen(f)
	}
	f.answered()
}

func (r *Reader) outdated(f *follow) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if f.stale.IsZero() {
		f.stale = f.lost
		for w := range f.readers {
			w.wake()
		}
	}
}

func (r *Reader) first(f *follow) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return f.marks == nil
}

// replace tells the readers what differs between the last known state and a new list.
func (r *Reader) replace(f *follow, found marks) {
	r.mu.Lock()
	defer r.mu.Unlock()
	before := f.marks
	f.marks = found
	f.lost = time.Now()
	if before == nil {
		// The rows do not wait for the watch. A refusal of it is told after them.
		f.answered()
		return // Its readers take the first state as a whole.
	}
	for k, stored := range found {
		if !maps.Equal(before[k], stored) {
			r.tell(f, k)
		}
	}
	for k := range before {
		if _, ok := found[k]; !ok {
			r.tell(f, k)
		}
	}
}

// tell is called with Reader.mu held.
func (r *Reader) tell(f *follow, k Key) {
	for w := range f.readers {
		for i, joined := range w.follows {
			if joined != f || !w.scopes[i].has(k) {
				continue
			}
			w.tell(k)
			if w.payloads && f.marks[k] != nil {
				r.fresh[k] = time.Now()
				r.wakeFill()
			}
		}
	}
}

// tellPayload is called with Reader.mu held.
func (r *Reader) tellPayload(k Key) {
	for f := range r.follows {
		for w := range f.readers {
			if w.payloads && w.revisions(k) != nil {
				w.tell(k)
			}
		}
	}
}

// stream applies events until the API server ends the watch, and answers where to go on.
func (r *Reader) stream(ctx context.Context, f *follow, version string) (last string, heard bool, err error) {
	options := r.store.options(f.scope)
	options.ResourceVersion, options.AllowWatchBookmarks = version, true
	// The API server asks for the right when a watch opens and never again, and can keep it for an hour. The next one goes
	// on from the version, so it needs no list. The spread keeps the readers of one cluster apart.
	options.TimeoutSeconds = new(int64(300 + rand.IntN(300)))
	opening, cancel := context.WithCancel(ctx)
	defer cancel()
	late := time.AfterFunc(maxOpening, cancel)
	events, err := r.from.Metadata().Resource(r.store.resource).Namespace(f.scope.Namespace).Watch(opening, options)
	late.Stop()
	if err == nil {
		defer events.Stop()
	} else if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
		return version, false, err
	}
	if err != nil {
		r.mu.Lock()
		f.answered()
		r.mu.Unlock()
		return version, false, err
	}
	r.lives(f)
	defer func() {
		r.mu.Lock()
		f.live, f.lost = false, time.Now()
		r.mu.Unlock()
	}()
	for {
		select {
		case <-ctx.Done():
			return version, heard, ctx.Err()
		case event, ok := <-events.ResultChan():
			if !ok {
				return version, heard, nil
			}
			if event.Type == watch.Error {
				return version, heard, apierrors.FromObject(event.Object)
			}
			object, ok := event.Object.(*metav1.PartialObjectMetadata)
			if !ok {
				return version, heard, ErrUnavailable
			}
			version, heard = object.ResourceVersion, true
			if event.Type != watch.Bookmark {
				r.apply(f, event.Type, object)
			}
		}
	}
}

func (r *Reader) apply(f *follow, change watch.EventType, object *metav1.PartialObjectMetadata) {
	k, revision, at, ok := markOf(object, f.scope)
	if !ok {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	held, had := f.marks[k][revision]
	switch {
	case change == watch.Deleted && had && held.uid == at.uid:
		f.marks.drop(k, revision)
	case change == watch.Deleted, had && held == at:
		return
	default:
		f.marks.set(k, revision, at)
	}
	r.tell(f, k)
}
