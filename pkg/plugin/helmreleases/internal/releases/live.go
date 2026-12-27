package releases

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What Helm writes on every object that it creates or adopts.
const (
	ownerName      = "meta.helm.sh/release-name"
	ownerNamespace = "meta.helm.sh/release-namespace"
)

// Live is the state of one release in its cluster at one time.
type Live struct {
	Row
	State manifests.State
}

func (l Live) Object() map[string]any {
	out := l.Release.Object()
	for name, value := range l.State.Fields() {
		out[name] = value
	}
	return out
}

// Live answers what the session of an open release reads next. Without one it reads each object that the latest manifest
// names, once and by name.
func (r *Reader) Live(ctx context.Context, namespace, name string) (Live, error) {
	if next := r.next(Key{Namespace: namespace, Name: name}); next != nil {
		late := time.NewTimer(sessionPatience)
		defer late.Stop()
		select {
		case answer := <-next:
			if !errors.Is(answer.err, ErrResting) {
				return answer.live, answer.err
			}
		case <-late.C:
		case <-ctx.Done():
			return Live{}, ctx.Err()
		}
	}
	detail, err := r.whole(ctx, namespace, name)
	if err != nil {
		return Live{}, err
	}
	state, err := manifests.Look(ctx, r.from, detail.set())
	return Live{detail.Row, state}, err
}

// ownership reads whose release an object is.
func ownership(k Key) manifests.Ownership {
	return func(object *unstructured.Unstructured) (owner, claimedBy string) {
		marked := object.GetAnnotations()
		switch found := (Key{Namespace: marked[ownerNamespace], Name: marked[ownerName]}); found {
		case k:
			return "release", ""
		case Key{}:
			return manifests.Unmarked, ""
		default:
			return manifests.Other, manifests.Clip(found.Namespace+"/"+found.Name, 2*manifests.MaxText)
		}
	}
}

// installs answers the whole that a release is in its cluster, before anybody names its objects.
func (r Release) installs() manifests.Set {
	in := cmp.Or(r.InstalledIn, r.Namespace)
	out := manifests.Set{Key: Key{Namespace: r.Namespace, Name: r.Name}, Namespace: in, Of: "release", Owner: ownership(Key{Namespace: in, Name: r.Name})}
	switch {
	case r.Status == "uninstalled" || r.Status == "uninstalling":
		out.Phase = manifests.Leaving
	case strings.HasPrefix(r.Status, "pending-"): // Helm did not make every object yet.
		out.Phase = manifests.Arriving
	}
	return out
}

func (d Detail) set() manifests.Set {
	out := d.installs()
	if d.Status == statusUnreadable {
		out.Unread = d.Problem
	}
	out.More, out.Skipped, out.Cut = d.MoreObjects, d.Skipped, d.ManifestCut
	expires := make(map[manifests.Object]bool)
	if d.Plan != nil {
		for _, planned := range d.Plan.Workloads {
			expires[planned.Object] = planned.Expires
		}
	}
	out.Objects = make([]manifests.Planned, len(d.Objects))
	for i, object := range d.Objects {
		out.Objects[i] = manifests.Planned{Object: object, Expires: expires[object], Templates: d.templates[object]}
	}
	return out
}

// Set is what decides the health of a release: the workloads of its newest record.
func (r Row) Set() manifests.Set {
	out := r.installs()
	if r.Plan == nil {
		if out.Unread = r.Problem; out.Unread == "" {
			out.Unread = "The stored record is not read yet."
		}
		return out
	}
	out.Objects, out.More, out.Skipped, out.Cut = r.Plan.Workloads, r.Plan.More, r.Plan.Skipped, r.Plan.Cut
	return out
}

// maxOpened is how many releases have their live state followed at once, for one connection: the ones that were
// opened last. A host can keep a source open long after the person left its page, and nothing tells a plugin so.
const maxOpened = 4

// sessionPatience is how long one read waits for a session. A large release rests for some seconds between two answers.
const sessionPatience = 10 * time.Second

type answered struct {
	live Live
	err  error
}

// waiter waits since a turn of its session.
type waiter struct {
	next chan answered
	turn int
}

// next has the session of an open release read it again, and answers where that comes. It is nil when there is none.
func (r *Reader) next(k Key) <-chan answered {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.sessions {
		if s.key == k && s.read && s.rested.IsZero() {
			next := make(chan answered, 1)
			s.waiting = append(s.waiting, waiter{next, s.turn})
			s.interest = manifests.Asked
			go s.poke() // It takes Reader.mu.
			return next
		}
	}
	return nil
}

// OnlyLastOpened says why a release is not followed.
var OnlyLastOpened = fmt.Sprintf("only the %d releases opened last are followed.", maxOpened)

// ErrResting says that a session follows nothing now, because others were opened after it.
var ErrResting = errors.New("the live state of this release is not followed now")

// Session follows the live state of one release. It ends with Close.
type Session struct {
	reader *Reader
	key    Key
	ctx    context.Context
	poke   func()
	// live is nil while the session rests.
	live   *manifests.Session
	detail Detail
	// Of Reader.mu. interest is that of somebody since the last answer. rested is when it was told to rest, and read says that it answered once.
	rested   time.Time
	read     bool
	interest manifests.Interest
	// waiting hears the next read that begins. turn counts the turns of its reader.
	waiting []waiter
	turn    int
}

// OpenSession calls poke when Read can answer something new.
func (r *Reader) OpenSession(ctx context.Context, namespace, name string, poke func()) *Session {
	s := &Session{reader: r, key: Key{Namespace: namespace, Name: name}, ctx: ctx, poke: poke}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sessions = append(r.sessions, s)
	r.touch(s.key)
	return s
}

// Touch says that somebody reads a release now. When its live state rests, it is followed again.
func (r *Reader) Touch(namespace, name string, how manifests.Interest) {
	r.mu.Lock()
	defer r.mu.Unlock()
	k := Key{Namespace: namespace, Name: name}
	for _, s := range r.sessions {
		if s.key == k && s.read && s.rested.IsZero() && s.interest < how {
			s.interest = how
			go s.poke() // It takes Reader.mu.
		}
	}
	r.touch(k)
}

// touch makes a release the last one that was opened. It is called with Reader.mu held.
func (r *Reader) touch(k Key) {
	if !slices.ContainsFunc(r.sessions, func(s *Session) bool { return s.key == k }) {
		return
	}
	r.recent = append(slices.DeleteFunc(r.recent, func(other Key) bool { return other == k }), k)
	r.turnOver()
}

// turnOver decides who follows. A session that never answered is left alone until it has: its page would stay empty.
// It is called with Reader.mu held.
func (r *Reader) turnOver() {
	last := r.recent[max(0, len(r.recent)-maxOpened):]
	for _, s := range r.sessions {
		switch follows := slices.Contains(last, s.key); {
		case follows && !s.rested.IsZero():
			s.rested = time.Time{}
		case !follows && s.rested.IsZero() && s.read:
			s.rested = time.Now()
		default:
			continue
		}
		go s.poke() // It takes Reader.mu.
	}
}

// Rested answers since when the session follows nothing, or the zero time.
func (s *Session) Rested() time.Time {
	s.reader.mu.Lock()
	defer s.reader.mu.Unlock()
	return s.rested
}

func (s *Session) Close() {
	s.stop()
	r := s.reader
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sessions = slices.DeleteFunc(r.sessions, func(other *Session) bool { return other == s })
	tell(s.waiting, Live{}, ErrResting)
	s.waiting = nil
	if !slices.ContainsFunc(r.sessions, func(other *Session) bool { return other.key == s.key }) {
		r.recent = slices.DeleteFunc(r.recent, func(k Key) bool { return k == s.key })
		r.turnOver()
	}
}

func (s *Session) stop() {
	if s.live != nil {
		s.live.Close()
		s.live = nil
	}
}

func tell(waiting []waiter, live Live, err error) {
	for _, w := range waiting {
		w.next <- answered{live, err}
	}
}

// Turn begins a turn of who reads the session. Its end lets go of everybody who waited before it and heard nothing, because
// there is no release to read any more: they look themselves.
func (s *Session) Turn() (end func()) {
	r := s.reader
	r.mu.Lock()
	defer r.mu.Unlock()
	s.turn++
	turn := s.turn
	return func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		s.waiting = slices.DeleteFunc(s.waiting, func(w waiter) bool {
			if w.turn >= turn {
				return false
			}
			w.next <- answered{err: ErrResting}
			return true
		})
	}
}

// Read answers the live state now, or ErrResting. Without record it does not look at the stored record again.
func (s *Session) Read(ctx context.Context, record bool) (Live, error) {
	s.reader.mu.Lock()
	waiting := s.waiting
	s.waiting = nil
	s.reader.mu.Unlock()
	live, err := s.now(ctx, record)
	if ctx.Err() != nil {
		tell(waiting, Live{}, ErrResting) // This reader leaves. The others do not.
	} else {
		tell(waiting, live, err)
	}
	return live, err
}

func (s *Session) now(ctx context.Context, record bool) (Live, error) {
	if !s.Rested().IsZero() {
		s.stop()
		return Live{}, ErrResting
	}
	fresh := s.live == nil
	if fresh {
		s.live = manifests.OpenSession(s.ctx, s.reader.from, s.reader.pause, s.poke)
	}
	if record || fresh || s.detail.Name == "" {
		detail, err := s.reader.whole(ctx, s.key.Namespace, s.key.Name)
		if err != nil {
			return Live{}, err
		}
		fresh = fresh || detail.UID != s.detail.UID || detail.Release != s.detail.Release
		s.detail = detail
	}
	s.reader.mu.Lock()
	interest := s.interest
	s.interest = 0
	s.reader.mu.Unlock()
	if !fresh {
		s.live.Recheck(interest)
	}
	state, err := s.live.Read(ctx, s.detail.set(), fresh)
	if err != nil {
		s.detail = Detail{} // The next read starts again.
		return Live{}, err
	}
	s.reader.mu.Lock()
	defer s.reader.mu.Unlock()
	if !s.read {
		s.read = true
		s.reader.turnOver()
	}
	return Live{s.detail.Row, state}, nil
}

// Check judges the workloads of these releases once, and names the kinds that gave no answer. It opens no watch.
func (r *Reader) Check(ctx context.Context, rows []Row, wide bool) (health map[Key]map[string]any, silent []string, err error) {
	sets := make([]manifests.Set, len(rows))
	for i, row := range rows {
		sets[i] = row.Set()
	}
	return manifests.Check(ctx, r.from, wide, sets)
}

// Overview is the health of the releases of some scopes.
type Overview struct {
	*manifests.Overview
	reader *Reader
}

func (o *Overview) Close() {
	o.reader.mu.Lock()
	delete(o.reader.overviews, o)
	o.reader.mu.Unlock()
	o.Overview.Close()
}

// LookAgain has every open list ask again for a health that was refused.
func (r *Reader) LookAgain() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for o := range r.overviews {
		o.Recheck()
	}
}

// OpenOverview follows the health of the releases of some scopes.
func (r *Reader) OpenOverview(ctx context.Context, scopes []Scope, poke func()) *Overview {
	wide := slices.ContainsFunc(scopes, func(s Scope) bool { return s.Namespace == "" })
	o := &Overview{manifests.OpenOverview(ctx, r.from, wide, r.pause, poke), r}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.overviews == nil {
		r.overviews = make(map[*Overview]struct{})
	}
	r.overviews[o] = struct{}{}
	return o
}
