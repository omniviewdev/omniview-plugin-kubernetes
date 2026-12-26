package manifests

import (
	"cmp"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Whether a Service that stays still leads to a Pod. The change says what its workloads make their Pods of, and the
// Pods of now say whether there was one, and whether somebody else has one too.

var (
	routeKind  = cluster.Kind{Group: "gateway.networking.k8s.io", Resource: "httproutes"}
	policyKind = cluster.Kind{Group: "networking.k8s.io", Resource: "networkpolicies"}
)

// Labels that a controller puts on a Pod, and that no template has.
var givenLabels = []string{"statefulset.kubernetes.io/pod-name", "apps.kubernetes.io/pod-index", "pod-template-hash", "controller-revision-hash", "pod-template-generation"}

// podShape is what a workload makes its Pods of: their labels, and the ports that they name and number.
type podShape struct {
	labels  labels.Set
	names   map[string]int64
	numbers map[int64]bool
}

func sideOf(pod map[string]any) *podShape {
	s := &podShape{labels: textSet(fieldsAt(pod, "metadata", "labels")), names: make(map[string]int64), numbers: make(map[int64]bool)}
	for _, list := range []string{"initContainers", "containers"} { // One that starts first can go on beside the others.
		each(fieldsAt(pod, "spec"), func(c map[string]any) {
			each(c, func(port map[string]any) {
				n, ok := numberIn(port, "containerPort")
				if ok {
					s.numbers[n] = true
				}
				if name := textAt(port, "name"); name != "" {
					s.names[name] = n
				}
			}, "ports")
		}, list)
	}
	return s
}

// meets says that a selector can choose Pods of this side.
func (s *podShape) meets(selector labels.Set) bool { return s.meetsBut(selector, nil) }

// meetsBut leaves out labels that somebody else gives.
func (s *podShape) meetsBut(selector, given labels.Set) bool {
	if s == nil || len(selector) == 0 {
		return false
	}
	for name, value := range selector {
		if s.labels[name] != value && (given[name] != value || value == "") && !slices.Contains(givenLabels, name) {
			return false
		}
	}
	return true
}

// backing is a workload of the change. A side is nil where it has no Pods.
type backing struct {
	id, namespace string
	before, after *podShape
	// moves says that none of its Pods of now goes on with the labels that it has.
	moves bool
	// comes says that it has Pods, and had none. new says that it is not there yet.
	comes, new bool
	owner      Object
	// renamed are the labels of its Pods that get another value.
	renamed []string
}

func backingOf(t *Touched) *backing {
	b := &backing{id: t.ID, namespace: t.Namespace, owner: t.Object}
	if t.Before != nil && (t.Kind == "DaemonSet" || replicasIn(t.Object, t.Before) > 0) {
		b.before = sideOf(podIn(t.Kind, t.Before))
	}
	if t.After != nil && (t.Kind == "DaemonSet" || replicasIn(t.Object, t.After) > 0) {
		b.after = sideOf(podIn(t.Kind, t.After))
	}
	if b.before != nil && b.after != nil && t.stays() {
		b.after = b.before
	}
	b.comes, b.new = b.before == nil && b.after != nil, t.Before == nil
	b.moves = b.before != nil && (b.after == nil || !reflect.DeepEqual(b.before.labels, b.after.labels))
	return b
}

// part is what brings the first Pods.
func (b *backing) part() string {
	if b.new {
		return partNew
	}
	return "spec/replicas"
}

// stays says that some Pods of now go on although the template changes.
func (t *Touched) stays() bool {
	first, _ := numberIn(t.After, "spec", "updateStrategy", "rollingUpdate", "partition")
	return t.held() != "" || t.Kind == "StatefulSet" && first > 0
}

// held answers the field that keeps a new template from the Pods, or nothing.
func (t *Touched) held() string { return heldIn(t.Kind, t.After) }

func heldIn(kind string, body map[string]any) string {
	switch {
	case kind != "Deployment" && textAt(body, "spec", "updateStrategy", "type") == "OnDelete":
		return "spec.updateStrategy.type"
	case kind == "Deployment" && fieldsAt(body, "spec")["paused"] == true:
		return "spec.paused"
	}
	return ""
}

// letsGo says that more Pods than before may get the template of the workload.
func (t *Touched) letsGo() bool {
	const at = "partition"
	was, _ := numberIn(t.Before, "spec", "updateStrategy", "rollingUpdate", at)
	is, _ := numberIn(t.After, "spec", "updateStrategy", "rollingUpdate", at)
	return t.held() == "" && (heldIn(t.Kind, t.Before) != "" || t.Kind == "StatefulSet" && is < was)
}

// stale counts the Pods that do not have the template of the workload yet, as its controller says.
func (t *Touched) stale() int64 {
	all, updated := "replicas", "updatedReplicas"
	if t.Kind == "DaemonSet" {
		all, updated = "desiredNumberScheduled", "updatedNumberScheduled"
	}
	n, _ := numberIn(t.Before, "status", all)
	of, _ := numberIn(t.Before, "status", updated)
	return max(0, n-of)
}

// has says that a Pod of now is one of the workload, by its owner. The labels say nothing: somebody else can have the same.
func (b *backing) has(namespace string, pod livePod) bool {
	switch {
	case b.namespace != namespace:
		return false
	case b.owner.is("", "Pod"):
		return b.owner.Name == pod.name
	case b.owner.Kind == "Deployment": // Its ReplicaSets have its name, and the hash of a template.
		hash := pod.labels["pod-template-hash"]
		return pod.ownerKind == "ReplicaSet" && hash != "" && pod.owner == b.owner.Name+"-"+hash
	}
	return pod.ownerKind == b.owner.Kind && pod.owner == b.owner.Name
}

// livePod is a Pod of now.
type livePod struct {
	name, ownerKind, owner string
	waits                  bool // It says itself that it is not ready.
	*podShape
}

func livePodOf(item *unstructured.Unstructured) (livePod, bool) {
	phase := textAt(item.Object, "status", "phase")
	pod := livePod{name: item.GetName(), podShape: sideOf(item.Object)}
	each(item.Object, func(owner map[string]any) {
		if owner["controller"] == true {
			pod.ownerKind, pod.owner = textAt(owner, "kind"), textAt(owner, "name")
		}
	}, "metadata", "ownerReferences")
	pod.waits = phase == "Pending"
	each(item.Object, func(c map[string]any) { pod.waits = pod.waits || c["type"] == "Ready" && c["status"] != "True" }, "status", "conditions")
	return pod, phase != "Succeeded" && phase != "Failed" && item.GetDeletionTimestamp() == nil
}

// fronting is a Service that was there and that stays.
type fronting struct {
	object        told
	before, after labels.Set
	ports         []servicePort
	changes       bool
}

type servicePort struct {
	place string
	// name and number are where it leads, one of them. was says that the change leads it somewhere else.
	name   string
	number int64
	other  bool
}

func targetIn(port map[string]any) (string, int64) {
	if n, ok := numberIn(port, "targetPort"); ok {
		return "", n
	}
	if name := textAt(port, "targetPort"); name != "" {
		return name, 0
	}
	n, _ := numberIn(port, "port")
	return "", n
}

func frontingOf(object told, before, after map[string]any, changes bool) fronting {
	s := fronting{object: object, before: textSet(fieldsAt(before, "spec", "selector")), after: textSet(fieldsAt(after, "spec", "selector")), changes: changes}
	was := make(map[int64]map[string]any)
	each(before, func(port map[string]any) {
		n, _ := numberIn(port, "port")
		was[n] = port
	}, "spec", "ports")
	each(after, func(port map[string]any) {
		n, _ := numberIn(port, "port")
		next := servicePort{place: place("spec.ports", port) + ".targetPort"}
		next.name, next.number = targetIn(port)
		if old := was[n]; changes && old != nil {
			name, number := targetIn(old)
			next.other = name != next.name || number != next.number
		}
		s.ports = append(s.ports, next)
	}, "spec", "ports")
	return s
}

// suspect says that the change alone gives a reason to look at the Pods of now.
func (a *Affects) suspect(s *fronting) bool {
	if !reflect.DeepEqual(s.before, s.after) {
		return true
	}
	for i := range a.backings {
		if b := &a.backings[i]; b.namespace == s.object.Namespace && b.moves && (b.before.meets(s.before) || b.after.meets(s.after)) {
			return true
		}
	}
	return slices.ContainsFunc(s.ports, func(p servicePort) bool { return p.name != "" && a.misses(s, p) })
}

// misses says that no workload of the change has a port of that name, and that one had it or that the Service asks for
// it only now.
func (a *Affects) misses(s *fronting, p servicePort) bool {
	some, had := false, p.other
	for i := range a.backings {
		b := &a.backings[i]
		if b.namespace != s.object.Namespace {
			continue
		}
		if b.after.meets(s.after) {
			if b.after.offers(p.name) {
				return false
			}
			some = true
		}
		had = had || b.before.meets(s.before) && b.before.offers(p.name)
	}
	return some && had
}

// stands compares the Pods that a Service leads to with the ones that it will lead to. whole says that pods are all.
func (a *Affects) stands(s *fronting, pods []livePod, whole bool) {
	namespace := s.object.Namespace
	owner := func(pod livePod) *backing {
		for i := range a.backings {
			if a.backings[i].has(namespace, pod) {
				return &a.backings[i]
			}
		}
		return nil
	}
	before, after := labels.SelectorFromSet(s.before), labels.SelectorFromSet(s.after)
	a.leavesNumber(s)
	if !a.suspect(s) && !slices.ContainsFunc(pods, func(pod livePod) bool {
		of := owner(pod)
		return of != nil && (of.moves || a.moving[of.id]) && len(s.before) != 0 && before.Matches(pod.labels)
	}) {
		return
	}
	// given are labels of live Pods that their template does not have. Whoever adds them can add them again.
	given := make(map[*backing]labels.Set)
	// now says that a Pod of now is still chosen until the next one is ready.
	had, has, now := false, false, false
	brought := make(map[string]bool) // Ports that live Pods have, and that no template names.
	for _, pod := range pods {
		of := owner(pod)
		if of != nil && of.before != nil {
			for name, value := range pod.labels {
				if of.before.labels[name] != value && !slices.Contains(givenLabels, name) {
					if given[of] == nil {
						given[of] = make(labels.Set)
					}
					given[of][name] = value
				}
			}
		}
		had = had || len(s.before) != 0 && before.Matches(pod.labels)
		if of != nil && a.moving[of.id] && len(s.after) != 0 && after.Matches(pod.labels) {
			a.trails(s.object, of.id)
		}
		if len(s.after) == 0 || !after.Matches(pod.labels) {
			continue
		}
		now = now || of == nil || of.after.meetsBut(s.after, given[of])
		if of != nil && of.moves {
			continue
		}
		has = true
		for name := range pod.names {
			if of == nil || of.before == nil || !of.before.offers(name) {
				brought[name] = true
			}
		}
	}
	var by []string
	if s.changes {
		by = append(by, s.object.id)
	}
	for i := range a.backings {
		b := &a.backings[i]
		if b.namespace != namespace {
			continue
		}
		has = has || b.after.meets(s.after)
		if b.moves && (b.before.meets(s.before) || !had && b.after.meets(s.after) || slices.ContainsFunc(pods, func(pod livePod) bool { return owner(pod) == b && before.Matches(pod.labels) })) {
			by = append(by, b.id)
		}
	}
	if had && !has && slices.ContainsFunc(slices.Collect(maps.Keys(given)), func(b *backing) bool { return b.after.meetsBut(s.after, given[b]) }) {
		for _, id := range by {
			a.open.leave(id, "labels", byRule)
		}
		return
	}
	// Where the labels fitted already, its Pods are missing for another reason, and nobody knows whether they come.
	fitted := slices.ContainsFunc(a.backings, func(b backing) bool { return b.namespace == namespace && b.before.meets(s.before) })
	if !had && !fitted && has && whole && len(s.before) != 0 && len(by) != 0 {
		a.effects = append(a.effects, effect{kind: GetsPods, object: s.object, by: by, count: 1, field: "spec.selector"})
		a.settle(s, "spec/selector")
	}
	switch {
	case had && len(s.after) == 0:
		a.leave(s, "spec/selector", byRule) // Somebody else has to write its endpoints then.
	case had && !has && whole:
		a.effects = append(a.effects, effect{kind: LosesPods, object: s.object, by: by, count: 1, field: "spec.selector"})
		a.settle(s, "spec/selector", "spec/ports")
		return
	case !has && !whole:
		if s.changes {
			a.open.lacks(s.object.id, "spec/selector")
		}
	case had && !now && whole:
		for i := range a.backings {
			if b := &a.backings[i]; b.comes && b.namespace == namespace && b.after.meets(s.after) {
				a.open.settle(b.id, b.part()) // It takes the place of what was there.
				by = append(by, b.id)
			}
		}
		if !slices.ContainsFunc(a.effects, func(e effect) bool { return e.kind == NoSpare && e.object == s.object }) { // Its port can say so already.
			a.effects = append(a.effects, effect{kind: NoSpare, object: s.object, by: by, count: 1, field: "spec.selector"})
		}
	}
	// Pods that start again and that it chose only by a label which somebody else gave them.
	relies := slices.ContainsFunc(pods, func(pod livePod) bool {
		of := owner(pod)
		return of != nil && a.moving[of.id] && after.Matches(pod.labels) && !of.after.meets(s.after)
	})
	if s.changes && whole && had && has && !relies && !reflect.DeepEqual(s.before, s.after) {
		if same, fewer := a.behindIt(s, pods, owner); !same {
			kind := Leads
			if fewer {
				kind = Fewer
			}
			a.effects = append(a.effects, effect{kind: kind, object: s.object, by: []string{s.object.id}, count: 1, field: "spec.selector"})
			ready := func(pod livePod) bool { return !pod.waits && after.Matches(pod.labels) }
			if now && !slices.ContainsFunc(pods, ready) {
				a.effects = append(a.effects, effect{kind: NoSpare, object: s.object, by: []string{s.object.id}, count: 1, field: "spec.selector"})
			}
		}
		a.settle(s, "spec/selector")
	}
	for _, p := range s.ports {
		if p.name == "" || brought[p.name] || !a.misses(s, p) {
			continue
		}
		if !whole {
			if s.changes {
				a.open.lacks(s.object.id, "spec/ports")
			}
			return
		}
		for i := range a.backings {
			if b := &a.backings[i]; b.namespace == namespace && b.before.meets(s.before) && b.before.offers(p.name) && !slices.Contains(by, b.id) {
				by = append(by, b.id)
			}
		}
		a.effects = append(a.effects, effect{kind: LosesPods, object: s.object, by: by, count: 1, field: p.place})
		a.settle(s, "spec/ports")
		return
	}
}

// leave notes that a Service of the change is not judged.
func (a *Affects) leave(s *fronting, part, why string) {
	if s.changes {
		a.open.leave(s.object.id, part, why)
	}
}

// leavesNumber leaves a workload open that named the number which a Service leads to, and that names another one now.
// A container can listen on a port that it does not name, so nobody can say what comes of it.
func (a *Affects) leavesNumber(s *fronting) {
	for _, p := range s.ports {
		if p.other || p.name != "" {
			continue
		}
		var by []string
		still := false
		for i := range a.backings {
			b := &a.backings[i]
			if b.namespace != s.object.Namespace || !b.after.meets(s.after) {
				continue
			}
			still = still || b.after.numbers[p.number]
			if b.before.meets(s.before) && b.before.numbers[p.number] {
				by = append(by, b.id)
			}
		}
		if !still {
			for _, id := range by {
				a.open.leave(id, "spec/template/containerPort", byRule)
			}
		}
	}
}

func (a *Affects) settle(s *fronting, parts ...string) {
	if s.changes {
		a.open.settle(s.object.id, parts...)
	}
}

// behindIt says whether a Service chooses the same workloads and the same Pods of others as before, or only some of them. Where it asks for a
// label that a template does not have, it can choose one Pod of the workload and not another one, so each counts.
func (a *Affects) behindIt(s *fronting, pods []livePod, owner func(livePod) *backing) (same, fewer bool) {
	was, is := make(map[string]bool), make(map[string]bool)
	single := func(b *backing) bool {
		for _, selector := range []labels.Set{s.before, s.after} {
			for name, value := range selector {
				if (b.before == nil || b.before.labels[name] != value) && (b.after == nil || b.after.labels[name] != value) {
					return true
				}
			}
		}
		return false
	}
	for i := range a.backings {
		if b := &a.backings[i]; b.namespace == s.object.Namespace && !single(b) {
			if b.before.meets(s.before) {
				was[b.id] = true
			}
			if b.after.meets(s.after) {
				is[b.id] = true
			}
		}
	}
	for _, pod := range pods {
		name := "Pod/" + pod.name
		of := owner(pod)
		if of != nil && !single(of) {
			name = of.id
		}
		if labels.SelectorFromSet(s.before).Matches(pod.labels) {
			was[name] = true
		}
		if labels.SelectorFromSet(s.after).Matches(pod.labels) && (of == nil || of.after != nil && !of.moves) {
			is[name] = true
		}
	}
	for name := range is {
		if !was[name] {
			return false, false
		}
	}
	return len(was) == len(is), true
}

// offers says that a side names a port.
func (s *podShape) offers(name string) bool {
	if s == nil {
		return false
	}
	_, ok := s.names[name]
	return ok
}

// behind answers the numbers that a port of a Service leads to on the workloads of the change, and whether each of them
// names that port. Nobody behind it is not known either.
func (a *Affects) behind(namespace string, selector labels.Set, port map[string]any, side func(*backing) *podShape) (map[int64]bool, bool) {
	out, known := make(map[int64]bool), true
	name, number := targetIn(port)
	for i := range a.backings {
		b := &a.backings[i]
		s := side(b)
		if b.namespace != namespace || !s.meets(selector) {
			continue
		}
		if name != "" {
			n, ok := s.names[name]
			out[n], known = true, known && ok
		} else {
			out[number], known = true, known && s.numbers[number]
		}
	}
	return out, known && len(out) != 0
}

// answersNow says that a workload behind a port has Pods of now that name where it leads. The Service changes at once, and
// the next Pods are not ready yet.
func (a *Affects) answersNow(namespace string, selector labels.Set, port map[string]any) bool {
	name, number := targetIn(port)
	return slices.ContainsFunc(a.backings, func(b backing) bool {
		return b.namespace == namespace && b.before.meets(selector) && (name != "" && b.before.offers(name) || name == "" && b.before.numbers[number])
	})
}

// follows goes along each port of a Service that changes, up to the number in a container. It ends at the same one, or at
// another one that a template names. A port that nobody names stays open: a container can listen there without a word.
func (a *Affects) follows(t *Touched) {
	if _, ok := a.open[t.ID]["spec/ports"]; !ok {
		return
	}
	portOf := func(port map[string]any) string {
		n, _ := numberIn(port, "port")
		return strconv.FormatInt(n, 10)
	}
	was := make(map[string][]map[string]any)
	each(t.Before, func(port map[string]any) { was[portOf(port)] = append(was[portOf(port)], port) }, "spec", "ports")
	before, after := textSet(fieldsAt(t.Before, "spec", "selector")), textSet(fieldsAt(t.After, "spec", "selector"))
	followed := true
	var others []string
	gap := ""
	each(t.After, func(port map[string]any) {
		old := was[portOf(port)]
		at := slices.IndexFunc(old, func(o map[string]any) bool {
			return cmp.Or(textAt(o, "protocol"), "TCP") == cmp.Or(textAt(port, "protocol"), "TCP")
		})
		if at < 0 && len(old) == 0 {
			// Nobody can have used it. Where it opens a door to the outside, no rule knows who comes in.
			followed = followed && kindOfService(t.After) == "ClusterIP"
			return
		}
		field := place("spec.ports", port)
		if at < 0 {
			others = append(others, field+".protocol")
			at = 0
		}
		one := old[at]
		for name := range differs(one, port) {
			switch name {
			case "name", "protocol": // Who names it is looked at with the ports that are gone.
			case "targetPort":
				from, sure := a.behind(t.Namespace, before, one, func(b *backing) *podShape { return b.before })
				to, named := a.behind(t.Namespace, after, port, func(b *backing) *podShape { return b.after })
				if named && !a.answersNow(t.Namespace, after, port) {
					gap = cmp.Or(gap, field+".targetPort")
				}
				switch {
				case sure && named && maps.Equal(from, to):
				case named:
					others = append(others, field+".targetPort")
				default:
					followed = false
				}
			case "nodePort":
				_, had := numberIn(one, name)
				if _, has := numberIn(port, name); had && has {
					others = append(others, field+".nodePort")
				} else {
					followed = false
				}
			default:
				followed = false
			}
		}
	}, "spec", "ports")
	if gap != "" {
		a.effects = append(a.effects, effect{kind: NoSpare, object: told{Object: t.Object, id: t.ID}, by: []string{t.ID}, count: 1, field: gap, unsure: !t.Sure})
	}
	if len(others) != 0 {
		a.effects = append(a.effects, effect{kind: OtherPort, object: told{Object: t.Object, id: t.ID}, by: []string{t.ID}, count: 1, field: others[0], unsure: !t.Sure})
	}
	if followed {
		a.open.settle(t.ID, "spec/ports")
		if _, less := a.closed[keyOf(t.Object)]; less {
			a.open.leave(t.ID, "spec/ports", byBeyond)
		}
	}
}

func bodyOf(object map[string]any, but ...string) map[string]any {
	out := make(map[string]any, len(object))
	for name, value := range object {
		if name != "metadata" && name != "status" && !slices.Contains(but, name) {
			out[name] = value
		}
	}
	return out
}

func (o Object) isRoute() bool { return o.is("gateway.networking.k8s.io", "HTTPRoute") }

// ended says that a Job, or a Pod that nobody made again, is over: nothing of it stops.
func (t *Touched) ended() bool {
	if t.is("", "Pod") {
		phase := textAt(t.Before, "status", "phase")
		return phase == "Succeeded" || phase == "Failed"
	}
	over := textAt(t.Before, "status", "completionTime") != ""
	each(t.Before, func(c map[string]any) {
		over = over || (c["type"] == "Complete" || c["type"] == "Failed") && c["status"] == "True"
	}, "status", "conditions")
	return t.is("batch", "Job") && over
}

// ---- What starts a workload again ----

// reloads says that a mark of a workload asks a program in the cluster to start it again when the object changes.
// Nobody knows whether that program is there.
func reloads(body map[string]any, kind, object, name string) bool {
	part := strings.ToLower(object)
	for _, marks := range []map[string]any{fieldsAt(body, "metadata", "annotations"), fieldsAt(podIn(kind, body), "metadata", "annotations")} {
		for _, all := range []string{"reloader.stakater.com/auto", "reloader.stakater.com/search", part + ".reloader.stakater.com/auto"} {
			if marks[all] == "true" {
				return true
			}
		}
		listed, _ := marks[part+".reloader.stakater.com/reload"].(string)
		for one := range strings.SplitSeq(listed, ",") {
			if strings.TrimSpace(one) == name {
				return true
			}
		}
	}
	return false
}
