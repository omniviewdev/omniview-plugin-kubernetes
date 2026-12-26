package manifests

import (
	"cmp"
	"context"
	"maps"
	"reflect"
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

const (
	// Sets whose Pods are looked at for a list: the first ones that are not healthy.
	maxExplained = 20
	// Namespaces in which a list follows Pods and ReplicaSets for them.
	maxExplainedIn = 10
)

var explaining = []cluster.Kind{podKind, replicaSetKind}

// Overview is the health of every Set of a list, from watches that it shares. It follows a kind of
// workload only when a Set has one, and Pods only where something is wrong.
type Overview struct {
	from   cluster.Connection
	board  *board
	wide   bool
	rows   map[Key]*standing
	refs   map[cluster.Ref]map[Key]struct{}
	opened map[cluster.Query]bool
	// explained is stable: one leaves it when it is healthy, not when another one is worse.
	explained map[Key]bool
	in        map[string]bool
	kinds     <-chan struct{}
}

type standing struct {
	set     Set
	objects []LiveObject
	before  map[string]LiveObject
	health  map[string]any
	// Of the last judgement: whether it is unhealthy, how much, and where its unhealthy workloads are.
	unwell bool
	rank   int
	places []string
}

// OpenOverview calls poke when Observe can answer something new. wide says that the list has every namespace.
func OpenOverview(ctx context.Context, from cluster.Connection, wide bool, pause func(int) time.Duration, poke func()) *Overview {
	return &Overview{
		from: from, board: newBoard(ctx, from, pause, poke), kinds: from.Changed(), wide: wide,
		rows: make(map[Key]*standing), refs: make(map[cluster.Ref]map[Key]struct{}), opened: make(map[cluster.Query]bool),
		explained: make(map[Key]bool), in: make(map[string]bool),
	}
}

func (v *Overview) Close() { v.board.close() }

// Recheck asks again for what was refused. Somebody looks at the list.
func (v *Overview) Recheck() { v.board.retry(Opened) }

// Health answers what the last Observe found.
func (v *Overview) Health(k Key) map[string]any {
	if s := v.rows[k]; s != nil {
		return s.health
	}
	return nil
}

// Observe takes over the Sets that changed, and the keys that are gone, and answers those whose health
// is another one now.
func (v *Overview) Observe(ctx context.Context, sets []Set, gone []Key) []Key {
	dirty := make(map[Key]bool)
	for _, k := range gone {
		v.forget(k)
	}
	changed, turned := v.board.take()
	select {
	case <-v.kinds:
		v.kinds = v.from.Changed()
		turned = true
		for k := range v.rows {
			v.place(ctx, k)
		}
	default:
	}
	for _, set := range sets {
		k := set.Key
		row := &standing{set: set}
		if last := v.rows[k]; last != nil {
			row.before = last.before
		}
		v.forget(k)
		v.rows[k] = row
		v.place(ctx, k)
		dirty[k] = true
	}
	for ref := range changed {
		if ref.Kind != podKind && ref.Kind != replicaSetKind {
			for k := range v.refs[ref] {
				dirty[k] = true
			}
			continue
		}
		for k := range v.explained {
			if s := v.rows[k]; s != nil && slices.Contains(s.places, ref.Namespace) {
				dirty[k] = true
			}
		}
		for k := range v.refs[ref] {
			dirty[k] = true
		}
	}
	if turned {
		for k := range v.rows {
			dirty[k] = true
		}
	}
	var out []Key
	judge := func(k Key) {
		if s := v.rows[k]; s != nil && v.judge(k, s) {
			out = append(out, k)
		}
	}
	for k := range dirty {
		judge(k)
	}
	for _, k := range v.choose() {
		judge(k)
	}
	slices.SortFunc(out, Key.Compare)
	return slices.Compact(out)
}

func (v *Overview) forget(k Key) {
	s := v.rows[k]
	if s == nil {
		return
	}
	for i := range s.objects {
		ref := s.objects[i].ref()
		if delete(v.refs[ref], k); len(v.refs[ref]) == 0 {
			delete(v.refs, ref)
		}
	}
	delete(v.rows, k)
}

// place finds out where the workloads of a Set are, and follows their kinds.
func (v *Overview) place(ctx context.Context, k Key) {
	s := v.rows[k]
	s.objects = make([]LiveObject, len(s.set.Objects))
	for i, planned := range s.set.Objects {
		o := &s.objects[i]
		*o = newLiveObject(planned)
		if o.unjudged() {
			continue // Nobody could say more of it than that it is there.
		}
		if o.resolve(ctx, v.from, s.set.Namespace); o.State != "" {
			continue
		}
		ref := o.ref()
		if v.refs[ref] == nil {
			v.refs[ref] = make(map[Key]struct{}, 1)
		}
		v.refs[ref][k] = struct{}{}
		v.follow(v.query(ref.Kind, ref.Namespace))
	}
}

// query is wide for the controllers that most Sets have. The others are too many to follow everywhere
// for the few manifests that hold one.
func (v *Overview) query(kind cluster.Kind, namespace string) cluster.Query {
	if v.wide && (kind.Group == "apps" || kind.Group == "batch") && kind != replicaSetKind {
		namespace = ""
	}
	return cluster.Query{Kind: kind, Namespace: namespace}
}

func (v *Overview) follow(q cluster.Query) {
	if !v.opened[q] && len(v.opened) < maxQueries {
		v.board.open(q)
		v.opened[q] = true
	}
}

// judge answers whether the health is another one than before.
func (v *Overview) judge(k Key, s *standing) bool {
	before := s.health
	s.unwell, s.places = false, nil
	if s.set.Unread != "" {
		s.health = map[string]any{"state": "unknown", "reason": s.set.Unread, "unobserved": []any{}}
		return !reflect.DeepEqual(before, s.health)
	}
	live := State{Set: s.set, Objects: slices.Clone(s.objects)}
	pods := gap{reason: "Only the first ones that are not healthy are explained."}
	for i := range live.Objects {
		o := &live.Objects[i]
		if o.State != "" || o.unjudged() {
			continue
		}
		if !o.look(v.board, s.set.Owner, s.before) {
			_, _, g := v.board.find(o.served.Kind, Key{o.Namespace, o.Name})
			o.State, o.Needs = Denied, g.needs
		}
		if o.Health == nil || o.Health.Word != health.Degraded && o.Health.Word != health.Progressing {
			continue
		}
		s.places = append(s.places, o.Namespace)
		if v.explained[k] {
			o.explain(v.board)
			if pods.reason != "" || pods.needs != "" {
				pods = gap{}
			}
			if o.Pods != nil && !o.Pods.gap.none() {
				pods = o.Pods.gap
			}
		}
	}
	s.before = remember(live.Objects)
	live.judge()
	s.health = live.HealthFields()
	if len(s.places) != 0 {
		s.unwell = true
		slices.Sort(s.places)
		s.places = slices.Compact(s.places)
		s.rank = 1
		if live.Health.Problem || live.Health.Word == health.Degraded || live.Health.Word == health.Missing {
			s.rank = 0
		}
		if pods.none() {
			s.health["pods"] = map[string]any{"state": "known"}
		} else {
			s.health["pods"] = pods.object()
		}
	}
	// The health does not say so where only a part of it was refused.
	if pods.needs != "" || slices.ContainsFunc(live.Objects, func(o LiveObject) bool { return o.State == Denied }) {
		s.health["refused"] = true
	}
	return !reflect.DeepEqual(before, s.health)
}

// choose answers the Sets that have to be judged again, because their Pods are looked at now or no more.
func (v *Overview) choose() (again []Key) {
	var waiting []Key
	for k := range v.explained {
		if s := v.rows[k]; s == nil || !s.unwell {
			delete(v.explained, k)
		}
	}
	for k, s := range v.rows {
		if s.unwell && !v.explained[k] {
			waiting = append(waiting, k)
		}
	}
	if len(waiting) == 0 || len(v.explained) == maxExplained {
		return nil
	}
	slices.SortFunc(waiting, func(a, b Key) int { return cmp.Or(cmp.Compare(v.rows[a].rank, v.rows[b].rank), a.Compare(b)) })
	needed := make(map[string]bool)
	for k := range v.explained {
		for _, place := range v.rows[k].places {
			needed[place] = true
		}
	}
	for _, k := range waiting {
		if len(v.explained) == maxExplained {
			break
		}
		with := maps.Clone(needed)
		for _, place := range v.rows[k].places {
			with[place] = true
		}
		if len(with) > maxExplainedIn {
			continue
		}
		needed = with
		v.explained[k] = true
		again = append(again, k)
	}
	// A namespace stays open while there is room: what is broken once is often broken again soon.
	for place := range needed {
		if v.in[place] {
			continue
		}
		if len(v.in) >= maxExplainedIn {
			for old := range v.in {
				if !needed[old] {
					for _, kind := range explaining {
						if q := (cluster.Query{Kind: kind, Namespace: old}); !v.opened[q] {
							v.board.drop(q)
						}
					}
					delete(v.in, old)
					break
				}
			}
		}
		v.in[place] = true
		for _, kind := range explaining {
			v.board.open(cluster.Query{Kind: kind, Namespace: place})
		}
	}
	return again
}
