package manifests

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"slices"
	"strconv"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// Changes that come within this time are told together.
	settle = 250 * time.Millisecond
	// A watch that lasted this long worked, so the next failure is another one.
	proven = 10 * time.Second
)

const (
	tableOpening tableState = iota
	tableLive
	tableDenied
	tableNotServed
	tableLogin
	tableLost // the cluster does not answer; it is asked again
)

// tableState says what a table can answer.
type tableState int

// board is what one reader knows of live objects through shared watches. Its tables hold the objects of
// those watches, not copies. Every table ends with the board.
type board struct {
	// once says that nothing is followed, so that a right to watch is not asked for.
	once bool
	from cluster.Connection
	ctx  context.Context
	stop context.CancelFunc
	// poke is called once for changes that come close together.
	poke  func()
	pause func(int) time.Duration

	mu      sync.Mutex
	tables  map[cluster.Query]*table
	changed map[cluster.Ref]struct{}
	// turned says that a table can answer something else as a whole.
	turned bool
	turns  chan struct{}
	timer  *time.Timer
	// prints is the template of each ReplicaSet by its UID, which never gets another one. Only the reader has it.
	prints map[string]Print
}

// Key names what a tool installed, such as a release, and an object of one kind.
type Key struct{ Namespace, Name string }

func (k Key) Compare(other Key) int {
	return cmp.Or(cmp.Compare(k.Namespace, other.Namespace), cmp.Compare(k.Name, other.Name))
}

type table struct {
	query cluster.Query
	once  bool
	stop  context.CancelFunc
	state tableState
	since time.Time
	// asking says that a follow of it runs, and answered when the last one said something.
	asking   bool
	answered time.Time
	// held is nil while no watch answers.
	held *shelf
}

func newBoard(ctx context.Context, from cluster.Connection, pause func(int) time.Duration, poke func()) *board {
	b := &board{from: from, poke: poke, pause: pause, tables: make(map[cluster.Query]*table), changed: make(map[cluster.Ref]struct{}), prints: make(map[string]Print), turns: make(chan struct{}, 1)}
	b.ctx, b.stop = context.WithCancel(ctx)
	return b
}

func (b *board) close() {
	b.stop()
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.timer != nil {
		b.timer.Stop()
	}
}

func (b *board) open(q cluster.Query) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.tables[q] != nil || b.tables[cluster.Query{Kind: q.Kind}] != nil {
		return
	}
	ctx, stop := context.WithCancel(b.ctx)
	t := &table{query: q, once: b.once, stop: stop, since: time.Now(), asking: true}
	b.tables[q] = t
	go b.follow(ctx, q, t)
}

// retry asks again for what was refused, when somebody wants to know. Nobody tells when a right or a login comes back.
func (b *board) retry(i Interest) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for q, t := range b.tables {
		if age, asks := i.old(t.state == tableLogin); !asks || t.asking || t.state != tableDenied && t.state != tableLogin || time.Since(t.answered) < age {
			continue
		}
		t.stop()
		ctx, stop := context.WithCancel(b.ctx)
		t.stop, t.asking = stop, true
		go b.follow(ctx, q, t)
	}
}

// refusedAt answers since when nobody asked again for a kind that was refused, and zero where none was.
func (b *board) refusedAt() (oldest time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, t := range b.tables {
		if t.state == tableDenied && (oldest.IsZero() || t.answered.Before(oldest)) {
			oldest = t.answered
		}
	}
	return oldest
}

func (b *board) drop(q cluster.Query) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if t := b.tables[q]; t != nil {
		t.stop()
		delete(b.tables, q)
	}
}

// follow ends for a refusal that asking again does not change. After an outage it asks again, with a growing pause.
func (b *board) follow(ctx context.Context, q cluster.Query, t *table) {
	for tries, refusals := 0, 0; ; {
		first := newShelf(q.Kind)
		synced := false
		started := time.Now()
		err := b.from.Follow(ctx, q, func(event cluster.Event) error {
			b.mu.Lock()
			defer b.mu.Unlock()
			switch {
			case ctx.Err() != nil:
				return ctx.Err()
			case event.Synced:
				synced, refusals = true, 0
				t.held = first
				b.turn(t, tableLive)
			case !synced:
				first.apply(event)
			default:
				b.changed[cluster.Ref{Kind: q.Kind, Namespace: first.apply(event).Namespace, Name: nameOf(event)}] = struct{}{}
				b.tell()
			}
			return nil
		})
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, cluster.ErrMoved) {
			continue // The table answers until the wider watch does.
		}
		state := tableLost
		switch {
		case apierrors.IsForbidden(err):
			state = tableDenied
		case errors.Is(err, cluster.ErrNotServed):
			state = tableNotServed
		case cluster.LoginRefused(err):
			// A login helper can renew an expired login after the first refusal.
			if refusals++; refusals > 1 || b.once {
				state = tableLogin
			}
		}
		b.mu.Lock()
		t.held = nil
		b.turn(t, state)
		t.asking, t.answered = state == tableLost, time.Now()
		b.mu.Unlock()
		if state != tableLost {
			return
		}
		if time.Since(started) > proven { // It worked, so this is another outage.
			tries = 0
		}
		if tries++; !wait(ctx, b.pause(tries)) {
			return
		}
	}
}

// turn is called with board.mu held.
func (b *board) turn(t *table, state tableState) {
	if t.state != state {
		t.state, t.since = state, time.Now()
	}
	b.turned = true
	select {
	case b.turns <- struct{}{}:
	default:
	}
	b.tell()
}

// tell is called with board.mu held.
func (b *board) tell() {
	if b.timer == nil {
		b.timer = time.AfterFunc(settle, func() {
			b.mu.Lock()
			b.timer = nil
			b.mu.Unlock()
			if b.ctx.Err() == nil {
				b.poke()
			}
		})
	}
}

// take answers what changed since the last call.
func (b *board) take() (changed map[cluster.Ref]struct{}, turned bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	changed, turned = b.changed, b.turned
	b.changed, b.turned = make(map[cluster.Ref]struct{}), false
	return changed, turned
}

// wait ends when every table has its first answer, or after the limit.
func (b *board) wait(ctx context.Context, limit time.Duration) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	for !b.settled() {
		select {
		case <-b.turns:
		case <-ctx.Done():
			return
		}
	}
}

func (b *board) settled() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, t := range b.tables {
		if t.state == tableOpening {
			return false
		}
	}
	return true
}

// silent answers what gave no answer, by name, and how many tables there are. A refusal is an answer.
func (b *board) silent() (names []string, tables int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for q, t := range b.tables {
		if t.state == tableOpening || t.state == tableLost || t.state == tableLogin {
			names = append(names, q.String())
		}
	}
	slices.Sort(names)
	return names, len(b.tables)
}

func nameOf(event cluster.Event) string {
	if event.Gone != nil {
		return event.Gone.Name
	}
	return event.Set.GetName()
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

func fieldsAt(fields map[string]any, path ...string) map[string]any {
	value, _, _ := unstructured.NestedFieldNoCopy(fields, path...)
	out, _ := value.(map[string]any)
	return out
}

func listAt(fields map[string]any, path ...string) []any {
	value, _, _ := unstructured.NestedFieldNoCopy(fields, path...)
	out, _ := value.([]any)
	return out
}

func textAt(fields map[string]any, path ...string) string {
	value, _, _ := unstructured.NestedFieldNoCopy(fields, path...)
	out, _ := value.(string)
	return out
}

func numberAt(fields map[string]any, path ...string) int64 {
	n, _, _ := unstructured.NestedInt64(fields, path...)
	return n
}

func controllerOf(object *unstructured.Unstructured) string {
	for _, item := range listAt(object.Object, "metadata", "ownerReferences") {
		if owner, _ := item.(map[string]any); owner["controller"] == true {
			return textAt(owner, "uid")
		}
	}
	return ""
}

// covering is called with board.mu held.
func (b *board) covering(kind cluster.Kind, namespace string) *table {
	if t := b.tables[cluster.Query{Kind: kind}]; t != nil {
		return t
	}
	return b.tables[cluster.Query{Kind: kind, Namespace: namespace}]
}

func needsList(q cluster.Query, once bool) string {
	out := "list and watch " + q.String()
	if once {
		out = "list " + q.String()
	}
	if q.Namespace != "" {
		out += " in " + q.Namespace
	}
	return out
}

// gap says why a table cannot answer, and is empty when it can.
type gap struct{ needs, reason string }

func (g gap) none() bool { return g == gap{} }

func (g gap) object() map[string]any {
	if g.needs != "" {
		return map[string]any{"state": "denied", "needs": g.needs}
	}
	return map[string]any{"state": "unknown", "reason": g.reason}
}

const (
	reasonLogin   = "The cluster did not accept the login."
	reasonOpening = "The cluster has not answered yet."
)

func (t *table) gap(kind cluster.Kind) gap {
	switch {
	case t == nil:
		return gap{reason: "This read does not follow " + kind.String() + " here. It follows at most " + strconv.Itoa(maxQueries) + " kinds and namespaces."}
	case t.state == tableOpening:
		return gap{reason: reasonOpening}
	case t.state == tableDenied:
		return gap{needs: needsList(t.query, t.once)}
	case t.state == tableNotServed:
		return gap{reason: "The cluster does not serve " + kind.String() + "."}
	case t.state == tableLogin:
		return gap{reason: reasonLogin}
	case t.state == tableLost:
		return gap{reason: "The Kubernetes API does not answer since " + t.since.UTC().Format(time.RFC3339) + "."}
	}
	return gap{}
}

// find answers one object and whether it is there, unless the gap says why nobody knows. Of one that is not there
// it answers only since when.
func (b *board) find(kind cluster.Kind, k Key) (found seen, there bool, _ gap) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.covering(kind, k.Namespace)
	if g := t.gap(kind); !g.none() {
		return seen{}, false, g
	}
	if found, there = t.held.objects[k]; !there {
		found.at = t.since
	}
	return found, there, gap{}
}

// ownedBy answers the objects of a kind with one controller, by name.
func (b *board) ownedBy(kind cluster.Kind, namespace, uid string) ([]seen, gap) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.covering(kind, namespace)
	if g := t.gap(kind); !g.none() {
		return nil, g
	}
	out := slices.AppendSeq(make([]seen, 0, len(t.held.owned[uid])), maps.Values(t.held.owned[uid]))
	sortSeen(out)
	return out, gap{}
}

// within answers every object of a kind in a namespace, by name.
func (b *board) within(kind cluster.Kind, namespace string) ([]seen, gap) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.covering(kind, namespace)
	if g := t.gap(kind); !g.none() {
		return nil, g
	}
	var out []seen
	for k, object := range t.held.objects {
		if k.Namespace == namespace {
			out = append(out, object)
		}
	}
	sortSeen(out)
	return out, gap{}
}

func sortSeen(objects []seen) {
	slices.SortFunc(objects, func(a, b seen) int { return cmp.Compare(a.object.GetName(), b.object.GetName()) })
}
