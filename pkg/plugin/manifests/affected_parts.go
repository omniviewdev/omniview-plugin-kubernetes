package manifests

import (
	"cmp"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

// Every part of a change begins as not judged: an object that comes or goes, and each field of one that is changed.
// Only a rule that has looked at exactly that part takes it off this list, with an effect or without one. So a kind or
// a field that no rule knows is told, and never silent.

// Parts of an object that comes and of one that goes. Every other part is the place of a field, as `spec/replicas`,
// `data/color` or `annotations/example.com/note`.
const (
	partNew   = "+"
	partGone  = "-"
	partTried = "?" // The API server did not try it, so what it will be is a guess.
	partHook  = "hook"
)

// Reasons why a part is not judged, the strongest first.
const (
	byRule   = "rule"   // no rule has looked at it
	byHook   = "hook"   // a hook can do anything
	byTrial  = "tried"  // the API server did not try it
	byList   = "list"   // a list is missing or cut
	byBeyond = "beyond" // somebody can name it where nobody looks
)

var reasonOrder = []string{byRule, byHook, byTrial, byList, byBeyond}

// ledger is what nobody has judged yet: of each changed object the parts, with the reason.
type ledger map[string]map[string]string

func (l ledger) clone() ledger {
	out := make(ledger, len(l))
	for id, parts := range l {
		out[id] = maps.Clone(parts)
	}
	return out
}

// settle takes parts off the list: a rule has looked at them. One that ends with `/` is everything below it.
func (l ledger) settle(id string, parts ...string) {
	for _, part := range parts {
		if strings.HasSuffix(part, "/") {
			maps.DeleteFunc(l[id], func(at, _ string) bool { return strings.HasPrefix(at, part) })
		} else {
			delete(l[id], part)
		}
	}
	if len(l[id]) == 0 {
		delete(l, id)
	}
}

func (l ledger) leave(id, part, why string) {
	if id == "" {
		return
	}
	if l[id] == nil {
		l[id] = make(map[string]string)
	}
	if at := slices.Index(reasonOrder, l[id][part]); at < 0 || slices.Index(reasonOrder, why) < at {
		l[id][part] = why
	}
}

// lacks says that a list is missing which could tell more of a part.
func (l ledger) lacks(id, part string) {
	if l[id] == nil {
		l[id] = make(map[string]string)
	}
	l[id][part] = byList
}

// felt says that an object has an effect. What a list or another namespace could add to it is told beside it, and does
// not make it less judged. A part without a rule stays.
// That nobody tried it goes only where the effect says so itself.
func (l ledger) felt(id string, unsure bool) {
	maps.DeleteFunc(l[id], func(_, why string) bool { return why == byList || why == byBeyond || unsure && why == byTrial })
	if len(l[id]) == 0 {
		delete(l, id)
	}
}

func (l ledger) fields() (out []any, more int) {
	ids := slices.Sorted(maps.Keys(l))
	out = make([]any, min(len(ids), maxEffects))
	for i := range out {
		parts := slices.Sorted(maps.Keys(l[ids[i]]))
		first := slices.MinFunc(parts, func(a, b string) int {
			return slices.Index(reasonOrder, l[ids[i]][a]) - slices.Index(reasonOrder, l[ids[i]][b])
		})
		item := map[string]any{"id": ids[i], "why": l[ids[i]][first], "more": int64(len(parts) - 1)}
		if len(first) > 1 && first != partHook {
			item["field"] = Clip(strings.ReplaceAll(first, "/", "."), maxName)
		}
		out[i] = item
	}
	return out, len(ids) - len(out)
}

// Fields that are looked at as one: what is in them does not matter, or a rule looks at all of it.
var closedFields = []string{"spec/template", "spec/jobTemplate", "spec/strategy", "spec/updateStrategy", "spec/selector"}

// partsOf answers what is different of an object that is changed.
func partsOf(before, after map[string]any) (out []string) {
	for _, marks := range []string{"labels", "annotations"} {
		was, is := fieldsAt(before, "metadata", marks), fieldsAt(after, "metadata", marks)
		for name := range differs(was, is) {
			out = append(out, marks+"/"+name)
		}
	}
	for name := range differs(bodyOf(before), bodyOf(after)) {
		out = append(out, changedIn(before[name], after[name], name)...)
	}
	return out
}

func differs(before, after map[string]any) map[string]bool {
	out := make(map[string]bool)
	for name, value := range before {
		if other, ok := after[name]; !ok || !reflect.DeepEqual(value, other) {
			out[name] = true
		}
	}
	for name := range after {
		if _, ok := before[name]; !ok {
			out[name] = true
		}
	}
	return out
}

func changedIn(before, after any, at string) (out []string) {
	was, one := before.(map[string]any)
	is, two := after.(map[string]any)
	if !one || !two || slices.Contains(closedFields, at) || strings.Count(at, "/") > 2 {
		return []string{at}
	}
	for name := range differs(was, is) {
		out = append(out, changedIn(was[name], is[name], at+"/"+name)...)
	}
	return out
}

// Marks that say which chart and version an object is from, and marks of Helm, kubectl and a controller for themselves.
// Nothing else reads them, whatever the kind is.
var ownMarks = []string{
	"labels/helm.sh/chart", "labels/chart", "labels/heritage", "labels/app.kubernetes.io/version", "labels/app.kubernetes.io/managed-by",
	"annotations/meta.helm.sh/release-name", "annotations/meta.helm.sh/release-namespace", "annotations/kubectl.kubernetes.io/last-applied-configuration", "annotations/deployment.kubernetes.io/revision",
}

// begins puts every part of a change on the list, and takes off what a rule about this one object follows to its end.
// Where another object decides, as with a Service, a reader or a route, the part stays until somebody has followed it to
// a named end: an effect, or the same as before.
func (l ledger) begins(t *Touched) {
	switch {
	case !t.Changes || t.Unread:
		return
	case t.Before == nil:
		l.leave(t.ID, partNew, byRule)
	case t.After == nil:
		l.leave(t.ID, partGone, byRule)
	default:
		for _, part := range partsOf(t.Before, t.After) {
			l.leave(t.ID, part, byRule)
		}
	}
	if !t.Sure && t.After != nil {
		l.leave(t.ID, partTried, byTrial)
	}
	l.settle(t.ID, ownMarks...)
	switch {
	case t.lasts(): // Its Pods are looked at, and whether they are replaced.
		l.settle(t.ID, partNew, partGone, "spec/replicas", "spec/template", "spec/paused", "spec/strategy", "spec/updateStrategy", "spec/minReadySeconds", "spec/progressDeadlineSeconds", "spec/revisionHistoryLimit")
	case t.is("batch", "Job"), t.is("", "Pod"): // One that comes runs a program, and that can do anything, as a hook can.
		l.settle(t.ID, partGone)
	case t.is("batch", "CronJob"): // The next run is made from what is there then. A new one runs a program, as a Job.
		l.settle(t.ID, "spec/jobTemplate", "spec/schedule", "spec/successfulJobsHistoryLimit", "spec/failedJobsHistoryLimit")
	case t.is("policy", "PodDisruptionBudget"): // A rollout does not ask it.
		l.settle(t.ID, partNew, partGone, "spec/minAvailable", "spec/maxUnavailable", "spec/selector")
	case t.is("", "Service"):
		if t.Before == nil && kindOfService(t.After) == "ClusterIP" && len(fieldsAt(t.After, "metadata", "annotations")) == countOwn(t.After) {
			l.settle(t.ID, partNew) // A new name, that nobody outside of the cluster can reach.
		}
	}
}

func kindOfService(body map[string]any) string {
	if kind := textAt(body, "spec", "type"); kind != "" {
		return kind
	}
	return "ClusterIP"
}

func countOwn(body map[string]any) (n int) {
	for name := range fieldsAt(body, "metadata", "annotations") {
		if slices.Contains(ownMarks, "annotations/"+name) {
			n++
		}
	}
	return n
}

// ---- Who reads a ConfigMap, a Secret, a claim or an account ----

// readers looks at who of the change names such an object. The ones of others are looked at with the lists.
func (a *Affects) readers(change []Touched) {
	kinds := []string{"ConfigMap", "Secret", "ServiceAccount", "PersistentVolumeClaim"}
	before, after := make(map[usedKey]bool), make(map[usedKey]bool)
	var own []*Touched // The workloads whose Pods go on.
	for i := range change {
		t := &change[i]
		if !t.runsPods() || t.Unread {
			continue
		}
		for at, body := range map[*map[usedKey]bool]map[string]any{&before: t.Before, &after: t.After} {
			if body == nil {
				continue
			}
			for _, use := range templateIn(Key{t.Namespace, t.Name}, body, podIn(t.Kind, body)).items {
				(*at)[usedKey{use.Kind, use.Namespace, use.Name}] = true
			}
		}
		if t.After != nil && (t.Kind == "CronJob" || t.lasts() && a.starts(t)) {
			a.reads(told{Object: t.Object, id: t.ID}, t.After)
		}
		if t.Before != nil && t.After != nil && t.lasts() && !a.starts(t) {
			own = append(own, t)
		}
	}
	for i := range change {
		t := &change[i]
		if t.group() != "" || !slices.Contains(kinds, t.Kind) || !t.Changes || t.Unread {
			continue
		}
		k := keyOf(t.Object)
		if t.Before == nil || t.After == nil {
			a.ends[k] = t.ID
		}
		if t.Before == nil && after[k] {
			a.open.settle(t.ID, partNew) // Who names it comes with it.
		}
		// Who named it goes, or names something else now. With a claim its data goes too, and no rule knows where that is.
		if t.After == nil && t.Kind != "PersistentVolumeClaim" {
			if before[k] {
				a.open.settle(t.ID, partGone)
			}
			a.depends[t.ID] = append(a.depends[t.ID], partGone)
		}
		if t.Before != nil && t.After != nil {
			for part := range a.open[t.ID] {
				if strings.HasPrefix(part, "data/") || strings.HasPrefix(part, "binaryData/") || strings.HasPrefix(part, "stringData/") {
					a.depends[t.ID] = append(a.depends[t.ID], part)
				}
			}
		}
	}
	for _, t := range own {
		a.optional(told{Object: t.Object, id: t.ID}, t.After, replicasIn(t.Object, t.Before))
	}
	// The certificate that an Ingress shows is another one, and visitors see it.
	for i := range change {
		if t := &change[i]; t.After != nil && t.is("networking.k8s.io", "Ingress") {
			each(t.After, func(tls map[string]any) {
				if it, ok := a.changed[usedKey{"Secret", t.Namespace, textAt(tls, "secretName")}]; ok {
					a.shown[it.id] = true
				}
			}, "spec", "tls")
		}
	}
}

// starts says that all Pods of a workload begin with what is there after the change.
func (a *Affects) starts(t *Touched) bool {
	if replicasIn(t.Object, t.Before) == 0 && t.Before != nil && t.Kind != "DaemonSet" {
		return true
	}
	return t.Before == nil || !reflect.DeepEqual(podIn(t.Kind, t.Before), podIn(t.Kind, t.After)) && !t.stays()
}

// reads takes the items off the list that a workload reads.
func (a *Affects) reads(object told, body map[string]any) {
	if len(a.changed) == 0 {
		return
	}
	t := templateIn(Key{object.Namespace, object.Name}, body, podIn(object.Kind, body))
	for _, v := range slices.Concat(t.variables, t.renewed) {
		it, ok := a.changed[usedKey{v.kind, object.Namespace, v.name}]
		if !ok || a.shown[it.id] {
			continue
		}
		for _, part := range []string{"data/", "binaryData/", "stringData/"} {
			if v.item != "" {
				part += v.item
			}
			a.open.settle(it.id, part)
		}
	}
}

// optional notes a workload that goes on, and that can do without an object which comes or goes. Its Pods of now keep the
// variables that they have, and each next one starts with others.
func (a *Affects) optional(object told, body map[string]any, now int64) {
	if len(a.ends) == 0 || now == 0 {
		return
	}
	t := templateIn(Key{object.Namespace, object.Name}, body, podIn(object.Kind, body))
	for _, use := range t.items {
		id, ok := a.ends[usedKey{use.Kind, use.Namespace, use.Name}]
		if !ok || !use.Optional {
			continue
		}
		a.open.settle(id, partGone) // Who names it is found.
		e := effect{kind: Renews, object: object, by: []string{id}, count: 1, field: use.Field}
		if slices.ContainsFunc(t.variables, func(v variable) bool { return v.kind == use.Kind && v.name == use.Name }) {
			e.kind = KeepsOld
		}
		if !slices.ContainsFunc(a.effects, func(o effect) bool { return o.kind == e.kind && o.object == e.object && slices.Equal(o.by, e.by) }) {
			a.effects = append(a.effects, e)
		}
	}
}

// placed is what a template says about the nodes that its Pods can be on.
func placed(pod map[string]any) []any {
	spec := fieldsAt(pod, "spec")
	return []any{spec["nodeSelector"], spec["affinity"], spec["tolerations"], spec["nodeName"]}
}

// ---- Who can be reached from outside ----

// way is one way in: a host, a path and the Service that it leads to.
type way struct {
	host, match string
	service     Key
	// class is who answers there, and port the number that it leads to, or a name that no Service of the change has.
	class, port string
	// as is what an HTTPRoute says about its share and its own filters.
	as string
	// deep says that `*.` in the host stands for any number of labels, as in an HTTPRoute, and not for one alone.
	deep bool
}

// covers says that a way takes the requests for a host.
func (w way) covers(host string) bool {
	if w.host == "" || w.host == host {
		return true
	}
	end, wild := strings.CutPrefix(w.host, "*")
	label, ok := strings.CutSuffix(host, end)
	return wild && ok && label != "" && (w.deep || !strings.Contains(label, "."))
}

// How a way that is gone goes on for its Service, the worst last.
type goesOn int

const (
	asBefore  goesOn = iota // by the same path, port and class or Gateway
	notKnown                // that is up to the program that answers there
	otherwise               // by another way that comes, or by another port
	lessPaths               // the Service has the host by other paths, and it had them before
	endsHere                // it has the host no more
)

// elsewhere says that a wider host leads to another Service.
func (c closing) elsewhere(others map[way]bool) bool {
	for o := range others {
		if o.service != c.service && o.class == c.class && o.match != "" && o.host != c.host && o.covers(c.host) {
			return true
		}
	}
	return false
}

// still says how a host leads to its Service after the change. opened are the ways that come with it.
func (c closing) still(others, opened map[way]bool) goesOn {
	out := endsHere
	for w := range others {
		if w.service != c.service || !w.covers(c.host) {
			continue
		}
		next := lessPaths
		switch {
		case w.class != c.class:
			next = notKnown // Nobody here knows who serves that class.
		case w.match == "" && !w.deep && c.elsewhere(others):
			next = notKnown // A wider host of another Service stands before the default backend.
		case w.match == c.match || w.under(c.way, others):
			switch next = asBefore; {
			case w.port != c.port:
				next = otherwise
			case w.as != c.as:
				next = notKnown // Another share of the requests, or another filter.
			}
		case opened[w]:
			next = otherwise
		}
		if w.host != c.host { // A rule for the host itself goes before a wider one.
			for o := range others {
				if o.host != c.host || o.class != w.class || o.service == c.service {
					continue
				}
				if o.match == w.match {
					next = endsHere
					break
				}
				next = notKnown // Whether what it does not have goes to the wider one differs.
			}
		}
		out = min(out, next)
	}
	return out
}

// under says that the requests of a path which is gone go to this way now, as its path is a prefix of it, and nobody else
// has a longer one.
func (w way) under(gone way, others map[way]bool) bool {
	if gone.deep || !w.leadsFor(gone) {
		return false
	}
	for o := range others {
		if o.service != w.service && o.host == w.host && o.class == w.class && o.leadsFor(gone) && len(o.match) >= len(w.match) {
			return false
		}
	}
	return true
}

func (w way) leadsFor(gone way) bool {
	if w.match == "" && !w.deep {
		return true // The default backend of an Ingress takes what no path takes.
	}
	kind, path, _ := strings.Cut(w.match, " ")
	_, at, _ := strings.Cut(gone.match, " ")
	path = strings.TrimSuffix(path, "/")
	return kind == "Prefix" && !w.deep && (at == path || strings.HasPrefix(at, path+"/")) || w.match == gone.match
}

// waysOf reads the ways of an Ingress or an HTTPRoute. numbers are the ports of the Services of the change by their name.
func waysOf(o Object, body map[string]any, numbers map[Key]map[string]int64) map[way]string {
	out := make(map[way]string)
	if body == nil {
		return out
	}
	class := cmp.Or(textAt(body, "spec", "ingressClassName"), textAt(body, "metadata", "annotations", "kubernetes.io/ingress.class"))
	if o.isRoute() {
		said, _ := json.Marshal(listAt(body, "spec", "parentRefs"))
		class = string(said)
	}
	portOf := func(service Key, number int64, name string) string {
		if n, ok := numbers[service][name]; ok {
			number, name = n, ""
		}
		return cmp.Or(name, strconv.FormatInt(number, 10))
	}
	if to := fieldsAt(body, "spec", "defaultBackend", "service"); textAt(to, "name") != "" && !o.isRoute() {
		service := Key{o.Namespace, textAt(to, "name")}
		n, _ := numberIn(to, "port", "number")
		out[way{service: service, class: class, port: portOf(service, n, textAt(to, "port", "name"))}] = "spec.defaultBackend"
	}
	hosts := []string{""}
	if o.isRoute() {
		if named := listAt(body, "spec", "hostnames"); len(named) != 0 {
			hosts = nil
			for _, host := range named {
				hosts = append(hosts, textOf(host))
			}
		}
	}
	for i, value := range listAt(body, "spec", "rules") {
		rule, _ := value.(map[string]any)
		if !o.isRoute() {
			hosts = []string{textAt(rule, "host")}
		}
		// Each path is a way of its own, and each backend of a rule of an HTTPRoute, whose match is all that the rule says beside.
		add := func(match, as string, of map[string]any) {
			eachBackend(o, map[string]any{"spec": map[string]any{"rules": []any{of}}}, func(service Key, number int64, name, _ string) {
				for _, host := range hosts {
					out[way{host: host, match: match, service: service, class: class, port: portOf(service, number, name), as: as, deep: o.isRoute()}] = "spec.rules[" + strconv.Itoa(i) + "]"
				}
			})
		}
		if !o.isRoute() {
			each(rule, func(path map[string]any) {
				add(textAt(path, "pathType")+" "+textAt(path, "path"), "", map[string]any{"http": map[string]any{"paths": []any{path}}})
			}, "http", "paths")
			continue
		}
		rest := maps.Clone(rule)
		delete(rest, "backendRefs")
		match, _ := json.Marshal(rest)
		each(rule, func(to map[string]any) {
			own := maps.Clone(to)
			for _, name := range []string{"group", "kind", "name", "namespace", "port"} {
				delete(own, name)
			}
			as, _ := json.Marshal(own)
			add(string(match), string(as), map[string]any{"backendRefs": []any{to}})
		}, "backendRefs")
	}
	return out
}

// clashes answers the paths that a route leads to more than one Service, with these in their order: the first one can win.
func (a *Affects) clashes(o Object, body map[string]any) map[string][]string {
	led := make(map[string][]string)
	visit := func(rule map[string]any) {
		services := make(map[string][]string)
		for w := range waysOf(o, map[string]any{"metadata": body["metadata"], "spec": map[string]any{"hostnames": fieldsAt(body, "spec")["hostnames"], "rules": []any{rule}}}, a.numbers) {
			at := w.host + " " + w.match
			services[at] = append(services[at], w.service.Namespace+"/"+w.service.Name)
		}
		for at, names := range services {
			slices.Sort(names) // The backends of one rule share its requests, in any order.
			led[at] = append(led[at], strings.Join(names, "+"))
		}
	}
	each(body, func(rule map[string]any) {
		if o.isRoute() {
			visit(rule)
			return
		}
		each(rule, func(path map[string]any) {
			visit(map[string]any{"host": rule["host"], "http": map[string]any{"paths": []any{path}}})
		}, "http", "paths")
	}, "spec", "rules")
	maps.DeleteFunc(led, func(_ string, names []string) bool {
		return len(slices.Compact(slices.Sorted(slices.Values(names)))) < 2
	})
	return led
}

// closing is a way that an Ingress or an HTTPRoute of the change has no more.
type closing struct {
	way
	by, field string
}

// routes looks at the ways in of an Ingress or an HTTPRoute that goes or changes. What it does is known only where each
// rule leads to Services: a rule that is gone ends at them, and one that stays differs in nothing but a port that is the
// same one under another name. Anything else stays as it is, as no rule knows it.
func (a *Affects) routes(t *Touched) {
	before, after := waysOf(t.Object, t.Before, a.numbers), waysOf(t.Object, t.After, a.numbers)
	for w, field := range before {
		if _, ok := after[w]; ok {
			continue
		}
		if c := (closing{w, t.ID, field}); !slices.ContainsFunc(a.closings, func(o closing) bool { return o.by == c.by && o.way == c.way }) {
			a.closings = append(a.closings, c)
		}
	}
	slices.SortStableFunc(a.closings, func(a, b closing) int {
		return cmp.Or(cmp.Compare(a.by, b.by), cmp.Compare(a.field, b.field), cmp.Compare(a.host, b.host))
	})
	followed := true
	left := a.rulesOf(t.Object, t.After)
	for _, rule := range a.rulesOf(t.Object, t.Before) {
		if i := slices.IndexFunc(left, func(o routeRule) bool { return reflect.DeepEqual(o.body, rule.body) }); i >= 0 {
			left = slices.Delete(left, i, i+1)
		} else {
			followed = followed && rule.clear
		}
	}
	for w := range after {
		if _, old := before[w]; !old {
			_, has := a.numbers[w.service][w.port]
			followed = followed && has
			a.opened[t.ID] = append(a.opened[t.ID], w)
		}
	}
	followed = followed && !slices.ContainsFunc(left, func(rule routeRule) bool { return !rule.clear })
	followed = followed && (t.After == nil || reflect.DeepEqual(a.clashes(t.Object, t.Before), a.clashes(t.Object, t.After)))
	if names := listAt(t.After, "spec", "hostnames"); t.isRoute() && t.After != nil && !reflect.DeepEqual(names, listAt(t.Before, "spec", "hostnames")) {
		// A host less is a way less. A new one, or none at all, opens a way.
		followed = followed && len(names) != 0 && !slices.ContainsFunc(names, func(name any) bool { return !slices.Contains(listAt(t.Before, "spec", "hostnames"), name) })
	}
	for part := range a.open[t.ID] {
		if part == partGone || part == "spec/rules" || part == "spec/hostnames" || strings.HasPrefix(part, "spec/defaultBackend") {
			a.depends[t.ID] = append(a.depends[t.ID], part)
		}
	}
	if followed {
		a.parts[t.ID] = a.depends[t.ID]
	}
}

// routeRule is one rule, with the port of each Service as its number. clear says that it leads to Services only.
type routeRule struct {
	body  any
	clear bool
}

func (a *Affects) rulesOf(o Object, body map[string]any) (out []routeRule) {
	port := func(service Key, port map[string]any) any {
		if name := textAt(port, "name"); name != "" {
			if n, ok := a.numbers[service][name]; ok {
				return n
			}
			return name
		}
		n, _ := numberIn(port, "number")
		return n
	}
	add := func(rule map[string]any) {
		next := routeRule{clear: true}
		rule, _ = plainCopy(rule).(map[string]any)
		lead := func(backend map[string]any) {
			service := fieldsAt(backend, "service")
			if name := textAt(service, "name"); name != "" {
				service["port"] = port(Key{o.Namespace, name}, fieldsAt(service, "port"))
			} else {
				next.clear = false
			}
		}
		if backend := fieldsAt(rule, "backend"); backend != nil {
			lead(backend)
		}
		each(rule, func(path map[string]any) { lead(fieldsAt(path, "backend")) }, "http", "paths")
		if o.isRoute() {
			refs := listAt(rule, "backendRefs")
			next.clear = len(refs) != 0 && !slices.ContainsFunc(refs, func(ref any) bool {
				to, _ := ref.(map[string]any)
				return textAt(to, "group") != "" || cmp.Or(textAt(to, "kind"), "Service") != "Service"
			})
		}
		next.body = rule
		out = append(out, next)
	}
	if backend := fieldsAt(body, "spec", "defaultBackend"); backend != nil && !o.isRoute() {
		add(map[string]any{"backend": backend})
	}
	each(body, add, "spec", "rules")
	return out
}

// plainCopy copies maps and lists, whatever the numbers in them are.
func plainCopy(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, item := range v {
			out[name] = plainCopy(item)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = plainCopy(item)
		}
		return out
	}
	return value
}

// reach follows each way that is gone to its end: the Service that nobody reaches any more by that host, somebody else
// who still leads to it, or a Service that goes too. others are the ways of everybody after the change.
func (a *Affects) reach(others map[way]bool, blind map[string]bool) {
	opened := make(map[way]bool)
	for _, ways := range a.opened {
		for _, w := range ways {
			opened[w] = true
		}
	}
	told := make(map[Key]int)
	loose := make(map[string]bool)
	for _, c := range a.closings {
		if _, goes := a.gone[usedKey{"Service", c.service.Namespace, c.service.Name}]; goes {
			continue
		}
		object, stays := a.stay[c.service]
		if !stays || blind[c.service.Namespace] {
			loose[c.by] = true // Nobody looked at the Service, or at who else leads to it.
			continue
		}
		on := c.still(others, opened)
		if on == notKnown {
			loose[c.by] = true
		}
		if on == asBefore || on == notKnown {
			continue
		}
		if i, ok := told[c.service]; ok {
			e := &a.effects[i]
			if !slices.Contains(e.by, c.by) {
				e.by = append(slices.Clip(e.by), c.by)
			}
			if rank := map[EffectKind]goesOn{OtherEntry: otherwise, LosesPath: lessPaths, LosesHost: endsHere, Unreached: endsHere}; on > rank[e.kind] {
				e.kind, e.field = LosesPath, c.field
				if on == endsHere {
					e.kind = LosesHost
				}
			}
			continue
		}
		told[c.service] = len(a.effects)
		kind := Unreached
		if on == otherwise {
			kind = OtherEntry
		} else if on == lessPaths {
			kind = LosesPath
		} else if slices.ContainsFunc(slices.Collect(maps.Keys(others)), func(w way) bool { return w.service == c.service }) || a.outside[c.service] {
			kind = LosesHost
		}
		a.effects = append(a.effects, effect{kind: kind, object: object, by: []string{c.by}, count: 1, field: c.field})
	}
	for id, parts := range a.parts {
		// A way that is new is followed where the Service that had it is told, or where it is told as the other entry of its
		// own Service. Any other one takes requests from whoever had them, and nobody looked who that is.
		news := slices.ContainsFunc(a.opened[id], func(w way) bool {
			named := func(c closing) bool {
				at, ok := told[c.service]
				return ok && c.by == id && slices.Contains(a.effects[at].by, id) && c.host == w.host
			}
			if slices.ContainsFunc(a.closings, func(c closing) bool { return named(c) && c.match == w.match && c.class == w.class }) {
				return false
			}
			for o := range others { // It takes requests from a wider path of another Service, that nothing is said about.
				if o.service != w.service && o.host == w.host && o.class == w.class && o.leadsFor(w) {
					return true
				}
			}
			return !slices.ContainsFunc(a.closings, func(c closing) bool { return named(c) && c.service == w.service })
		})
		if !loose[id] && !news {
			a.open.settle(id, parts...)
		}
	}
}

// clockwork looks at a CronJob and an autoscaler that work no more.
func (a *Affects) clockwork(t *Touched) {
	object := told{Object: t.Object, id: t.ID}
	if t.After != nil && t.is("autoscaling", "HorizontalPodAutoscaler") {
		a.scalers[targetOf(t.Namespace, t.After)] = true
	}
	switch {
	case t.Before == nil:
	case t.is("batch", "CronJob"):
		stops := t.After != nil && fieldsAt(t.After, "spec")["suspend"] == true && fieldsAt(t.Before, "spec")["suspend"] != true
		if stops {
			a.open.settle(t.ID, "spec/suspend")
			a.effects = append(a.effects, effect{kind: Idle, object: object, by: []string{t.ID}, count: 1, field: "spec.suspend"})
		}
		if t.After == nil {
			a.open.settle(t.ID, partGone)
			if fieldsAt(t.Before, "spec")["suspend"] != true {
				a.effects = append(a.effects, effect{kind: Idle, object: object, by: []string{t.ID}, count: 1, field: "metadata.ownerReferences"})
			}
		}
	case t.After == nil && t.is("autoscaling", "HorizontalPodAutoscaler"):
		a.open.settle(t.ID, partGone)
		target, k := fieldsAt(t.Before, "spec", "scaleTargetRef"), targetOf(t.Namespace, t.Before)
		if _, goes := a.gone[k]; !goes && k.name != "" {
			of, own := a.workloads[k]
			if !own {
				of = told{Object: Object{APIVersion: textAt(target, "apiVersion"), Kind: k.kind, Namespace: k.namespace, Name: k.name}}
			}
			a.unscaled = append(a.unscaled, effect{kind: Unscaled, object: of, by: []string{t.ID}, count: 1, field: "spec.scaleTargetRef"})
			a.depends[t.ID] = append(a.depends[t.ID], partGone)
		}
	}
}

func targetOf(namespace string, body map[string]any) usedKey {
	target := fieldsAt(body, "spec", "scaleTargetRef")
	return usedKey{textAt(target, "kind"), namespace, textAt(target, "name")}
}

// rescales tells the workloads that no other autoscaler sets. blind are the namespaces whose autoscalers nobody listed.
func (a *Affects) rescales(scalers map[usedKey]bool, blind map[string]bool) {
	for _, e := range a.unscaled {
		if !scalers[keyOf(e.object.Object)] && !blind[e.object.Namespace] {
			a.effects = append(a.effects, e)
		}
	}
}

// ---- A workload that comes ----

// joins looks whether a Service that is there already chooses the Pods of a new workload: they get a part of its
// requests, and nobody knows whether that is meant.
func (a *Affects) joins(s *fronting) {
	for i := range a.backings {
		// One that is there already is meant to be behind the Services of its own release.
		if b := &a.backings[i]; b.comes && (b.new || s.object.id == "") && b.namespace == s.object.Namespace && b.after.meets(s.before) {
			a.open.leave(b.id, b.part(), byRule)
		}
	}
}

// ---- Labels that a selector names ----

// selectsBy says that some selector of an object names a label, however the kind calls it.
func selectsBy(value any, label string) bool {
	switch v := value.(type) {
	case []any:
		return slices.ContainsFunc(v, func(item any) bool { return selectsBy(item, label) })
	case map[string]any:
		for name, item := range v {
			fields, _ := item.(map[string]any)
			if _, ok := fields[label]; ok && (name == "matchLabels" || strings.HasSuffix(strings.ToLower(name), "selector")) || name == "key" && item == any(label) {
				return true
			}
			if selectsBy(item, label) {
				return true
			}
		}
	}
	return false
}

// relabels looks at the selectors that name a label which changes. Whose labels a Service follows is looked at with the
// Services. What another selector does with it no rule knows, also where the label only names the chart.
func (a *Affects) relabels(change []Touched) {
	for i := range a.backings {
		b := &a.backings[i]
		if b.before == nil || b.after == nil {
			continue
		}
		for _, labels := range []map[string]string{b.before.labels, b.after.labels} {
			for name := range labels {
				if b.before.labels[name] == b.after.labels[name] || slices.Contains(b.renamed, name) {
					continue
				}
				b.renamed = append(b.renamed, name)
				// Whoever chose the Pods by it, as a monitor of another release, loses them. Marks of the chart change each time.
				if _, had := b.before.labels[name]; had && !slices.Contains(ownMarks, "labels/"+name) {
					a.open.leave(b.id, "spec/template/labels/"+name, byRule)
				}
			}
		}
	}
	for i := range change {
		body := change[i].After
		if body == nil || change[i].is("", "Service") || change[i].runsPods() {
			continue
		}
		a.selected(change[i].Namespace, body["spec"])
		// A custom object can choose other objects by their labels, as a ServiceMonitor chooses Services.
		if change[i].is("policy", "PodDisruptionBudget") || change[i].is("networking.k8s.io", "NetworkPolicy") {
			continue
		}
		for j := range change {
			t := &change[j]
			if !t.Changes || t.Unread || t.Before == nil || t.After == nil {
				continue
			}
			for name := range differs(fieldsAt(t.Before, "metadata", "labels"), fieldsAt(t.After, "metadata", "labels")) {
				if selectsBy(body["spec"], name) {
					a.open.leave(t.ID, "labels/"+name, byRule)
				}
			}
		}
	}
}

// selected leaves the workloads open whose Pods get another value of a label that these selectors name.
func (a *Affects) selected(namespace string, selectors any) {
	for i := range a.backings {
		b := &a.backings[i]
		if b.namespace != namespace {
			continue
		}
		for _, name := range b.renamed {
			if selectsBy(selectors, name) {
				a.open.leave(b.id, "spec/template/labels/"+name, byRule)
			}
		}
	}
}
