package operate

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

const (
	// affectedWithin is the time to find who else a change touches.
	affectedWithin = 5 * time.Second
	// maxUsers is how many objects of one kind in one namespace are looked at.
	maxUsers = 500
)

// touching is what the change of one plan touches. It is no part of the plan: neither its digest nor its run depends on it,
// and it stays for a page that looks at a plan which cannot run.
type touching struct {
	plan    string
	key     Key
	expires limit.Limit
	what    *manifests.Affects
}

// affects notes what a plan touches, before its objects let go of what they hold.
func (o *Operations) affects(w *work, p *plan) {
	if w.op == installs || len(w.objects)+len(w.hooks) == 0 {
		return
	}
	all := make([]manifests.Touched, len(w.objects))
	for i, it := range w.objects {
		t := manifests.Touched{Object: it.Object, ID: it.id, Before: it.is, Sure: it.tried}
		switch it.action {
		case unknown:
			t.Unread = true
		case gone: // Nothing is there, and nothing comes.
			t.Before = nil
		case remove:
			t.Changes, t.Sure = true, true
		case create, change:
			t.Changes, t.After = true, it.after
		default: // It stays as it is.
			t.After, t.Sure = it.is, true
		}
		all[i] = t
	}
	next := &touching{plan: p.id, key: p.key, expires: p.expires, what: manifests.AffectsOf(all)}
	for _, h := range w.hooks {
		next.what.Hook(h.id)
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.touches = append(slices.DeleteFunc(o.touches, func(t *touching) bool { return t.expires.Over() }), next)
	if len(o.touches) > maxPlans {
		o.touches = slices.Delete(o.touches, 0, len(o.touches)-maxPlans)
	}
}

// Affected answers what the change of a plan touches, with one list for each kind that can feel it.
func (o *Operations) Affected(ctx context.Context, from host.Connection, key Key, id string) (map[string]any, error) {
	o.mu.Lock()
	at := slices.IndexFunc(o.touches, func(t *touching) bool { return t.plan == id && t.key == key && !t.expires.Over() })
	var found *touching
	if at >= 0 {
		found = o.touches[at]
	}
	o.mu.Unlock()
	if found == nil {
		return nil, refusal("CONFLICT", "plan", "This plan is older than 15 minutes, or Omniview was restarted. Plan again.")
	}
	queries := found.what.Queries()
	listed := make([]manifests.Listed, len(queries))
	if len(queries) != 0 {
		if err := within(ctx, from, func(ctx context.Context, access way.Looking) error {
			return usersOf(ctx, from, access, key, queries, listed)
		}); err != nil {
			return nil, err
		}
	}
	answer := found.what.Answer(listed, ownerOf)
	answer["plan"] = id
	return answer, nil
}

func usersOf(ctx context.Context, from cluster.Reader, access way.Looking, key Key, queries []cluster.Query, listed []manifests.Listed) error {
	g := newGetter(access.Config(), access.Transport(), key.Namespace)
	client, err := dynamic.NewForConfigAndClient(g.config, g.client)
	if err != nil {
		return err
	}
	limited, cancel := context.WithTimeout(ctx, affectedWithin)
	defer cancel()
	for i := range listed {
		listed[i].Unread = "The cluster did not answer in time."
	}
	_ = each(limited, len(queries), func(i int) { listed[i] = users(limited, from, client, queries[i]) }) // What has no answer is not known.
	return ctx.Err()
}

var errWhole = errors.New("the first answer is whole")

// users answers the objects of one kind in one namespace: of a watch that somebody holds, else of one list.
func users(ctx context.Context, from cluster.Reader, client dynamic.Interface, q cluster.Query) manifests.Listed {
	// What a watch of a kind that nobody judges holds can be its metadata alone.
	gateway := q.Group == "gateway.networking.k8s.io"
	if !gateway && q.Resource != "networkpolicies" && from.Holds(q) {
		held := make(map[string]unstructured.Unstructured)
		err := from.Join(ctx, q, func(event cluster.Event) error {
			switch {
			case event.Synced:
				return errWhole
			case event.Gone != nil && event.Gone.Namespace == q.Namespace:
				delete(held, event.Gone.Name)
			case event.Set != nil && event.Set.GetNamespace() == q.Namespace:
				held[event.Set.GetName()] = *event.Set
			}
			return nil
		})
		if errors.Is(err, errWhole) {
			out := manifests.Listed{Objects: make([]unstructured.Unstructured, 0, len(held))}
			for _, object := range held {
				out.Objects = append(out.Objects, object)
			}
			return out
		}
	}
	versions := []string{"v1"}
	switch { // An older version has what is read here too.
	case gateway:
		versions = []string{"v1", "v1beta1"}
	case q.Group == "autoscaling":
		versions = []string{"v2", "v1"}
	}
	var found *unstructured.UnstructuredList
	var err error
	for _, version := range versions {
		found, err = client.Resource(schema.GroupVersionResource{Group: q.Group, Version: version, Resource: q.Resource}).Namespace(q.Namespace).List(ctx, metav1.ListOptions{Limit: maxUsers})
		if !apierrors.IsNotFound(err) {
			break
		}
	}
	switch {
	case gateway && apierrors.IsNotFound(err): // Nobody can have one.
		return manifests.Listed{}
	case err == nil && found.GetContinue() != "":
		return manifests.Listed{Objects: found.Items, Unread: "There are more than " + strconv.Itoa(maxUsers) + "."}
	case err == nil:
		return manifests.Listed{Objects: found.Items}
	case apierrors.IsForbidden(err):
		return manifests.Listed{Needs: "list " + q.String() + " in " + q.Namespace}
	case apierrors.IsUnauthorized(err):
		return manifests.Listed{Unread: "The cluster did not accept the login."}
	case apierrors.IsNotFound(err):
		return manifests.Listed{Unread: "The cluster does not serve " + q.Kind.String() + "."}
	case ctx.Err() != nil:
		return manifests.Listed{Unread: "The cluster did not answer in time."}
	}
	return manifests.Listed{Unread: "The cluster gave no usable answer."}
}

// ownerOf says whose release an object is.
func ownerOf(object *unstructured.Unstructured) (owner, claimedBy string) {
	marks := object.GetAnnotations()
	if marks[releaseName] == "" {
		return manifests.Unmarked, ""
	}
	return manifests.Other, manifests.Clip(marks[releaseNamespace]+"/"+marks[releaseName], 2*manifests.MaxText)
}
