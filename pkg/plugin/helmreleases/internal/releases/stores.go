package releases

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// A second storage that held nothing is not looked at again for this long. Pages that open together ask once.
	emptyFor = time.Minute
	// Rows that are there wait this long for the second storage and no longer.
	lookFor = 3 * time.Second
)

// Stores is every release of one connection, in both kinds of object that Helm can store releases in.
//
// Hardly any cluster uses both, so only the first is always read and followed: the one that Helm itself is set to,
// Secrets unless HELM_DRIVER says otherwise. Of the second a read asks once for the metadata of what carries Helm's
// label, which the API server answers from its cache and which is empty nearly everywhere. Only when something is
// there it is read and followed as the first one is. So a release that is the first one in the second storage is not
// heard of while a list is open; the next list finds it.
type Stores struct {
	*Reader // the first storage, and what is open of either
	second  *Reader

	// looking has one look at a time, so that the next one finds what it learned.
	looking chan struct{}
	mu      sync.Mutex
	looks   []look
}

// look is what a read of the second storage found.
type look struct {
	scope Scope
	until time.Time
	err   error // nil: nothing is stored there
}

// Open answers the releases of a connection. configMaps says that Helm is set to store them in ConfigMaps.
func Open(from host.Connection, configMaps bool) *Stores {
	first, second := inSecrets, inConfigMaps
	if configMaps {
		first, second = second, first
	}
	s := &Stores{Reader: New(from, first), second: New(from, second), looking: make(chan struct{}, 1)}
	// The bounds hold for the connection, not for each storage.
	s.second.reads, s.second.paging, s.second.actions = s.reads, s.paging, s.actions
	s.whole = s.Describe
	return s
}

// look answers whether the second storage is worth a read: something is there, or an open watch knows.
func (s *Stores) look(ctx context.Context, scope Scope) (bool, error) {
	if _, open := s.second.held(scope); open {
		return true, nil // It costs nothing to ask.
	}
	select {
	case s.looking <- struct{}{}:
		defer func() { <-s.looking }()
	case <-ctx.Done():
		return false, ctx.Err()
	}
	now := time.Now()
	s.mu.Lock()
	s.looks = slices.DeleteFunc(s.looks, func(l look) bool { return now.After(l.until) })
	i := slices.IndexFunc(s.looks, func(l look) bool { return l.scope.covers(scope) })
	var known look
	if i >= 0 {
		known = s.looks[i]
	}
	s.mu.Unlock()
	if i >= 0 {
		return false, known.err
	}
	options := s.second.store.options(scope)
	options.ResourceVersion = "0" // What the API server has in memory is new enough, and costs it no read of its storage.
	page, err := s.from.Metadata().Resource(s.second.store.resource).Namespace(scope.Namespace).List(ctx, options)
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if err != nil {
		err = s.second.store.failure(ctx, err)
	} else {
		for i := range page.Items {
			if _, _, _, ok := markOf(&page.Items[i], scope); ok {
				return true, nil
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.looks = append(s.looks, look{scope, now.Add(emptyFor), err})
	return false, err
}

// unseen says for a person why releases of the second storage can be missing.
func (s *Stores) unseen(err error) string {
	name := s.second.store.name
	switch {
	case apierrors.IsForbidden(err), errors.Is(err, ErrNotFollowed):
		return "Releases that Helm stores in " + name + " are not listed: reading " + name + " is not permitted."
	default:
		return "Releases that Helm stores in " + name + " are not listed: " + name + " could not be read."
	}
}

// List answers the latest revision of each release in a scope, by namespace and name. missed says what of the
// second storage could not be read.
func (s *Stores) List(ctx context.Context, scope Scope) (rows []Row, missed string, _ error) {
	return s.each(ctx, scope, (*Reader).List)
}

// Index answers the same rows from the labels alone.
func (s *Stores) Index(ctx context.Context, scope Scope) (rows []Row, missed string, _ error) {
	return s.each(ctx, scope, (*Reader).Index)
}

func (s *Stores) each(ctx context.Context, scope Scope, read func(*Reader, context.Context, Scope) ([]Row, error)) ([]Row, string, error) {
	rows, err := read(s.Reader, ctx, scope)
	if err != nil {
		return nil, "", err
	}
	looking, cancel := context.WithTimeout(ctx, lookFor)
	found, err := s.look(looking, scope)
	cancel()
	var more []Row
	if found {
		more, err = read(s.second, ctx, scope)
	}
	switch {
	case ctx.Err() != nil:
		return nil, "", ctx.Err()
	case err != nil:
		return rows, s.unseen(err), nil
	}
	return together(rows, more), "", nil
}

// Gap is a storage that does not answer in a namespace, or in all of them where that is empty.
type Gap struct {
	Namespace string
	Resource  string // as Kubernetes names it in a rule
	Refused   bool   // and not only silent
}

// Gaps reads the labels of both storages again, and answers what gave none.
func (s *Stores) Gaps(ctx context.Context, scopes []Scope) ([]Gap, error) {
	var gaps []Gap
	for _, scope := range scopes {
		_, err := s.Reader.Index(ctx, scope)
		looking, cancel := context.WithTimeout(ctx, lookFor)
		found, second := s.look(looking, scope)
		cancel()
		if found {
			_, second = s.second.Index(ctx, scope)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		for _, answer := range []struct {
			of  *storage
			err error
		}{{s.store, err}, {s.second.store, second}} {
			if answer.err != nil {
				gaps = append(gaps, Gap{scope.Namespace, answer.of.resource.Resource, apierrors.IsForbidden(answer.err) || errors.Is(answer.err, ErrNotFollowed)})
			}
		}
	}
	return gaps, nil
}

// together answers the rows of both storages. One address is one row: that of the first storage, which Helm finds,
// says what the second one holds under its name.
func together(rows, more []Row) []Row {
	if len(more) == 0 {
		return rows
	}
	first := make(map[Key]int, len(rows))
	for i, row := range rows {
		first[row.key()] = i
	}
	for _, row := range more {
		if i, both := first[row.key()]; both {
			rows[i].Also = row.twin()
		} else {
			rows = append(rows, row)
		}
	}
	slices.SortFunc(rows, func(a, b Row) int { return a.key().Compare(b.key()) })
	return rows
}

func (r Release) key() Key { return Key{Namespace: r.Namespace, Name: r.Name} }

func (r Release) twin() Twin { return Twin{Storage: r.Storage, Status: r.Status, Revision: r.Revision} }

// inEither asks the storage that holds a release, and the second only when the first has none of that name.
func inEither[T any](ctx context.Context, s *Stores, k Key, read func(*Reader) (T, error)) (T, error) {
	scope := Scope{k.Namespace, []string{k.Name}}
	if stored, open := s.held(scope); !open || len(stored) != 0 {
		out, err := read(s.Reader)
		if !apierrors.IsNotFound(err) && !errors.Is(err, ErrMissing) {
			return out, err
		}
		// A revision can be missing of a release that is there, and is never one of the other release.
		if stored, unread := s.stored(ctx, scope); unread != nil || len(stored) != 0 {
			return out, err
		}
	}
	return read(s.second)
}

func (s *Stores) Get(ctx context.Context, namespace, name string) (Row, error) {
	k := Key{Namespace: namespace, Name: name}
	row, err := inEither(ctx, s, k, func(r *Reader) (Row, error) { return r.Get(ctx, namespace, name) })
	if err == nil {
		row.Also = s.also(row.Release)
	}
	return row, err
}

// Describe answers every stored revision of one release and the contents of the latest.
func (s *Stores) Describe(ctx context.Context, namespace, name string) (Detail, error) {
	k := Key{Namespace: namespace, Name: name}
	detail, err := inEither(ctx, s, k, func(r *Reader) (Detail, error) { return r.Describe(ctx, namespace, name) })
	if err == nil {
		detail.Also = s.also(detail.Release)
	}
	return detail, err
}

func (s *Stores) Compare(ctx context.Context, namespace, name string, from, to int) (Comparison, error) {
	return inEither(ctx, s, Key{Namespace: namespace, Name: name}, func(r *Reader) (Comparison, error) { return r.Compare(ctx, namespace, name, from, to) })
}

func (s *Stores) Manifest(ctx context.Context, namespace, name string, revision int, object manifests.Object, hook bool) (Masked, error) {
	return inEither(ctx, s, Key{Namespace: namespace, Name: name}, func(r *Reader) (Masked, error) {
		return r.Manifest(ctx, namespace, name, revision, object, hook)
	})
}

// also answers what an open watch of the second storage knows under the name of a release of the first.
func (s *Stores) also(row Release) Twin {
	if row.Storage != s.store.word {
		return Twin{}
	}
	stored, _ := s.second.held(Scope{row.Namespace, []string{row.Name}})
	if len(stored) == 0 {
		return Twin{}
	}
	return s.second.labels(stored)[0].twin()
}

// View is one reader of the releases of some scopes. It is used by one goroutine, but for Poke.
type View struct {
	stores *Stores
	first  *Watch
	second *Watch // nil when the second storage holds nothing here
	// Denied names the namespaces that refused the read while others answered. It does not change.
	Denied []string
	missed string
}

// Follow opens, or joins, the watches of some scopes. The caller must Close the View.
func (s *Stores) Follow(ctx context.Context, scopes []Scope, payloads bool) (*View, error) {
	v := &View{stores: s}
	var failed error
	var looking sync.WaitGroup
	beside, cutOff := context.WithCancel(ctx)
	defer cutOff()
	looking.Go(func() { failed = v.beside(beside, scopes, payloads) })
	first, err := s.Reader.Follow(ctx, scopes, payloads)
	if err != nil {
		cutOff()
	} else {
		// What holds the first storage, such as a login, holds the second one too. So its time begins now.
		defer time.AfterFunc(lookFor, cutOff).Stop()
	}
	looking.Wait()
	if failed != nil {
		v.missed = s.unseen(failed)
	}
	if err != nil {
		if v.second != nil {
			v.second.Close()
		}
		return nil, err
	}
	v.first, v.Denied = first, first.Denied
	return v, nil
}

// beside looks at the second storage, and follows it where something is stored there.
func (v *View) beside(ctx context.Context, scopes []Scope, payloads bool) error {
	s := v.stores
	var there []Scope
	var failed error
	for _, scope := range scopes {
		// What another reader of the plugin holds costs nothing to follow.
		if s.second.shares(scope) {
			there = append(there, scope)
			continue
		}
		found, err := s.look(ctx, scope)
		if err != nil {
			failed = err
		}
		if found {
			there = append(there, scope)
		}
	}
	if len(there) != 0 {
		var err error
		if v.second, err = s.second.Follow(ctx, there, payloads); err != nil {
			failed = err
		} else if len(v.second.Denied) != 0 {
			failed = ErrNotFollowed
		}
	}
	return failed
}

func (v *View) Close() {
	v.first.Close()
	if v.second != nil {
		v.second.Close()
	}
}

// Poke ends a Next that waits, without any change of a record.
func (v *View) Poke() { v.first.Poke() }

// Missed says why releases of the second storage are missing, or nothing.
func (v *View) Missed() string { return v.missed }

// Stored is every release of the scopes. Changes heard before it are part of it.
func (v *View) Stored() []Key {
	keys := v.first.Stored()
	if v.second != nil {
		keys = append(keys, v.second.Stored()...)
		slices.SortFunc(keys, manifests.Key.Compare)
		keys = slices.Compact(keys)
	}
	return keys
}

// Rows answers what is known now of the keys that are still stored. It reads nothing.
func (v *View) Rows(keys []Key) []Row {
	rows := v.first.Rows(keys)
	if v.second != nil {
		rows = together(rows, v.second.Rows(keys))
	}
	return rows
}

// Stale answers since when the rows may be old, or the zero time.
func (v *View) Stale() time.Time {
	stale := v.first.Stale()
	if v.second != nil {
		if other := v.second.Stale(); !other.IsZero() && (stale.IsZero() || other.Before(stale)) {
			stale = other
		}
	}
	return stale
}

// Next waits for the releases that changed, or for a change of Stale or Missed or a Poke, which can come without any.
func (v *View) Next(ctx context.Context) ([]Key, error) {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		keys, told, pause, err := v.first.take()
		if err != nil {
			return nil, err
		}
		var signal chan struct{}
		if v.second != nil {
			more, also, sooner, err := v.second.take()
			if err != nil { // The first storage is there all the same. What is told of the second one ends.
				more, also = v.second.Stored(), true
				v.second.Close()
				v.second, v.missed = nil, v.stores.unseen(err)
			} else {
				signal = v.second.signal
			}
			keys, told, pause = append(keys, more...), told || also, min(pause, sooner)
			slices.SortFunc(keys, manifests.Key.Compare)
			keys = slices.Compact(keys)
		}
		if told || len(keys) != 0 {
			return keys, nil
		}
		timer.Reset(pause)
		select {
		case <-v.first.signal:
		case <-signal:
		case <-timer.C:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// Refused words the namespaces that did not answer, for a person.
func (s *Stores) Refused(denied []string, asked int) string {
	const most = 5
	text := strings.Join(denied[:min(len(denied), most)], ", ")
	if len(denied) > most {
		text += " and more"
	}
	return fmt.Sprintf("%d of %d namespaces refused to list %s: %s.", len(denied), asked, s.store.name, text)
}
