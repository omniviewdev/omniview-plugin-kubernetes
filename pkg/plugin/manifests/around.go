package manifests

import (
	"cmp"
	"maps"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Objects of each kind that the answer lists, and names that one of them lists.
const (
	maxAround = 50
	// A set has more Services than anything else here, and each is a part of a path.
	maxServices = 250
	maxHosts    = 10
	maxRules    = 50
)

var (
	serviceKind    = cluster.Kind{Resource: "services"}
	sliceKind      = cluster.Kind{Group: "discovery.k8s.io", Resource: "endpointslices"}
	ingressKind    = cluster.Kind{Group: "networking.k8s.io", Resource: "ingresses"}
	budgetKind     = cluster.Kind{Group: "policy", Resource: "poddisruptionbudgets"}
	autoscalerKind = cluster.Kind{Group: "autoscaling", Resource: "horizontalpodautoscalers"}

	// What can be scaled or disturbed. A budget and an autoscaler have to do with nothing else.
	scaledKinds = map[string]string{"Deployment": "apps", "StatefulSet": "apps", "ReplicaSet": "apps", "ReplicationController": ""}
)

// Around is what else serves the objects: what leads to their Pods, what may disturb them, and what scales them.
type Around struct{ Services, Ingresses, Budgets, Autoscalers aspect }

// aspect is one kind of them: the items, or why nobody knows.
type aspect struct {
	gap   gap
	items []any
	more  int
	limit int
}

func (p *aspect) add(item map[string]any) {
	if len(p.items) == max(p.limit, maxAround) {
		p.more++
		return
	}
	p.items = append(p.items, item)
}

func (p aspect) object() map[string]any {
	if !p.gap.none() {
		return p.gap.object()
	}
	if p.items == nil {
		p.items = []any{}
	}
	return map[string]any{"state": "known", "value": map[string]any{"items": p.items, "more": p.more}}
}

func (a *Around) write(out map[string]any) {
	if a == nil {
		unread := gap{reason: "This read does not follow the cluster."}
		a = &Around{aspect{gap: unread}, aspect{gap: unread}, aspect{gap: unread}, aspect{gap: unread}}
	}
	out["services"], out["ingresses"] = a.Services.object(), a.Ingresses.object()
	out["budgets"], out["autoscalers"] = a.Budgets.object(), a.Autoscalers.object()
}

// aroundQueries answers what has to be followed around these objects, and nothing for what cannot be there.
func aroundQueries(objects []LiveObject) (queries []cluster.Query) {
	for i := range objects {
		o := &objects[i]
		var kinds []cluster.Kind
		switch {
		case o.served == cluster.Served{}: // Nobody knows where it is, and no namespace would mean every one.
		case o.served.Kind == serviceKind:
			kinds = []cluster.Kind{serviceKind, sliceKind, ingressKind}
		case o.scaled():
			kinds = []cluster.Kind{budgetKind, autoscalerKind}
		case slices.Contains([]cluster.Kind{ingressKind, budgetKind, autoscalerKind}, o.served.Kind):
			kinds = []cluster.Kind{o.served.Kind}
		}
		for _, kind := range kinds {
			if q := (cluster.Query{Kind: kind, Namespace: o.Namespace}); !slices.Contains(queries, q) {
				queries = append(queries, q)
			}
		}
	}
	return queries
}

func (o *LiveObject) scaled() bool {
	group, ok := scaledKinds[o.Kind]
	return ok && group == o.group()
}

func (o *LiveObject) ours(kind cluster.Kind) bool {
	return o.served.Kind == kind && o.State == Observed && o.Owner != Other
}

// around reads the tables. Every kind is looked for in the namespaces where one of the objects is something that it can be about.
func (b *board) around(objects []LiveObject, owner Ownership) *Around {
	out := &Around{Services: aspect{limit: maxServices}}
	services := make(map[Key]bool)
	named := make(map[cluster.Ref]bool)
	marks := make([]labels.Set, len(objects)) // of the Pods of each workload
	for i := range objects {
		switch o := &objects[i]; {
		case o.State != Observed || o.body == nil:
		case o.served.Kind == podKind:
			marks[i] = textSet(fieldsAt(o.body, "metadata", "labels"))
		default:
			marks[i] = textSet(o.labels)
		}
	}
	for i := range objects {
		o := &objects[i]
		named[o.ref()] = true
		if o.ours(serviceKind) {
			services[Key{o.Namespace, o.Name}] = true
			if item := out.service(b, Key{o.Namespace, o.Name}); item != nil {
				item["manifest"], item["workloads"] = true, b.selected(o, objects, marks)
				out.Services.add(item)
			}
		} else if o.served.Kind == serviceKind && (o.State == Unknown || o.State == Denied) {
			out.Services.gap = gap{needs: o.Needs, reason: o.Reason}
		}
	}
	for _, k := range b.needs(objects, named) {
		found, there, _ := b.find(serviceKind, k)
		if !there {
			continue
		}
		if item := out.service(b, k); item != nil {
			item["manifest"] = false
			claim(item, found, owner)
			out.Services.add(item)
		}
	}
	for _, q := range aroundQueries(objects) {
		var into *aspect
		var write func(seen) (map[string]any, bool)
		switch q.Kind {
		case ingressKind:
			into, write = &out.Ingresses, func(s seen) (map[string]any, bool) { return b.ingress(s, services) }
		case budgetKind:
			into, write = &out.Budgets, func(s seen) (map[string]any, bool) { return budget(s, objects) }
		case autoscalerKind:
			into, write = &out.Autoscalers, func(s seen) (map[string]any, bool) { return autoscaler(s, objects) }
		default:
			continue
		}
		found, g := b.within(q.Kind, q.Namespace)
		if !g.none() {
			into.gap = g
			continue
		}
		for _, s := range found {
			manifest := named[cluster.Ref{Kind: q.Kind, Namespace: q.Namespace, Name: s.object.GetName()}]
			if item, about := write(s); about || manifest {
				item["name"], item["namespace"], item["manifest"] = s.object.GetName(), q.Namespace, manifest
				if !manifest {
					claim(item, s, owner)
				}
				into.add(item)
			}
		}
	}
	return out
}

// claim says whose an object is that the set did not bring.
func claim(item map[string]any, s seen, owner Ownership) {
	whose, claimedBy := owner(s.object)
	item["owner"] = whose
	if claimedBy != "" {
		item["claimedBy"] = claimedBy
	}
}

// selected answers the workloads whose Pods a Service selects, also while they have none.
func (b *board) selected(o *LiveObject, objects []LiveObject, marks []labels.Set) []any {
	out := []any{}
	found, _, _ := b.find(serviceKind, Key{o.Namespace, o.Name})
	if found.object == nil {
		return out
	}
	stated := textSet(fieldsAt(found.object.Object, "spec", "selector"))
	if len(stated) == 0 {
		return out
	}
	selector := labels.SelectorFromSet(stated)
	for i := range objects {
		w := &objects[i]
		if marks[i] == nil || w.Owner == Other || w.Namespace != o.Namespace {
			continue
		}
		if selector.Matches(marks[i]) {
			out = append(out, w.ID)
		}
	}
	return out
}

// service counts what stands behind a Service, each Pod once however many addresses it has.
func (a *Around) service(b *board, k Key) map[string]any {
	found, there, unread := b.find(serviceKind, k)
	if !unread.none() {
		a.Services.gap = unread
	}
	if !there {
		return nil
	}
	item := map[string]any{
		"name": k.Name, "namespace": k.Namespace, "type": textAt(found.object.Object, "spec", "type"), "ports": servicePorts(found.object.Object),
		"selects": len(fieldsAt(found.object.Object, "spec", "selector")) != 0, "points": points(found),
	}
	slicesOf, g := b.ownedBy(sliceKind, k.Namespace, k.Namespace+"/"+k.Name)
	if g.none() {
		ready := make(map[string]bool)
		pods := make(map[string]string) // the names of those that are Pods
		for _, s := range slicesOf {
			for i, value := range listAt(s.object.Object, "endpoints") {
				endpoint, _ := value.(map[string]any)
				id := textAt(endpoint, "targetRef", "uid")
				if id == "" {
					id = s.object.GetName() + "/" + strconv.Itoa(i)
				}
				// Kubernetes reads an endpoint that does not say it as ready.
				serves := fieldsAt(endpoint, "conditions")["ready"] != false
				ready[id] = ready[id] || serves
				if name := textAt(endpoint, "targetRef", "name"); name != "" && textAt(endpoint, "targetRef", "kind") == "Pod" {
					pods[id] = name
				}
			}
		}
		serving := 0
		for _, serves := range ready {
			if serves {
				serving++
			}
		}
		ids := slices.SortedFunc(maps.Keys(pods), func(a, b string) int { return cmp.Or(cmp.Compare(pods[a], pods[b]), cmp.Compare(a, b)) })
		listed := make([]any, min(len(ids), maxPods))
		for i := range listed {
			listed[i] = map[string]any{"name": pods[ids[i]], "ready": ready[ids[i]]}
		}
		item["endpoints"] = map[string]any{"state": "known", "value": map[string]any{"ready": serving, "notReady": len(ready) - serving, "pods": listed}}
	} else {
		item["endpoints"] = g.object()
	}
	return item
}

// points are the addresses that a load balancer gave to a Service or an Ingress.
func points(s seen) []any {
	given := listAt(s.object.Object, "status", "loadBalancer", "ingress")
	out := make([]any, 0, min(len(given), maxHosts))
	for _, value := range given {
		point, _ := value.(map[string]any)
		if len(out) == maxHosts {
			break
		}
		if ip := textAt(point, "ip"); ip != "" {
			out = append(out, map[string]any{"ip": Clip(ip, maxName)})
		} else if name := textAt(point, "hostname"); name != "" {
			out = append(out, map[string]any{"hostname": Clip(name, maxName)})
		}
	}
	return out
}

func servicePorts(service map[string]any) []any {
	stated := listAt(service, "spec", "ports")
	out := make([]any, min(len(stated), maxHosts))
	for i := range out {
		port, _ := stated[i].(map[string]any)
		item := map[string]any{"port": numberAt(port, "port"), "protocol": cmp.Or(textAt(port, "protocol"), "TCP")}
		for _, field := range []string{"name", "appProtocol"} {
			if text := textAt(port, field); text != "" {
				item[field] = Clip(text, maxName)
			}
		}
		if node := numberAt(port, "nodePort"); node != 0 {
			item["nodePort"] = node
		}
		out[i] = item
	}
	return out
}

// ingress reads where an Ingress leads, and whether that is one of our Services.
func (b *board) ingress(s seen, services map[Key]bool) (map[string]any, bool) {
	about, more := false, 0
	hosts, backends, rules := []any{}, []any{}, []any{}
	var secured []string
	for _, value := range listAt(s.object.Object, "spec", "tls") {
		entry, _ := value.(map[string]any)
		for _, host := range listAt(entry, "hosts") {
			name, _ := host.(string)
			secured = append(secured, name)
		}
	}
	keep := func(list []any, name string) []any {
		if name == "" || len(list) == maxHosts || slices.Contains(list, any(name)) {
			return list
		}
		return append(list, name)
	}
	lead := func(host string, path, backend map[string]any) {
		service := fieldsAt(backend, "service")
		name := textAt(service, "name")
		k := Key{s.object.GetNamespace(), name}
		if services[k] {
			about = true
			backends = keep(backends, name)
		}
		if len(rules) == maxRules {
			more++
			return
		}
		rule := map[string]any{"secure": covers(secured, host)}
		for field, text := range map[string]string{"host": host, "path": textAt(path, "path"), "pathType": textAt(path, "pathType"), "service": name, "port": textAt(service, "port", "name")} {
			if text != "" {
				rule[field] = Clip(text, MaxText)
			}
		}
		if port := numberAt(service, "port", "number"); port != 0 {
			rule["port"] = port
		}
		if name != "" {
			if _, there, unread := b.find(serviceKind, k); unread.none() {
				rule["there"] = there
			}
		}
		rules = append(rules, rule)
	}
	if backend := fieldsAt(s.object.Object, "spec", "defaultBackend"); backend != nil {
		lead("", nil, backend)
	}
	for _, value := range listAt(s.object.Object, "spec", "rules") {
		rule, _ := value.(map[string]any)
		host := textAt(rule, "host")
		hosts = keep(hosts, host)
		for _, value := range listAt(rule, "http", "paths") {
			path, _ := value.(map[string]any)
			lead(host, path, fieldsAt(path, "backend"))
		}
	}
	return map[string]any{
		"hosts": hosts, "services": backends, "rules": rules, "moreRules": more, "points": points(s),
		"addresses": len(listAt(s.object.Object, "status", "loadBalancer", "ingress")),
	}, about
}

// covers says that one of the names of a certificate is the one of a host. A star stands for one label.
func covers(names []string, host string) bool {
	_, parent, _ := strings.Cut(host, ".")
	return host != "" && slices.ContainsFunc(names, func(name string) bool {
		return strings.EqualFold(name, host) || parent != "" && strings.EqualFold(name, "*."+parent)
	})
}

func budget(s seen, objects []LiveObject) (map[string]any, bool) {
	var stated metav1.LabelSelector
	about := false
	if fields := fieldsAt(s.object.Object, "spec", "selector"); fields != nil && runtime.DefaultUnstructuredConverter.FromUnstructured(fields, &stated) == nil {
		if selector, err := metav1.LabelSelectorAsSelector(&stated); err == nil {
			about = slices.ContainsFunc(objects, func(o LiveObject) bool {
				return o.scaled() && o.State == Observed && o.Namespace == s.object.GetNamespace() && selector.Matches(textSet(o.labels))
			})
		}
	}
	status := fieldsAt(s.object.Object, "status")
	return map[string]any{
		"allowed": numberAt(status, "disruptionsAllowed"), "healthy": numberAt(status, "currentHealthy"),
		"desired": numberAt(status, "desiredHealthy"), "expected": numberAt(status, "expectedPods"),
	}, about
}

func textSet(fields map[string]any) labels.Set {
	out := make(labels.Set, len(fields))
	for name, value := range fields {
		out[name], _ = value.(string)
	}
	return out
}

func autoscaler(s seen, objects []LiveObject) (map[string]any, bool) {
	target := fieldsAt(s.object.Object, "spec", "scaleTargetRef")
	kind, name := textAt(target, "kind"), textAt(target, "name")
	about := slices.ContainsFunc(objects, func(o LiveObject) bool {
		return o.scaled() && o.Namespace == s.object.GetNamespace() && o.Kind == kind && o.Name == name
	})
	out := map[string]any{
		"target": kind + "/" + name, "current": numberAt(s.object.Object, "status", "currentReplicas"), "desired": numberAt(s.object.Object, "status", "desiredReplicas"),
		"min": int64(1), "max": numberAt(s.object.Object, "spec", "maxReplicas"), "active": true, "limited": false,
	}
	if least, ok, err := unstructured.NestedInt64(s.object.Object, "spec", "minReplicas"); ok && err == nil {
		out["min"] = least
	}
	for _, value := range listAt(s.object.Object, "status", "conditions") {
		condition, _ := value.(map[string]any)
		switch textAt(condition, "type") {
		case "ScalingActive":
			out["active"] = textAt(condition, "status") != "False"
			if out["active"] == false {
				out["reason"] = Clip(textAt(condition, "reason"), MaxText)
			}
		case "ScalingLimited":
			out["limited"] = textAt(condition, "status") == "True"
		}
	}
	return out, about
}
