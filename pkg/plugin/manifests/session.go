package manifests

import (
	"context"
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

// maxQueries is how many kinds and namespaces one reader follows. An object beyond it is read by name.
const maxQueries = 48

// An object that only a read by name answers can come after the others, and nothing tells when. What was not there is
// asked for again, less and less often.
const (
	firstAgain = 2 * time.Second
	lastAgain  = time.Minute
	// recent is an answer that is not asked for again.
	recent = 10 * time.Second
)

// Session follows the live state of one Set: its objects, their Pods, and what stands around them. It ends
// with Close.
type Session struct {
	from  cluster.Connection
	board *board
	// The objects that no table answers are read by name once for each Set.
	live   State
	before map[string]LiveObject
	opened map[cluster.Query]bool
	kinds  <-chan struct{}
	read   templates
	poke   func()
	// rollout follows only what runs Pods, and what tells new Pods from old ones.
	rollout bool
	// timer pokes at due, when what was not there is asked for again. pause is how long it waits then.
	timer *time.Timer
	due   time.Time
	pause time.Duration
	// doubt are the objects that are read by name again, because a workload that names them has a new problem. all says that everything is.
	doubt map[usedKey]bool
	all   bool
}

// Recheck has the next Read ask again for what no watch tells about, unless that is quite new. Somebody opened a page.
func (s *Session) Recheck() { s.all = true }

// again reads what no watch tells about and what can have changed.
func (s *Session) again(ctx context.Context) {
	var ask []*LiveObject
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		if o.State == Observed && !s.follows(o) && (s.doubt[usedKey{o.Kind, o.Namespace, o.Name}] || s.all && time.Since(o.At) >= recent) {
			ask = append(ask, o)
		}
	}
	s.all, s.doubt = false, nil
	readObjects(ctx, s.from, s.live.Set.Owner, ask)
}

// suspect notes what a workload names when it has a problem that it did not have before.
func (s *Session) suspect(before map[string]LiveObject, objects []LiveObject) {
	for i := range objects {
		o := &objects[i]
		last, known := before[o.ID]
		if !known || o.Cause == nil || !o.Cause.Problem || last.Cause != nil && last.Cause.Reason == o.Cause.Reason && last.Cause.Pod == o.Cause.Pod {
			continue
		}
		for _, use := range o.Uses {
			if s.doubt == nil {
				s.doubt = make(map[usedKey]bool)
			}
			s.doubt[usedKey{use.Kind, use.Namespace, use.Name}] = true
		}
	}
	if s.doubt != nil {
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
	var ask []*LiveObject
	for i := range s.live.Objects {
		o := &s.live.Objects[i]
		// Without its kind nothing can be read, and a change of the kinds comes by itself.
		if (o.State == Absent || o.State == Unknown) && o.served.Kind != (cluster.Kind{}) && !s.follows(o) {
			ask = append(ask, o)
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
		readObjects(ctx, s.from, s.live.Set.Owner, ask)
		s.pause = min(2*s.pause, lastAgain)
	}
	s.due, s.timer = time.Now().Add(s.pause), time.AfterFunc(s.pause, s.poke)
}

// Read answers the live state now. For a fresh Set, which is another one than before, it waits for the first
// answer of what it has to follow, and asks for what it cannot.
func (s *Session) Read(ctx context.Context, set Set, fresh bool) (State, error) {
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
		out.Around = s.board.around(out.Objects, s.read.of(out.Objects), set.Owner)
		s.suspect(before, out.Objects)
	}
	out.judge()
	return out, nil
}

func (s *Session) follow() {
	var want, last []cluster.Query
	if !s.rollout {
		want = aroundQueries(s.live.Objects)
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
