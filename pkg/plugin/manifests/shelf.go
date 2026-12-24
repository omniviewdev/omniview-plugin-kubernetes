package manifests

import (
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// shelf is the objects of one watch, by name and by what they are looked up by. Only put and take change it, so
// that both agree.
type shelf struct {
	kind    cluster.Kind
	objects map[Key]seen
	// owned is by the controller of an object, and for an EndpointSlice by its Service.
	owned map[string]map[Key]seen
}

// seen is an object of a shelf. There is always one in it.
type seen struct {
	object *unstructured.Unstructured
	at     time.Time
	// owner is where owned has it.
	owner string
}

func newShelf(kind cluster.Kind) *shelf {
	return &shelf{kind: kind, objects: make(map[Key]seen), owned: make(map[string]map[Key]seen)}
}

func (s *shelf) apply(event cluster.Event) Key {
	if event.Gone != nil {
		k := Key{event.Gone.Namespace, event.Gone.Name}
		s.take(k)
		return k
	}
	k := Key{event.Set.GetNamespace(), event.Set.GetName()}
	s.take(k)
	s.put(k, seen{event.Set, time.Now(), s.ownerOf(event.Set)})
	return k
}

func (s *shelf) put(k Key, object seen) {
	s.objects[k] = object
	if object.owner == "" {
		return
	}
	if s.owned[object.owner] == nil {
		s.owned[object.owner] = make(map[Key]seen, 1)
	}
	s.owned[object.owner][k] = object
}

func (s *shelf) take(k Key) {
	owner := s.objects[k].owner
	delete(s.objects, k)
	if delete(s.owned[owner], k); len(s.owned[owner]) == 0 {
		delete(s.owned, owner)
	}
}

// ownerOf answers what an object is looked up by. The label is what ties a slice to its Service: one that somebody
// wrote by hand has no controller.
func (s *shelf) ownerOf(object *unstructured.Unstructured) string {
	if s.kind != sliceKind {
		return controllerOf(object)
	}
	if name := textAt(object.Object, "metadata", "labels", "kubernetes.io/service-name"); name != "" {
		return object.GetNamespace() + "/" + name
	}
	return ""
}
