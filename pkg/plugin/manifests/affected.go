package manifests

import (
	"cmp"
	"encoding/json"
	"maps"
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
	LosesPods     EffectKind = "pods"      // a Service that leads to no Pod any more, or to none of a port
	Unreached     EffectKind = "unreached" // the last way in by a host goes
	LosesHost     EffectKind = "host"      // one way in goes, and another one stays
	LosesPath     EffectKind = "path"      // a path of a host goes, and others stay
	OtherEntry    EffectKind = "entry"     // a host leads to it by another path or port
	LosesTarget   EffectKind = "target"    // what it names goes
	Unscaled      EffectKind = "unscaled"  // its autoscaler goes
	Idle          EffectKind = "idle"      // a CronJob that makes no Job any more
	NoSpare       EffectKind = "spare"     // for a moment none of its Pods is there
	Leads         EffectKind = "leads"     // a Service that leads to Pods of somebody else
	Fewer         EffectKind = "fewer"     // it leads to only some of its Pods
	GetsPods      EffectKind = "back"      // a Service that led to no Pod, and does then
	OtherPort     EffectKind = "port"      // it leads to another port, or is reached by another one
	KeepsOld      EffectKind = "old"       // its Pods go on with the variables that they started with
	MayRestart    EffectKind = "may"       // the same, and its marks ask some program to start it again
	Renews        EffectKind = "renews"    // its files change while its Pods run
	Waits         EffectKind = "waits"     // its template changes, and its Pods only when somebody lets them
	Restarts      EffectKind = "restart"   // its Pods are replaced
	Autoscaled    EffectKind = "scale"     // an autoscaler sets its replicas
	Stops         EffectKind = "stop"      // its Pods end
	VolumesRemain EffectKind = "kept"      // claims that nobody deletes
)

var effectOrder = []EffectKind{LosesPods, Unreached, LosesTarget, NoSpare, LosesHost, LosesPath, Unscaled, Idle, Leads, Fewer, GetsPods, OtherEntry, OtherPort, KeepsOld, MayRestart, Waits, Restarts, Renews, Autoscaled, Stops, VolumesRemain}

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
	closed  map[usedKey]closedPorts
	changed map[usedKey]changedItems
	scaled  map[usedKey]scaling
	// served are the workloads behind a Service that are in motion.
	served map[usedKey][]string
	unread []string // objects of the change that nobody could read
	// backings are the workloads of the change, and services the Services that stay.
	backings []backing
	services []fronting
	open     ledger
	// depends are the parts of a changed object that a missing list leaves open.
	depends map[string][]string
	// stay are the Services of the change that are there after it, and workloads the workloads.
	stay      map[Key]told
	workloads map[usedKey]told
	closings  []closing
	ways      map[way]bool             // of the change, after it
	numbers   map[Key]map[string]int64 // of the Services that stay, the number of each port by its name and by itself
	shown     map[string]bool          // Secrets that an Ingress shows
	moving    map[string]bool          // workloads whose Pods restart or stop
	// outside are the Services that open a door of their own.
	outside map[Key]bool
	// unscaled are the workloads whose autoscaler goes, and scalers what the autoscalers of the change set after it.
	unscaled []effect
	scalers  map[usedKey]bool
	// ends are the ConfigMaps and Secrets that come or go.
	ends map[usedKey]string
	// parts are those of a route that are settled once each way which it loses ends somewhere.
	parts map[string][]string
	// opened are the ways that a route of the change has only after it.
	opened map[string][]way
	// beyond says that a Service goes, or a port of one: webhooks and other namespaces can name it, and nobody looks there.
	beyond  bool
	queries []cluster.Query
	// asked are the changed objects that each query is about.
	asked map[cluster.Query][]string
}

// closedPorts are the ports that a Service has no more.
type closedPorts struct {
	id      string
	numbers map[int64]bool
	names   map[string]bool
}

// Hook notes a hook of the change.
func (a *Affects) Hook(id string) { a.open.leave(id, partHook, byHook) }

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
	if rolling := fieldsAt(body, "spec", "updateStrategy", "rollingUpdate"); now == 1 && share(rolling["maxSurge"], now, true) == 0 {
		return 1, "spec.updateStrategy"
	}
	return -1, "" // A DaemonSet has one on each node, and each node is alone.
}

// AffectsOf reads what follows from the objects of a change alone. The rest needs what Queries names.
func AffectsOf(change []Touched) *Affects {
	a := &Affects{opened: make(map[string][]way), outside: make(map[Key]bool), scalers: make(map[usedKey]bool), numbers: make(map[Key]map[string]int64), ends: make(map[usedKey]string), parts: make(map[string][]string), open: make(ledger), depends: make(map[string][]string), stay: make(map[Key]told), workloads: make(map[usedKey]told), ways: make(map[way]bool), shown: make(map[string]bool), asked: make(map[cluster.Query][]string), closed: make(map[usedKey]closedPorts), own: make(map[usedKey]bool), ports: make(map[usedKey][]int64), gone: make(map[usedKey]string), changed: make(map[usedKey]changedItems), scaled: make(map[usedKey]scaling), served: make(map[usedKey][]string)}
	for i := range change {
		t := &change[i]
		k := keyOf(t.Object)
		a.own[k] = true
		a.open.begins(t)
		if t.After != nil && !t.Unread {
			switch object := (told{Object: t.Object, id: t.ID}); {
			case t.is("", "Service"):
				a.stay[Key{t.Namespace, t.Name}] = object
				if kind := kindOfService(t.After); kind == "LoadBalancer" || kind == "NodePort" {
					a.outside[Key{t.Namespace, t.Name}] = true
				}
				named := make(map[string]int64)
				each(t.After, func(port map[string]any) {
					n, _ := numberIn(port, "port")
					named[strconv.FormatInt(n, 10)] = n
					if name := textAt(port, "name"); name != "" {
						named[name] = n
					}
				}, "spec", "ports")
				a.numbers[Key{t.Namespace, t.Name}] = named
			case t.runsPods():
				a.workloads[k] = object
			}
		}
		if t.runsPods() && t.Kind != "CronJob" && !t.Unread {
			a.backings = append(a.backings, *backingOf(t))
		}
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
			a.beyond = a.beyond || t.Kind == "Service"
			if t.Kind == "Service" {
				a.open.settle(t.ID, partGone)
				a.open.leave(t.ID, partGone, byBeyond)
			}
		case t.Before != nil && t.After != nil && t.Changes && t.is("", "Service"):
			a.closes(t)
		case t.Before != nil && t.After != nil && t.Changes && t.group() == "" && (t.Kind == "ConfigMap" || t.Kind == "Secret"):
			if names := differing(t.Before, t.After); len(names) != 0 {
				a.changed[k] = changedItems{t.ID, names}
			}
		}
	}
	for i := range change {
		if t := &change[i]; t.After != nil && !t.Unread && (t.is("networking.k8s.io", "Ingress") || t.isRoute()) {
			for w := range waysOf(t.Object, t.After, a.numbers) {
				a.ways[w] = true
			}
		}
	}
	a.readers(change)
	a.relabels(change)
	moving := make(map[string]labels.Set) // Workloads whose Pods restart or stop, with the labels of these.
	for i := range change {
		if t := &change[i]; t.runsPods() {
			a.workload(t, moving)
		}
	}
	for i := range change {
		if t := &change[i]; t.Changes && !t.Unread {
			a.clockwork(t)
			if t.Before != nil && (t.is("networking.k8s.io", "Ingress") || t.isRoute()) {
				a.routes(t)
			}
		}
	}
	a.moving = make(map[string]bool, len(moving))
	for id := range moving {
		a.moving[id] = true
	}
	// An object that stays, or that comes, can name one that goes.
	for i := range change {
		t := &change[i]
		if t.After == nil {
			continue
		}
		a.names(told{Object: t.Object, id: t.ID}, t.After)
		if t.is("autoscaling", "HorizontalPodAutoscaler") {
			a.autoscales(told{Object: t.Object, id: t.ID}, t.After, t.Changes && !reflect.DeepEqual(bodyOf(t.Before), bodyOf(t.After)), change)
		}
		if t.is("", "Service") {
			a.serves(t, moving)
			if t.Before != nil {
				a.services = append(a.services, frontingOf(told{Object: t.Object, id: t.ID}, t.Before, t.After, t.Changes))
			}
		}
	}
	for i := range change {
		if t := &change[i]; t.After != nil {
			a.leads(told{Object: t.Object, id: t.ID}, t.After)
		}
	}
	for i := range change {
		if t := &change[i]; t.is("", "Service") && t.Changes && !t.Unread && t.Before != nil && t.After != nil {
			a.follows(t)
		}
	}
	a.asks()
	return a
}

// closes notes the ports that a Service has no more.
func (a *Affects) closes(t *Touched) {
	out := closedPorts{id: t.ID, numbers: make(map[int64]bool), names: make(map[string]bool)}
	for i, body := range []map[string]any{t.Before, t.After} {
		each(body, func(port map[string]any) {
			n, _ := numberIn(port, "port")
			name := textAt(port, "name")
			if i == 0 {
				out.numbers[n], out.names[name] = true, true
			} else {
				delete(out.numbers, n)
				delete(out.names, name)
			}
		}, "spec", "ports")
	}
	delete(out.names, "")
	if len(out.numbers)+len(out.names) != 0 {
		a.closed[keyOf(t.Object)], a.beyond = out, true
	}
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
		if t.Kind != "CronJob" && now > 0 && !t.ended() {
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
	if t.Kind == "DaemonSet" && !reflect.DeepEqual(placed(pod), placed(podIn(t.Kind, t.After))) {
		a.open.leave(t.ID, "spec/template", byRule) // Which nodes get one, only the nodes can say.
	}
	if now != next {
		a.scaled[keyOf(t.Object)] = scaling{t.ID, object}
	}
	same, stale := reflect.DeepEqual(pod, podIn(t.Kind, t.After)), int64(0)
	if same && next != 0 && t.letsGo() {
		stale = t.stale() // The template that waits comes to the Pods now.
	}
	if (same && stale == 0) || next == 0 {
		if next < now {
			a.effects = append(a.effects, effect{kind: Stops, object: object, by: []string{t.ID}, count: now - next, field: "spec.replicas", unsure: !t.Sure})
		}
		if same && next != 0 {
			a.keepsOld(object, t.After, now)
		}
		return
	}
	if now == 0 {
		return
	}
	count := now
	if same {
		count = stale
	} else if hold := heldIn(t.Kind, t.Before); hold != "" && t.held() == "" && t.stale() > 0 {
		// The Pods run the template before the one that was held. It can be this one, and only a ReplicaSet could tell.
		a.effects = append(a.effects, effect{kind: MayRestart, object: object, by: []string{t.ID}, count: 1, field: hold})
		if down, field := downIn(t.Object, t.After, now, next); down >= min(now, next) && down > 0 {
			a.effects = append(a.effects, effect{kind: NoSpare, object: object, by: []string{t.ID}, count: 1, field: field, unsure: !t.Sure})
		}
		return
	}
	restart := effect{kind: Restarts, object: object, by: []string{t.ID}, count: count, from: now, to: next, field: "spec.template", down: -1, unsure: !t.Sure}
	if field := t.held(); field != "" {
		restart.kind, restart.field = Waits, field
	} else {
		if first, ok := numberIn(t.After, "spec", "updateStrategy", "rollingUpdate", "partition"); ok && t.Kind == "StatefulSet" {
			restart.count = min(count, max(0, now-first)) // Only the Pods from that number on.
			if waits := count - restart.count; waits > 0 {
				a.effects = append(a.effects, effect{kind: Waits, object: object, by: []string{t.ID}, count: waits, field: "spec.updateStrategy.rollingUpdate.partition", unsure: !t.Sure})
			}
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
func (a *Affects) keepsOld(object told, body map[string]any, now int64) {
	a.reads(object, body)
	if now == 0 || len(a.changed) == 0 { // The first Pod starts with what is there then.
		return
	}
	t := templateIn(Key{object.Namespace, object.Name}, body, podIn(object.Kind, body))
	var by []string
	field, kind := "", MayRestart
	for _, v := range t.variables {
		it, ok := a.changed[usedKey{v.kind, object.Namespace, v.name}]
		if !ok || v.item != "" && !it.names[v.item] {
			continue
		}
		field = cmp.Or(field, v.field)
		if !reloads(body, object.Kind, v.kind, v.name) {
			kind = KeepsOld
		}
		if !slices.Contains(by, it.id) {
			by = append(by, it.id)
		}
	}
	if len(by) == 0 {
		kind = Renews
		for _, v := range t.renewed {
			if it, ok := a.changed[usedKey{v.kind, object.Namespace, v.name}]; ok && (v.item == "" || it.names[v.item]) {
				field = cmp.Or(field, v.field)
				if !slices.Contains(by, it.id) {
					by = append(by, it.id)
				}
			}
		}
	}
	if len(by) != 0 {
		a.effects = append(a.effects, effect{kind: kind, object: object, by: by, count: 1, field: field})
	}
}

// loses notes an object that names one that goes.
func (a *Affects) loses(object told, target usedKey, field string, named bool) {
	if id, ok := a.gone[target]; ok {
		a.without(object, id, field, named)
	}
}

// calls notes an object that names a Service that goes, or a port that it has no more.
func (a *Affects) calls(object told, service Key, number int64, port, field string, named bool) {
	k := usedKey{"Service", service.Namespace, service.Name}
	a.loses(object, k, field, named)
	if it := a.closed[k]; it.numbers[number] || it.names[port] {
		a.without(object, it.id, field, named)
	}
}

func (a *Affects) without(object told, id, field string, named bool) {
	a.open.settle(id, partGone) // Who names it is found.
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
	if len(a.gone)+len(a.closed) == 0 {
		return
	}
	switch {
	case object.is("networking.k8s.io", "Ingress"), object.isRoute():
		eachBackend(object.Object, body, func(service Key, number int64, port, field string) {
			a.calls(object, service, number, port, field, false)
		})
		if !object.isRoute() {
			each(body, func(tls map[string]any) {
				a.loses(object, usedKey{"Secret", object.Namespace, textAt(tls, "secretName")}, "spec.tls", false)
			}, "spec", "tls")
		}
	case object.is("", "Service"):
		if host := textAt(body, "spec", "externalName"); textAt(body, "spec", "type") == "ExternalName" {
			for _, at := range hostsIn(host, true) {
				if at.namespace != "" {
					a.loses(object, usedKey{"Service", at.namespace, at.name}, "spec.externalName", false)
				}
			}
		}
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
				if at.port != 0 {
					a.calls(object, Key{k.namespace, k.name}, at.port, "", at.field, true)
				}
			}
		}
	}
}

// eachBackend visits the Services that an Ingress or an HTTPRoute leads to, with the port that it names.
func eachBackend(o Object, body map[string]any, visit func(service Key, number int64, port, field string)) {
	lead := func(backend map[string]any, field string) {
		service := fieldsAt(backend, "service")
		if name := textAt(service, "name"); name != "" {
			n, _ := numberIn(service, "port", "number")
			visit(Key{o.Namespace, name}, n, textAt(service, "port", "name"), field)
		}
	}
	lead(fieldsAt(body, "spec", "defaultBackend"), "spec.defaultBackend")
	for i, value := range listAt(body, "spec", "rules") {
		rule, _ := value.(map[string]any)
		field := "spec.rules[" + strconv.Itoa(i) + "]"
		each(rule, func(path map[string]any) { lead(fieldsAt(path, "backend"), field) }, "http", "paths")
		if o.isRoute() {
			each(rule, func(to map[string]any) {
				if name := textAt(to, "name"); name != "" && textAt(to, "group") == "" && cmp.Or(textAt(to, "kind"), "Service") == "Service" {
					n, _ := numberIn(to, "port")
					visit(Key{cmp.Or(textAt(to, "namespace"), o.Namespace), name}, n, "", field)
				}
			}, "backendRefs")
		}
	}
}

// autoscales notes the workload that an autoscaler sets, where the change writes its replicas or brings the autoscaler.
func (a *Affects) autoscales(object told, body map[string]any, comes bool, change []Touched) {
	target := fieldsAt(body, "spec", "scaleTargetRef")
	k := usedKey{textAt(target, "kind"), object.Namespace, textAt(target, "name")}
	a.loses(object, k, "spec.scaleTargetRef", false)
	it, ok := a.scaled[k]
	var by []string
	if ok {
		by = append(by, it.id)
	}
	if comes {
		by = append(by, object.id)
	}
	if !ok && comes {
		for i := range change {
			if t := &change[i]; keyOf(t.Object) == k && t.After != nil {
				it, ok = scaling{t.ID, told{Object: t.Object, id: t.ID}}, true
			}
		}
	}
	if !ok {
		return // What it scales is no part of the change.
	}
	if comes {
		a.open.settle(object.id, partNew, "spec/minReplicas", "spec/maxReplicas")
	}
	least, stated := numberIn(body, "spec", "minReplicas")
	if !stated {
		least = 1
	}
	most, _ := numberIn(body, "spec", "maxReplicas")
	a.effects = append(a.effects, effect{kind: Autoscaled, object: it.object, by: by, count: 1, least: least, most: most, field: "spec.scaleTargetRef"})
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

// trails notes that a Service leads to a workload in motion, by labels that its template does not have.
func (a *Affects) trails(service told, id string) {
	if !slices.ContainsFunc(a.followers, func(f follower) bool { return f.object == service && f.workload == id }) {
		a.followers = append(a.followers, follower{service, id, "spec.selector"})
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

// leads notes an Ingress or an HTTPRoute that leads to such a Service.
func (a *Affects) leads(object told, body map[string]any) {
	if !object.is("networking.k8s.io", "Ingress") && !object.isRoute() {
		return
	}
	seen := make(map[string]bool)
	eachBackend(object.Object, body, func(service Key, _ int64, _, field string) {
		for _, id := range a.served[usedKey{"Service", service.Namespace, service.Name}] {
			if !seen[id] {
				seen[id] = true
				a.followers = append(a.followers, follower{object, id, field})
			}
		}
	})
}

// asks answers which lists can say who else is touched: only of the kinds and in the namespaces where somebody can be.
func (a *Affects) asks() {
	add := func(namespace, id string, kinds ...cluster.Kind) {
		for _, kind := range kinds {
			q := cluster.Query{Kind: kind, Namespace: namespace}
			if namespace == "" {
				continue
			}
			if !slices.Contains(a.queries, q) {
				a.queries = append(a.queries, q)
			}
			if id != "" {
				a.asked[q] = append(a.asked[q], id)
			}
		}
	}
	for k, id := range a.gone {
		if _, scales := scaledKinds[k.kind]; scales {
			add(k.namespace, id, autoscalerKind)
			continue
		}
		add(k.namespace, id, deploymentKind, statefulKind, daemonSetKind, cronJobKind)
		switch k.kind {
		case "Service":
			add(k.namespace, id, ingressKind, routeKind, serviceKind)
		case "Secret":
			add(k.namespace, id, ingressKind)
		}
	}
	for k, it := range a.closed {
		add(k.namespace, it.id, deploymentKind, statefulKind, daemonSetKind, cronJobKind, ingressKind, routeKind)
	}
	for k, it := range a.changed {
		add(k.namespace, it.id, deploymentKind, statefulKind, daemonSetKind, cronJobKind)
	}
	for k, it := range a.scaled {
		add(k.namespace, it.id, autoscalerKind)
	}
	for k := range a.served {
		add(k.namespace, "", ingressKind, routeKind)
	}
	for _, e := range a.unscaled {
		add(e.object.Namespace, e.by[0], autoscalerKind)
	}
	for _, c := range a.closings {
		add(c.service.Namespace, c.by, ingressKind, routeKind)
	}
	for i := range a.services {
		if s := &a.services[i]; a.suspect(s) {
			add(s.object.Namespace, "", podKind)
		}
	}
	for i := range a.backings {
		if b := &a.backings[i]; len(b.renamed) != 0 {
			a.depends[b.id] = append(a.depends[b.id], "spec/template/labels")
			add(b.namespace, b.id, budgetKind, policyKind)
		}
		if b := &a.backings[i]; b.moves {
			add(b.namespace, "", podKind, serviceKind) // A Service of somebody else can lead to them too.
		} else if b.comes {
			a.depends[b.id] = append(a.depends[b.id], b.part())
			add(b.namespace, b.id, serviceKind)
		}
	}
	slices.SortFunc(a.queries, func(a, b cluster.Query) int {
		return cmp.Or(cmp.Compare(a.Namespace, b.Namespace), cmp.Compare(a.String(), b.String()))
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
	podKind: "Pod", serviceKind: "Service", routeKind: "HTTPRoute", budgetKind: "PodDisruptionBudget", policyKind: "NetworkPolicy",
}

// Answer adds what others in the cluster feel of the change. listed has an answer for each of Queries.
func (a *Affects) Answer(listed []Listed, owner Ownership) map[string]any {
	all := &Affects{
		effects: slices.Clone(a.effects), followers: slices.Clone(a.followers), own: a.own, gone: a.gone, ports: a.ports, changed: a.changed, scaled: a.scaled, served: a.served,
		closed: a.closed, backings: a.backings, services: slices.Clone(a.services), open: a.open.clone(), beyond: a.beyond,
		closings: a.closings, stay: a.stay, workloads: a.workloads, shown: a.shown, moving: a.moving, ends: a.ends, parts: a.parts, opened: a.opened, outside: a.outside, unscaled: a.unscaled,
	}
	unread := []any{}
	ways, blind := maps.Clone(a.ways), make(map[string]bool) // Namespaces where nobody knows every way in.
	scalers, unscaled := maps.Clone(a.scalers), make(map[string]bool)
	pods := make(map[string][]livePod)
	whole := make(map[string]bool)
	for i, q := range a.queries {
		if i >= len(listed) {
			break
		}
		found := listed[i]
		if found.Needs != "" || found.Unread != "" {
			gap := gap{found.Needs, found.Unread}.object()
			gap["kind"], gap["namespace"] = kindNames[q.Kind], q.Namespace
			unread = append(unread, gap)
			blind[q.Namespace] = blind[q.Namespace] || q.Kind == ingressKind || q.Kind == routeKind
			unscaled[q.Namespace] = unscaled[q.Namespace] || q.Kind == autoscalerKind
			for _, id := range a.asked[q] {
				for _, part := range a.depends[id] {
					all.open.lacks(id, part)
				}
			}
		} else if q.Kind == podKind {
			whole[q.Namespace] = true
		}
		for j := range found.Objects {
			item := &found.Objects[j]
			if q.Kind == podKind {
				if pod, alive := livePodOf(item); alive {
					pods[q.Namespace] = append(pods[q.Namespace], pod)
				}
				continue
			}
			object := Object{APIVersion: item.GetAPIVersion(), Kind: kindNames[q.Kind], Namespace: q.Namespace, Name: item.GetName()}
			if all.own[keyOf(object)] {
				continue
			}
			if object.APIVersion == "" { // Items of a list can leave it out.
				object.APIVersion = strings.TrimPrefix(q.Group+"/v1", "/")
			}
			other := told{Object: object}
			_, other.claimedBy = owner(item)
			all.names(other, item.Object)
			switch {
			case q.Kind == ingressKind, q.Kind == routeKind:
				all.leads(other, item.Object)
				for w := range waysOf(object, item.Object, a.numbers) {
					ways[w] = true
				}
			case q.Kind == budgetKind, q.Kind == policyKind:
				all.selected(q.Namespace, item.Object["spec"])
			case q.Kind == cronJobKind:
				all.reads(other, item.Object)
			case q.Kind == serviceKind:
				all.services = append(all.services, frontingOf(other, item.Object, item.Object, false))
			case q.Kind == autoscalerKind:
				all.autoscales(other, item.Object, false, nil)
				scalers[targetOf(q.Namespace, item.Object)] = true
			case object.lasts():
				all.keepsOld(other, item.Object, replicasIn(object, item.Object))
				all.optional(other, item.Object, replicasIn(object, item.Object))
			}
		}
	}
	all.reach(ways, blind)
	all.rescales(scalers, unscaled)
	for i := range all.services {
		s := &all.services[i]
		all.joins(s)
		all.stands(s, pods[s.object.Namespace], whole[s.object.Namespace])
	}
	return all.fields(unread, a.unread)
}

func (a *Affects) fields(unread []any, objects []string) map[string]any {
	slices.SortStableFunc(a.effects, func(x, y effect) int {
		return cmp.Or(cmp.Compare(slices.Index(effectOrder, x.kind), slices.Index(effectOrder, y.kind)), cmp.Compare(x.object.Kind, y.object.Kind), cmp.Compare(x.object.Namespace, y.object.Namespace), cmp.Compare(x.object.Name, y.object.Name))
	})
	totals := make(map[string]any)
	for _, e := range a.effects {
		for _, id := range e.by {
			a.open.felt(id, e.unsure)
		}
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
	notJudged, moreNotJudged := a.open.fields()
	return map[string]any{
		"notJudged": notJudged, "moreNotJudged": moreNotJudged, "beyond": a.beyond,
		"effects": effects, "moreEffects": len(a.effects) - len(effects), "totals": totals,
		"followers": followers, "moreFollowers": len(a.followers) - len(followers), "unread": unread, "unreadObjects": List(objects),
	}
}
