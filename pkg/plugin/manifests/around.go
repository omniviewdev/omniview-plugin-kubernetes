package manifests

import (
	"cmp"
	"maps"
	"slices"
	"strconv"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Objects of each kind that the answer lists, and names that one of them lists.
const (
	maxAround = 50
	maxHosts  = 10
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
}

func (p *aspect) add(item map[string]any) {
	if len(p.items) == maxAround {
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
func (b *board) around(objects []LiveObject) *Around {
	out := &Around{}
	services := make(map[Key]bool)
	named := make(map[cluster.Ref]bool)
	for i := range objects {
		o := &objects[i]
		named[o.ref()] = true
		if o.ours(serviceKind) {
			services[Key{o.Namespace, o.Name}] = true
			out.service(b, o)
		} else if o.served.Kind == serviceKind && (o.State == Unknown || o.State == Denied) {
			out.Services.gap = gap{needs: o.Needs, reason: o.Reason}
		}
	}
	for _, q := range aroundQueries(objects) {
		var into *aspect
		var write func(seen) (map[string]any, bool)
		switch q.Kind {
		case ingressKind:
			into, write = &out.Ingresses, func(s seen) (map[string]any, bool) { return ingress(s, services) }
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
				into.add(item)
			}
		}
	}
	return out
}

// service counts what stands behind a Service, each Pod once however many addresses it has.
func (a *Around) service(b *board, o *LiveObject) {
	found, there, unread := b.find(serviceKind, Key{o.Namespace, o.Name})
	if !unread.none() {
		a.Services.gap = unread
	}
	if !there {
		return
	}
	item := map[string]any{"name": o.Name, "namespace": o.Namespace, "manifest": true, "type": textAt(found.object.Object, "spec", "type"), "ports": servicePorts(found.object.Object)}
	slicesOf, g := b.ownedBy(sliceKind, o.Namespace, o.Namespace+"/"+o.Name)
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
	a.Services.add(item)
}

func servicePorts(service map[string]any) []any {
	stated := listAt(service, "spec", "ports")
	out := make([]any, min(len(stated), maxHosts))
	for i := range out {
		port, _ := stated[i].(map[string]any)
		item := map[string]any{"port": numberAt(port, "port"), "protocol": cmp.Or(textAt(port, "protocol"), "TCP")}
		if name := textAt(port, "name"); name != "" {
			item["name"] = name
		}
		out[i] = item
	}
	return out
}

func ingress(s seen, services map[Key]bool) (map[string]any, bool) {
	about := false
	hosts, backends := []any{}, []any{}
	keep := func(list []any, name string) []any {
		if name == "" || len(list) == maxHosts || slices.Contains(list, any(name)) {
			return list
		}
		return append(list, name)
	}
	backend := func(value map[string]any) {
		if name := textAt(value, "service", "name"); services[Key{s.object.GetNamespace(), name}] {
			about = true
			backends = keep(backends, name)
		}
	}
	backend(fieldsAt(s.object.Object, "spec", "defaultBackend"))
	for _, value := range listAt(s.object.Object, "spec", "rules") {
		rule, _ := value.(map[string]any)
		hosts = keep(hosts, textAt(rule, "host"))
		for _, value := range listAt(rule, "http", "paths") {
			path, _ := value.(map[string]any)
			backend(fieldsAt(path, "backend"))
		}
	}
	return map[string]any{"hosts": hosts, "services": backends, "addresses": len(listAt(s.object.Object, "status", "loadBalancer", "ingress"))}, about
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
