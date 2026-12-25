package operate

import (
	"context"
	"slices"

	release "helm.sh/helm/v4/pkg/release/v1"
	authorization "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	reviews "k8s.io/client-go/kubernetes/typed/authorization/v1"
)

func gvkOf(version, kind string) schema.GroupVersionKind {
	return schema.FromAPIVersionAndKind(version, kind)
}

func noMatch(err error) bool { return meta.IsNoMatchError(err) }

// right is one permission.
type right struct {
	verb, namespace string
	kind            schema.GroupResource
}

func (r right) String() string {
	out := r.verb + " " + r.kind.String()
	if r.namespace != "" {
		out += " in " + r.namespace
	}
	return out
}

// rights answers every permission that the change needs, each with the names that it is for.
func (w *work) rights() ([]right, map[right][]string) {
	away := w.op == uninstalls
	names := make(map[right][]string)
	var order []right
	need := func(o *object, verbs ...string) {
		for _, verb := range verbs {
			r := right{verb: verb, namespace: o.Namespace, kind: o.gvr.GroupResource()}
			if _, ok := names[r]; !ok {
				order = append(order, r)
			}
			name := o.Name
			if verb == "create" || verb == "list" || verb == "watch" {
				name = "" // No rule can give these for a name.
			}
			names[r] = append(names[r], name)
		}
	}
	pods := func(namespace string) {
		need(&object{gvr: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, Object: inside(namespace)}, "list")
		need(&object{gvr: schema.GroupVersionResource{Version: "v1", Resource: "pods"}, Object: inside(namespace)}, "list")
	}
	for _, o := range w.objects {
		if away {
			break
		}
		switch o.action {
		case create:
			need(o, "get", "create")
			if w.onServer {
				need(o, "patch")
			}
		case same:
			need(o, "get")
			if w.onServer {
				need(o, "patch")
			}
		case change, unknown:
			need(o, "get", "patch")
		case remove:
			need(o, "get", "delete")
		default:
			need(o, "get")
		}
		if w.Wait == WaitWorkloads && o.action != remove && o.action != keep && o.action != notOurs && o.action != gone {
			need(o, "list", "watch")
			if o.gvr.Group == "apps" {
				pods(o.Namespace)
			}
		}
	}
	for _, h := range w.hooks {
		need(h.object, "get", "list", "watch", "create")
		if w.onServer {
			need(h.object, "patch")
		}
		if len(h.policies) == 0 || slices.ContainsFunc(h.policies, func(p release.HookDeletePolicy) bool { return p != "" }) {
			need(h.object, "delete")
		}
	}
	if away {
		w.rightsAway(need)
		return order, names
	}
	w.rightsBack(need)
	if w.op == installs {
		w.rightsOfNew(need)
	}
	records := &object{gvr: schema.GroupVersionResource{Version: "v1", Resource: w.store.resource()}, Object: inside(w.key.Namespace)}
	need(records, "get", "list", "create", "update")
	return order, names
}

// rightsOfNew are what an install needs beside its objects.
func (w *work) rightsOfNew(need func(o *object, verbs ...string)) {
	if w.fresh.makesNamespace() {
		need(&object{gvr: schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}}, "create")
	}
	if slices.ContainsFunc(w.upgrade.crds, func(c *crd) bool { return c.action == create }) {
		need(&object{gvr: schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}}, "create")
	}
	if w.OnFailure != Uninstall {
		return
	}
	for _, o := range w.objects {
		if o.action == create {
			need(o, "delete")
		}
	}
	for _, h := range w.hooks {
		need(h.object, "delete")
	}
	need(&object{gvr: schema.GroupVersionResource{Version: "v1", Resource: w.store.resource()}, Object: inside(w.key.Namespace)}, "delete")
}

func (w *work) access() error {
	client, err := reviews.NewForConfigAndClient(w.reads.config, w.reads.client)
	if err != nil {
		return err
	}
	order, names := w.rights()
	state := check{id: "access", state: pass, blocks: true, text: "This login has every permission that the " + w.op.name + " needs."}
	refused := make([]bool, len(order))
	open := make([]bool, len(order))
	if err := each(w.ctx, len(order), func(i int) { refused[i], open[i] = allowed(w.ctx, client, order[i], names[order[i]]) }); err != nil {
		return err
	}
	unsure := 0
	for i, r := range order {
		switch {
		case refused[i]:
			state.needs = append(state.needs, r.String())
		case open[i]:
			unsure++
		}
	}
	switch {
	case len(state.needs) != 0:
		state.state, state.text = fail, "This login may not "+list(state.needs)+"."
	case unsure != 0:
		state.state, state.text = unknown, "The cluster did not say whether this login has "+count(unsure, "permission")+"."
	}
	w.say(state)
	return nil
}

// allowed asks for the kind, and then for each name when the kind as a whole is refused.
func allowed(ctx context.Context, client reviews.SelfSubjectAccessReviewsGetter, r right, names []string) (refused, unsure bool) {
	ask := func(name string) (bool, error) {
		answer, err := client.SelfSubjectAccessReviews().Create(ctx, &authorization.SelfSubjectAccessReview{Spec: authorization.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorization.ResourceAttributes{Namespace: r.namespace, Verb: r.verb, Group: r.kind.Group, Resource: r.kind.Resource, Name: name},
		}}, metav1.CreateOptions{})
		if err != nil {
			return false, err
		}
		return answer.Status.Allowed, nil
	}
	yes, err := ask("")
	if yes || err != nil {
		return false, err != nil
	}
	slices.Sort(names)
	for _, name := range slices.Compact(names) {
		if name == "" {
			return true, false
		}
		if yes, err := ask(name); err != nil || !yes {
			return err == nil, err != nil
		}
	}
	return false, false
}
