package manifests

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

// maxQueries is how many kinds and namespaces one reader follows. An object beyond it is read by name.
const maxQueries = 48

const claimsTimeout = 2 * time.Second

// An object that only a read by name answers can come after the others, and nothing tells when. What was not there is
// asked for again, less and less often.
const (
	firstAgain = 2 * time.Second
	lastAgain  = time.Minute
	// recent is an answer that is not asked for again, and current one that is given to somebody who asks for what is there now.
	recent  = 10 * time.Second
	current = time.Second
	// doubted is the same for one that a Pod says it misses.
	doubted = 30 * time.Second
)

// Interest says how much somebody wants to know.
type Interest int

const (
	Glanced Interest = iota + 1 // something else was asked about it
	Opened                      // a page of it was opened: a right can have come back since
	Asked                       // somebody asks for what is there now. Only this asks a login again, which can bring up a helper.
)

// old answers how old a refusal has to be to be asked for again, and false when it is not at all.
func (i Interest) old(login bool) (time.Duration, bool) {
	switch {
	case i == Asked, i == Opened && !login:
		return current, true
	case i == Glanced && !login:
		return recent, true
	}
	return 0, false
}

// Session follows the live state of one Set: its objects, their Pods, and what stands around them. It ends
// with Close.
type Session struct {
	from  cluster.Connection
	board *board
	// The objects that no table answers are read by name once for each Set.
	live   State
	before map[string]LiveObject
	opened map[cluster.Query]bool
	// claims is where the objects keep data, as the last look at them said.
	claims []cluster.Query
	kinds  <-chan struct{}
	read   templates
	poke   func()
	// rollout follows only what runs Pods, and what tells new Pods from old ones.
	rollout bool
	// timer pokes at due, when what was not there is asked for again. pause is how long it waits then.
	timer *time.Timer
	due   time.Time
	pause time.Duration
	// doubt are the objects that a Pod said it misses, and second pokes when they are asked for again. interest says that everything is.
	doubt    map[usedKey]bool
	second   *time.Timer
	interest Interest
}

// Recheck has the next Read ask again for what no watch tells about and for what was refused, unless that is quite new.
func (s *Session) Recheck(i Interest) { s.interest = max(s.interest, i) }

// wanted says that somebody wants to know an object again that no watch tells about.
func (s *Session) wanted(o *LiveObject) bool {
	if s.interest == 0 || o.State == NotServed || o.served.Kind == (cluster.Kind{}) {
		return false
	}
	age := time.Since(o.At)
	switch o.State {
	case Denied, Unauthenticated:
		limit, asks := s.interest.old(o.State == Unauthenticated)
		return asks && age >= limit
	case Observed:
		return age >= recent || s.interest == Asked && age >= current
	}
	return s.interest == Asked && age >= current // The others are asked for by themselves: see askAgain.
}

// again reads what no watch tells about and what can have changed.
func (s *Session) again(ctx context.Context) {
	var ask []*LiveObject
	var pause time.Duration
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		k, age := usedKey{o.Kind, o.Namespace, o.Name}, time.Since(o.At)
		switch {
		case s.follows(o):
		case s.wanted(o), o.State == Observed && s.doubt[k] && age >= doubted:
			ask = append(ask, o)
		case o.State == Observed && s.doubt[k]:
			pause = max(pause, doubted-age)
			continue
		}
		delete(s.doubt, k)
	}
	s.interest = 0
	if s.second != nil {
		s.second.Stop()
		s.second = nil
	}
	if pause != 0 {
		s.second = time.AfterFunc(pause, s.poke)
	}
	readObjects(ctx, s.from, s.live.Set.Owner, ask)
}

// misses is how Kubernetes says that a container cannot start without an object.
var misses = regexp.MustCompile(`^(?i:(secret|configmap)) "([a-z0-9.-]{1,253})" not found$`)

// suspect notes what a Pod says it misses, when it did not say so before.
func (s *Session) suspect(before map[string]LiveObject, objects []LiveObject) {
	added := false
	for i := range objects {
		o := &objects[i]
		if last := before[o.ID]; o.Cause == nil || last.Cause != nil && last.Cause.Message == o.Cause.Message {
			continue
		}
		if found := misses.FindStringSubmatch(o.Cause.Message); found != nil {
			kind := "Secret"
			if strings.EqualFold(found[1], "configmap") {
				kind = "ConfigMap"
			}
			if s.doubt == nil {
				s.doubt = make(map[usedKey]bool)
			}
			s.doubt[usedKey{kind, o.Namespace, found[2]}], added = true, true
		}
	}
	if added {
		s.poke()
	}
}

// OpenSession calls poke when Read can answer something new. pause says how long to wait before a watch that
// was lost is tried again.
func OpenSession(ctx context.Context, from cluster.Connection, pause func(int) time.Duration, poke func()) *Session {
	return &Session{from: from, board: newBoard(ctx, from, pause, poke), kinds: from.Changed(), opened: make(map[cluster.Query]bool), poke: poke}
}

func (s *Session) Close() {
	s.rest()
	if s.second != nil {
		s.second.Stop()
	}
	s.board.close()
}

func (s *Session) rest() {
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
}

// askAgain reads what was not there by its name, when it is time to.
func (s *Session) askAgain(ctx context.Context, fresh bool) {
	if fresh {
		s.rest()
		s.pause = firstAgain
	}
	var ask, old []*LiveObject
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		// Without its kind nothing can be read, and a change of the kinds comes by itself.
		if (o.State == Absent || o.State == Unknown) && o.served.Kind != (cluster.Kind{}) && !s.follows(o) {
			if ask = append(ask, o); time.Since(o.At) >= current {
				old = append(old, o)
			}
		}
	}
	if len(ask) == 0 || s.live.Set.Phase == Leaving {
		s.rest()
		return
	}
	if s.timer != nil {
		if time.Now().Before(s.due) {
			return
		}
		readObjects(ctx, s.from, s.live.Set.Owner, old)
		s.pause = min(2*s.pause, lastAgain)
	}
	s.due, s.timer = time.Now().Add(s.pause), time.AfterFunc(s.pause, s.poke)
}

// Read answers the live state now. For a fresh Set, which is another one than before, it waits for the first
// answer of what it has to follow, and asks for what it cannot.
func (s *Session) Read(ctx context.Context, set Set, fresh bool) (State, error) {
	s.board.retry(s.interest)
	_, turned := s.board.take()
	select {
	case <-s.kinds: // An object that the cluster did not serve can be there now.
		s.kinds, fresh = s.from.Changed(), true
	default:
	}
	if fresh || turned {
		before := s.live.Objects
		s.live = locate(ctx, s.from, set)
		s.follow()
		s.board.wait(ctx, objectTimeout) // What did not answer by then says so itself.
		s.byName(ctx, before, fresh)
		if ctx.Err() != nil {
			s.live.Objects = nil
			return State{}, ctx.Err()
		}
	}
	s.again(ctx)
	if s.askAgain(ctx, fresh); ctx.Err() != nil {
		s.live.Objects = nil
		return State{}, ctx.Err()
	}
	out := s.live
	out.Objects = slices.Clone(s.live.Objects)
	for i := range out.Objects {
		o := &out.Objects[i]
		if s.follows(o) {
			o.State, o.Reason, o.Needs = "", "", ""
			o.look(s.board, set.Owner, s.before)
			o.explain(s.board)
		} else if o.State == Observed || o.State == Absent {
			// It can be old by now, so the health of the whole does not count on it.
			_, _, o.gap = s.board.find(o.served.Kind, Key{o.Namespace, o.Name})
			o.Unfollowed = true
		}
		if o.At.After(out.At) {
			out.At = o.At
		}
	}
	before := s.before
	s.before = remember(out.Objects)
	if !s.rollout { // It follows nothing of that.
		s.followClaims(ctx, out.Objects)
		out.Around = s.board.around(out.Objects, s.read.of(out.Objects), set.Owner)
		s.suspect(before, out.Objects)
	}
	out.judge()
	out.refused = s.board.refusedAt()
	return out, nil
}

// followClaims opens the tables of the claims. Only the objects themselves, and no manifest, say what their Pods mount.
func (s *Session) followClaims(ctx context.Context, objects []LiveObject) {
	before, opened := s.claims, false
	s.claims = claimQueries(objects)
	if slices.ContainsFunc(objects, func(o LiveObject) bool { return o.hidesVolumes() }) {
		// One that is not read just now can still keep data where it did.
		for _, q := range before {
			if !slices.Contains(s.claims, q) {
				s.claims = append(s.claims, q)
			}
		}
	}
	for _, q := range before {
		if !slices.Contains(s.claims, q) && s.opened[q] {
			s.board.drop(q)
			delete(s.opened, q)
		}
	}
	for _, q := range s.claims {
		if !s.opened[q] && len(s.opened) < maxQueries {
			s.board.open(q)
			s.opened[q], opened = true, true
		}
	}
	if opened {
		s.board.wait(ctx, claimsTimeout) // The health does not wait long for them. They come by themselves.
	}
}

func (s *Session) follow() {
	var want, last []cluster.Query
	if !s.rollout {
		// The claims come after what tells the health.
		want, last = aroundQueries(s.live.Objects), slices.Clone(s.claims)
		for _, q := range claimQueries(s.live.Objects) {
			if !slices.Contains(last, q) {
				last = append(last, q)
			}
		}
	}
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		if o.State != "" || !health.Judged(o.group(), o.Kind) {
			continue
		}
		kinds := []cluster.Kind{o.served.Kind, podKind}
		if o.served.Kind == deploymentKind {
			kinds = append(kinds, replicaSetKind)
		}
		for _, kind := range kinds {
			if q := (cluster.Query{Kind: kind, Namespace: o.Namespace}); !slices.Contains(want, q) {
				want = append(want, q)
			}
		}
		if q := (cluster.Query{Kind: revisionKind, Namespace: o.Namespace}); s.rollout && o.served.Kind == daemonSetKind && !slices.Contains(last, q) {
			last = append(last, q)
		}
	}
	want = append(want, last...) // Without these there is still an answer.
	for q := range s.opened {
		if !slices.Contains(want, q) {
			s.board.drop(q)
			delete(s.opened, q)
		}
	}
	for _, q := range want {
		if len(s.opened) == maxQueries {
			return
		}
		s.board.open(q)
		s.opened[q] = true
	}
}

// follows says that the tables answer for an object: a kind that may be listed, in a namespace that is followed.
func (s *Session) follows(o *LiveObject) bool {
	if o.State == NotServed || !s.opened[cluster.Query{Kind: o.served.Kind, Namespace: o.Namespace}] {
		return false
	}
	_, _, g := s.board.find(o.served.Kind, Key{o.Namespace, o.Name})
	return g.needs == ""
}

// byName reads what the tables do not answer. It keeps an earlier answer about the same Set.
func (s *Session) byName(ctx context.Context, before []LiveObject, fresh bool) {
	var ask []*LiveObject
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		if o.State != "" || s.follows(o) {
			continue
		}
		if !fresh && i < len(before) && before[i].ID == o.ID && before[i].State != "" && !before[i].At.IsZero() {
			*o = before[i]
			continue
		}
		ask = append(ask, o)
	}
	readObjects(ctx, s.from, s.live.Set.Owner, ask)
}
