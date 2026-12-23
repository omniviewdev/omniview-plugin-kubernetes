package resourcers

import (
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Upserted observations carry the facts derived from the native object; a
// removal carries none.
func TestSourceObservationDerivesFactsOnUpsertOnly(t *testing.T) {
	kinds := facts.NewKinds(1)
	kinds.Add("apps", "ReplicaSet", "k8s:apps/replicasets", true)
	extractor := facts.NewNative("", "pods", "Pod", kinds).For("kubernetes", "cluster")
	representation := resource.Representation{ID: "kubernetes.object.v1/v1", Revision: "kubernetes.object.v1/v1"}
	target := resource.ReadTarget{Provider: "kubernetes", Authority: "cluster", Type: "k8s:/pods", Representation: representation.ID}
	pod := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": "web-0", "namespace": "default", "uid": "pod-uid", "resourceVersion": "7",
			"ownerReferences": []any{map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "web-1", "uid": "rs-uid", "controller": true}}},
		"spec": map[string]any{"containers": []any{map[string]any{"name": "web", "image": "nginx:1.27"}}},
	}}
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	update, err := sourceChange(gvr, target, representation, extractor, sourceEvent{kind: "update", object: pod})
	if err != nil {
		t.Fatal(err)
	}
	upsert := update.Observation
	if upsert == nil {
		t.Fatal("missing upsert observation")
	}
	if upsert.Derived == nil || *upsert.Derived.Facts[facts.PrimaryImage].String != "docker.io/library/nginx" ||
		len(upsert.Derived.Parts) != 1 || len(upsert.Derived.Links) != 1 || upsert.Derived.Links[0].UID != "rs-uid" {
		t.Fatalf("upsert derived facts = %+v", upsert.Derived)
	}
	// The tombstone's body is neither sent nor needed to retire the observed UID.
	var nested any = "value"
	for range resource.MaxValueDepth + 1 {
		nested = []any{nested}
	}
	pod.Object["spec"] = nested
	removal, err := sourceChange(gvr, target, representation, extractor, sourceEvent{kind: "delete", object: pod})
	if err != nil {
		t.Fatal(err)
	}
	if removal.Observation != nil || removal.Kind != resource.SourceChangeRemove || removal.Reference == nil ||
		removal.Reference.Incarnation == nil || *removal.Reference.Incarnation != "pod-uid" ||
		removal.SourceRevision == nil || *removal.SourceRevision != "7" {
		t.Fatalf("unexpected removal: %+v", removal)
	}
}
