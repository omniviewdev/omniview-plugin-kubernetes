package manifests

import (
	"cmp"
	"encoding/json"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// What a change touches beside the objects that it writes. Each effect follows from a rule of Kubernetes about fields
// that were read, and names the field that proves it. What was not read is told as that, and never left out.

// maxEffects is how many effects, and how many followers, one answer lists. The worst come first.
const maxEffects = 200

// EffectKind is what happens to an object.
type EffectKind string

const (
	LosesTarget   EffectKind = "target"  // what it names goes
	NoSpare       EffectKind = "spare"   // for a moment none of its Pods is there
	KeepsOld      EffectKind = "old"     // its Pods go on with the variables that they started with
	Waits         EffectKind = "waits"   // its template changes, and its Pods only when somebody lets them
	Restarts      EffectKind = "restart" // its Pods are replaced
	Autoscaled    EffectKind = "scale"   // an autoscaler sets its replicas
	Stops         EffectKind = "stop"    // its Pods end
	VolumesRemain EffectKind = "kept"    // claims that nobody deletes
)

var effectOrder = []EffectKind{LosesTarget, NoSpare, KeepsOld, Waits, Restarts, Autoscaled, Stops, VolumesRemain}

// Touched is one object of a change, before and after it. Before is nil for one that is not there, After for one that
// goes.
type Touched struct {
	Object        // with the namespace that it is in
	ID            string
	Before, After map[string]any
	// Changes says that the change writes it. Of any other object both states are the same.
	Changes bool
	// Sure says that the API server answered what it will be, and Unread that nobody could read it.
	Sure, Unread bool
}

type effect struct {
	kind   EffectKind
	object told
	by     []string // the ids of the changed objects that do it
	count  int64
	// from and to are replicas, for a restart that changes them as well. least and most are those of an autoscaler.
	from, to, least, most int64
	// down is how many Pods can be missing at once, or less than 0 when no rule says.
	down   int64
	field  string
	named  bool
	unsure bool
}

// told is an object of an answer. Of one that the change does not have, id is empty.
type told struct {
	Object
	id, claimedBy string
}

func (o told) fields() map[string]any {
	out := map[string]any{"apiVersion": o.APIVersion, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace}
	if o.id != "" {
		out["id"] = o.id
	}
	if o.claimedBy != "" {
		out["claimedBy"] = o.claimedBy
	}
	return out
}

func (e effect) fields() map[string]any {
	out := map[string]any{"kind": string(e.kind), "object": e.object.fields(), "by": List(e.by), "count": e.count, "field": e.field}
	if e.named {
		out["named"] = true
	}
	if e.unsure {
		out["unsure"] = true
	}
	if e.from != e.to {
		out["from"], out["to"] = e.from, e.to
	}
	if e.kind == Restarts && e.down >= 0 {
		out["down"] = e.down
	}
	if e.kind == Autoscaled {
		out["least"], out["most"] = e.least, e.most
	}
	return out
}

// follower is what leads to a workload whose Pods restart or stop.
type follower struct {
	object   told
	workload string
	field    string
}

// Affects is what a change touches. It holds names, counts and places, and no value.
type Affects struct {
	effects   []effect
	followers []follower
	// own are the places of all objects of the change: what the cluster has of them is what it was.
	own map[usedKey]bool
	// gone are objects that go, by what names them, and changed are the items of a ConfigMap or a Secret that differ.
	gone    map[usedKey]string
	ports   map[usedKey][]int64 // of the Services that go
	changed map[usedKey]changedItems
	scaled  map[usedKey]scaling
	// served are the workloads behind a Service that are in motion.
	served  map[usedKey][]string
	unread  []string // objects of the change that nobody could read
	queries []cluster.Query
}

type changedItems struct {
	id    string
	names map[string]bool
}

// scaling is a workload whose replicas the change writes.
type scaling struct {
	id     string
	object told
}

var (
	cronJobKind = cluster.Kind{Group: "batch", Resource: "cronjobs"}
	// Kinds that a workload can name.
	namedKinds = []string{"Service", "PersistentVolumeClaim", "ConfigMap", "Secret", "ServiceAccount"}
	// Kinds whose Pods live on, so that a change can replace them.
	lasting = map[string]string{"Deployment": "apps", "StatefulSet": "apps", "DaemonSet": "apps"}
)

func keyOf(o Object) usedKey { return usedKey{o.Kind, o.Namespace, o.Name} }

func (o Object) lasts() bool {
	group, ok := lasting[o.Kind]
	return ok && group == o.group()
}

func (o Object) runsPods() bool {
	return o.lasts() || o.group() == "batch" && (o.Kind == "CronJob" || o.Kind == "Job") || o.group() == "" && o.Kind == "Pod"
}

func (o Object) is(group, kind string) bool { return o.group() == group && o.Kind == kind }

// numberIn reads a whole number of an object that was decoded in any of the usual ways.
func numberIn(fields map[string]any, path ...string) (int64, bool) {
	value, ok, _ := unstructured.NestedFieldNoCopy(fields, path...)
	if !ok {
		return 0, false
	}
	switch v := value.(type) {
	case int64:
		return v, true
	case float64:
		return int64(v), v == float64(int64(v))
	case json.Number:
		n, err := v.Int64()
		return n, err == nil
	}
	return 0, false
}

func replicasIn(o Object, body map[string]any) int64 {
	if o.Kind == "DaemonSet" {
		n, _ := numberIn(body, "status", "desiredNumberScheduled")
		return n
	}
	n, ok := numberIn(body, "spec", "replicas")
	if !ok {
		return 1 // The default of Kubernetes.
	}
	return n
}

// share reads `25%` or `1` of a number of Pods.
func share(value any, of int64, up bool) int64 {
	text := strings.TrimSpace(textOf(value))
	if percent, ok := strings.CutSuffix(text, "%"); ok {
		n, err := strconv.ParseInt(percent, 10, 32)
		if err != nil {
			return 0
		}
		if up {
			return (n*of + 99) / 100
		}
		return n * of / 100
	}
	n, _ := strconv.ParseInt(text, 10, 64)
	return n
}

// downIn answers how many Pods of a rollout can be missing at once, and the field that says so.
func downIn(o Object, body map[string]any, now, next int64) (int64, string) {
	pods := min(now, next)
	switch o.Kind {
	case "Deployment":
		if textAt(body, "spec", "strategy", "type") == "Recreate" {
			return now, "spec.strategy.type"
		}
		rolling := fieldsAt(body, "spec", "strategy", "rollingUpdate")
		most, surge := any("25%"), any("25%")
		if v, ok := rolling["maxUnavailable"]; ok {
			most = v
		}
		if v, ok := rolling["maxSurge"]; ok {
			surge = v
		}
		down := share(most, next, false)
		if down == 0 && share(surge, next, true) == 0 {
			down = 1 // Kubernetes goes on with one.
		}
		return min(down, pods), "spec.strategy.rollingUpdate"
	case "StatefulSet":
		return min(max(1, share(fieldsAt(body, "spec", "updateStrategy", "rollingUpdate")["maxUnavailable"], next, true)), pods), "spec.replicas"
	}
	return -1, "" // A DaemonSet has one on each node, and each node is alone.
}

// AffectsOf reads what follows from the objects of a change alone. The rest needs what Queries names.
func AffectsOf(change []Touched) *Affects {
	a := &Affects{own: make(map[usedKey]bool), ports: make(map[usedKey][]int64), gone: make(map[usedKey]string), changed: make(map[usedKey]changedItems), scaled: make(map[usedKey]scaling), served: make(map[usedKey][]string)}
	for i := range change {
		t := &change[i]
		k := keyOf(t.Object)
		a.own[k] = true
		switch {
		case t.Unread:
			a.unread = append(a.unread, t.ID)
		case t.Before != nil && t.After == nil && t.group() == "" && slices.Contains(namedKinds, t.Kind):
			a.gone[k] = t.ID
			each(t.Before, func(port map[string]any) {
				if n, ok := numberIn(port, "port"); ok {
					a.ports[k] = append(a.ports[k], n)
				}
			}, "spec", "ports")
		case t.Before != nil && t.After != nil && t.Changes && t.group() == "" && (t.Kind == "ConfigMap" || t.Kind == "Secret"):
			if names := differing(t.Before, t.After); len(names) != 0 {
				a.changed[k] = changedItems{t.ID, names}
			}
		}
	}
	moving := make(map[string]labels.Set) // Workloads whose Pods restart or stop, with the labels of these.
	for i := range change {
		if t := &change[i]; t.runsPods() {
			a.workload(t, moving)
		}
	}
	// An object that stays, or that comes, can name one that goes.
	for i := range change {
		t := &change[i]
		if t.After == nil {
			continue
		}
		a.names(told{Object: t.Object, id: t.ID}, t.After)
		if t.is("autoscaling", "HorizontalPodAutoscaler") {
			a.autoscales(told{Object: t.Object, id: t.ID}, t.After, t.Changes && t.Before == nil, change)
		}
		if t.is("", "Service") {
			a.serves(t, moving)
		}
	}
	for i := range change {
		if t := &change[i]; t.After != nil {
			a.leads(told{Object: t.Object, id: t.ID}, t.After)
		}
	}
	a.asks()
	return a
}

// differing answers the names of the items that are not the same.
func differing(before, after map[string]any) map[string]bool {
	out := make(map[string]bool)
	for _, part := range []string{"data", "binaryData", "stringData"} {
		was, is := fieldsAt(before, part), fieldsAt(after, part)
		for name, value := range was {
			if other, ok := is[name]; !ok || !reflect.DeepEqual(value, other) {
				out[name] = true
			}
		}
		for name := range is {
			if _, ok := was[name]; !ok {
				out[name] = true
			}
		}
	}
	return out
}

func (a *Affects) workload(t *Touched, moving map[string]labels.Set) {
	object := told{Object: t.Object, id: t.ID}
	now := replicasIn(t.Object, t.Before)
	if t.Before == nil {
		return // A new one replaces nothing.
	}
	pod := podIn(t.Kind, t.Before)
	if t.After == nil {
		if _, scales := scaledKinds[t.Kind]; scales {
			a.gone[keyOf(t.Object)] = t.ID
		}
		if t.Kind != "CronJob" && now > 0 {
			a.effects = append(a.effects, effect{kind: Stops, object: object, by: []string{t.ID}, count: now, field: "metadata.ownerReferences"})
			moving[t.ID] = textSet(fieldsAt(pod, "metadata", "labels"))
		}
		if made := listAt(t.Before, "spec", "volumeClaimTemplates"); t.Kind == "StatefulSet" && len(made) != 0 && now > 0 && textAt(t.Before, "spec", "persistentVolumeClaimRetentionPolicy", "whenDeleted") != "Delete" {
			a.effects = append(a.effects, effect{kind: VolumesRemain, object: object, by: []string{t.ID}, count: now * int64(len(made)), field: "spec.volumeClaimTemplates"})
		}
		return
	}
	if !t.lasts() {
		return // Nothing replaces the Pod of a Job, and a CronJob takes its next one from the new template.
	}
	next := replicasIn(t.Object, t.After)
	if t.Kind == "DaemonSet" {
		next = now // The nodes decide.
	}
	if now != next {
		a.scaled[keyOf(t.Object)] = scaling{t.ID, object}
	}
	if same := reflect.DeepEqual(pod, podIn(t.Kind, t.After)); same || next == 0 {
		if next < now {
			a.effects = append(a.effects, effect{kind: Stops, object: object, by: []string{t.ID}, count: now - next, field: "spec.replicas", unsure: !t.Sure})
		}
		if same && next != 0 {
			a.keepsOld(object, templateIn(Key{t.Namespace, t.Name}, t.After, podIn(t.Kind, t.After)))
		}
		return
	}
	if now == 0 {
		return
	}
	restart := effect{kind: Restarts, object: object, by: []string{t.ID}, count: now, from: now, to: next, field: "spec.template", down: -1, unsure: !t.Sure}
	switch {
	case t.Kind != "Deployment" && textAt(t.After, "spec", "updateStrategy", "type") == "OnDelete":
		restart.kind, restart.field = Waits, "spec.updateStrategy.type"
	case t.Kind == "Deployment" && fieldsAt(t.After, "spec")["paused"] == true:
		restart.kind, restart.field = Waits, "spec.paused"
	default:
		if first, ok := numberIn(t.After, "spec", "updateStrategy", "rollingUpdate", "partition"); ok && t.Kind == "StatefulSet" {
			restart.count = max(0, now-first) // Only the Pods from that number on.
		}
		if restart.count == 0 {
			return
		}
		moving[t.ID] = textSet(fieldsAt(pod, "metadata", "labels"))
		var field string
		if restart.down, field = downIn(t.Object, t.After, now, next); restart.down >= min(now, next) && restart.down > 0 {
			a.effects = append(a.effects, effect{kind: NoSpare, object: object, by: []string{t.ID}, count: 1, field: field, unsure: !t.Sure})
		}
	}
	a.effects = append(a.effects, restart)
}

// keepsOld notes a workload that reads what changed as variables, and that nothing restarts.
func (a *Affects) keepsOld(object told, t *template) {
	var by []string
	field := ""
	for _, v := range t.variables {
		it, ok := a.changed[usedKey{v.kind, object.Namespace, v.name}]
		if !ok || v.item != "" && !it.names[v.item] {
			continue
		}
		field = cmp.Or(field, v.field)
		if !slices.Contains(by, it.id) {
			by = append(by, it.id)
		}
	}
	if len(by) != 0 {
		a.effects = append(a.effects, effect{kind: KeepsOld, object: object, by: by, count: 1, field: field})
	}
}

// loses notes an object that names one that goes.
func (a *Affects) loses(object told, target usedKey, field string, named bool) {
	id, ok := a.gone[target]
	if !ok {
		return
	}
	for i := range a.effects {
		if e := &a.effects[i]; e.kind == LosesTarget && e.object == object {
			if !slices.Contains(e.by, id) {
				e.by = append(slices.Clip(e.by), id) // An answer of its own can share it.
			}
			e.named = e.named && named
			return
		}
	}
	a.effects = append(a.effects, effect{kind: LosesTarget, object: object, by: []string{id}, count: 1, field: field, named: named})
}

// names reads what an object that stays needs.
func (a *Affects) names(object told, body map[string]any) {
	if len(a.gone) == 0 {
		return
	}
	switch {
	case object.is("networking.k8s.io", "Ingress"):
		eachBackend(body, func(service, field string) {
			a.loses(object, usedKey{"Service", object.Namespace, service}, field, false)
		})
	case object.runsPods():
		t := templateIn(Key{object.Namespace, object.Name}, body, podIn(object.Kind, body))
		for _, use := range t.items {
			if !use.Optional {
				a.loses(object, usedKey{use.Kind, use.Namespace, use.Name}, use.Field, false)
			}
		}
		for _, at := range t.addresses {
			if k := (usedKey{"Service", cmp.Or(at.namespace, object.Namespace), at.name}); at.sure || at.full || slices.Contains(a.ports[k], at.port) {
				a.loses(object, k, at.field, true)
			}
		}
	}
}

func eachBackend(ingress map[string]any, visit func(service, field string)) {
	if name := textAt(ingress, "spec", "defaultBackend", "service", "name"); name != "" {
		visit(name, "spec.defaultBackend")
	}
	for i, value := range listAt(ingress, "spec", "rules") {
		rule, _ := value.(map[string]any)
		each(rule, func(path map[string]any) {
			if name := textAt(path, "backend", "service", "name"); name != "" {
				visit(name, "spec.rules["+strconv.Itoa(i)+"]")
			}
		}, "http", "paths")
	}
}

// autoscales notes the workload that an autoscaler sets, where the change writes its replicas or brings the autoscaler.
func (a *Affects) autoscales(object told, body map[string]any, comes bool, change []Touched) {
	target := fieldsAt(body, "spec", "scaleTargetRef")
	k := usedKey{textAt(target, "kind"), object.Namespace, textAt(target, "name")}
	a.loses(object, k, "spec.scaleTargetRef", false)
	it, ok := a.scaled[k]
	if !ok && comes {
		for i := range change {
			if t := &change[i]; keyOf(t.Object) == k && t.After != nil {
				it, ok = scaling{t.ID, told{Object: t.Object, id: t.ID}}, true
			}
		}
	}
	if !ok {
		return
	}
	least, stated := numberIn(body, "spec", "minReplicas")
	if !stated {
		least = 1
	}
	most, _ := numberIn(body, "spec", "maxReplicas")
	a.effects = append(a.effects, effect{kind: Autoscaled, object: it.object, by: []string{cmp.Or(object.id, it.id)}, count: 1, least: least, most: most, field: "spec.scaleTargetRef"})
}

// serves notes a Service that stays before workloads in motion.
func (a *Affects) serves(t *Touched, moving map[string]labels.Set) {
	stated := textSet(fieldsAt(t.After, "spec", "selector"))
	if len(stated) == 0 {
		return
	}
	selector := labels.SelectorFromSet(stated)
	for _, id := range slices.Sorted(mapKeys(moving)) {
		if selector.Matches(moving[id]) {
			a.served[keyOf(t.Object)] = append(a.served[keyOf(t.Object)], id)
			a.followers = append(a.followers, follower{told{Object: t.Object, id: t.ID}, id, "spec.selector"})
		}
	}
}

func mapKeys[V any](in map[string]V) func(func(string) bool) {
	return func(yield func(string) bool) {
		for k := range in {
			if !yield(k) {
				return
			}
		}
	}
}

// leads notes an Ingress that leads to such a Service.
func (a *Affects) leads(object told, body map[string]any) {
	if !object.is("networking.k8s.io", "Ingress") {
		return
	}
	seen := make(map[string]bool)
	eachBackend(body, func(service, field string) {
		for _, id := range a.served[usedKey{"Service", object.Namespace, service}] {
			if !seen[id] {
				seen[id] = true
				a.followers = append(a.followers, follower{object, id, field})
			}
		}
	})
}

// asks answers which lists can say who else is touched: only of the kinds and in the namespaces where somebody can be.
func (a *Affects) asks() {
	add := func(namespace string, kinds ...cluster.Kind) {
		for _, kind := range kinds {
			if q := (cluster.Query{Kind: kind, Namespace: namespace}); namespace != "" && !slices.Contains(a.queries, q) {
				a.queries = append(a.queries, q)
			}
		}
	}
	for k := range a.gone {
		if _, scales := scaledKinds[k.kind]; scales {
			add(k.namespace, autoscalerKind)
			continue
		}
		add(k.namespace, deploymentKind, statefulKind, daemonSetKind, cronJobKind)
		if k.kind == "Service" {
			add(k.namespace, ingressKind)
		}
	}
	for k := range a.changed {
		add(k.namespace, deploymentKind, statefulKind, daemonSetKind)
	}
	for k := range a.scaled {
		add(k.namespace, autoscalerKind)
	}
	for k := range a.served {
		add(k.namespace, ingressKind)
	}
	slices.SortFunc(a.queries, func(a, b cluster.Query) int {
		return cmp.Or(cmp.Compare(a.Namespace, b.Namespace), cmp.Compare(a.Kind.String(), b.Kind.String()))
	})
}

// Queries are the lists that Others needs.
func (a *Affects) Queries() []cluster.Query { return a.queries }

// Listed is the answer to one of the queries: the objects, or why there are none. Unread is set where the list is not
// whole, and Needs is the permission that was refused.
type Listed struct {
	Objects       []unstructured.Unstructured
	Needs, Unread string
}

var kindNames = map[cluster.Kind]string{
	deploymentKind: "Deployment", statefulKind: "StatefulSet", daemonSetKind: "DaemonSet", cronJobKind: "CronJob", ingressKind: "Ingress", autoscalerKind: "HorizontalPodAutoscaler",
}

// Answer adds what others in the cluster feel of the change. listed has an answer for each of Queries.
func (a *Affects) Answer(listed []Listed, owner Ownership) map[string]any {
	all := &Affects{
		effects: slices.Clone(a.effects), followers: slices.Clone(a.followers), own: a.own, gone: a.gone, ports: a.ports, changed: a.changed, scaled: a.scaled, served: a.served,
	}
	unread := []any{}
	for i, q := range a.queries {
		if i >= len(listed) {
			break
		}
		found := listed[i]
		if found.Needs != "" || found.Unread != "" {
			gap := gap{found.Needs, found.Unread}.object()
			gap["kind"], gap["namespace"] = kindNames[q.Kind], q.Namespace
			unread = append(unread, gap)
		}
		for j := range found.Objects {
			item := &found.Objects[j]
			object := Object{APIVersion: item.GetAPIVersion(), Kind: kindNames[q.Kind], Namespace: q.Namespace, Name: item.GetName()}
			if all.own[keyOf(object)] {
				continue
			}
			if object.APIVersion == "" { // Items of a list can leave it out.
				object.APIVersion = q.Group + "/v1"
			}
			other := told{Object: object}
			_, other.claimedBy = owner(item)
			all.names(other, item.Object)
			switch {
			case q.Kind == ingressKind:
				all.leads(other, item.Object)
			case q.Kind == autoscalerKind:
				all.autoscales(other, item.Object, false, nil)
			case object.lasts():
				all.keepsOld(other, templateIn(Key{q.Namespace, object.Name}, item.Object, podIn(object.Kind, item.Object)))
			}
		}
	}
	return all.fields(unread, a.unread)
}

func (a *Affects) fields(unread []any, objects []string) map[string]any {
	slices.SortStableFunc(a.effects, func(x, y effect) int {
		return cmp.Or(cmp.Compare(slices.Index(effectOrder, x.kind), slices.Index(effectOrder, y.kind)), cmp.Compare(x.object.Kind, y.object.Kind), cmp.Compare(x.object.Namespace, y.object.Namespace), cmp.Compare(x.object.Name, y.object.Name))
	})
	totals := make(map[string]any)
	for _, e := range a.effects {
		n, _ := totals[string(e.kind)].(int64)
		totals[string(e.kind)] = n + e.count
	}
	effects := make([]any, min(len(a.effects), maxEffects))
	for i := range effects {
		effects[i] = a.effects[i].fields()
	}
	followers := make([]any, min(len(a.followers), maxEffects))
	for i := range followers {
		f := a.followers[i]
		followers[i] = map[string]any{"object": f.object.fields(), "of": f.workload, "field": f.field}
	}
	return map[string]any{
		"effects": effects, "moreEffects": len(a.effects) - len(effects), "totals": totals,
		"followers": followers, "moreFollowers": len(a.followers) - len(followers), "unread": unread, "unreadObjects": List(objects),
	}
}
