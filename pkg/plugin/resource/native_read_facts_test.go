package resource

import (
	"context"
	"reflect"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// Records read outside a live source (a detail Get, MCP, enumerations) carry
// the same derived facts as source observations.
func TestNativeReadsCarryDerivedFacts(t *testing.T) {
	object := nativeTestObject("native-name", "selected")
	object.Object["metadata"].(map[string]any)["ownerReferences"] = []any{map[string]any{
		"apiVersion": "sample.example/v1", "kind": "Gadget", "name": "parent", "uid": "parent-uid", "controller": true,
	}}
	kinds := facts.NewKinds(2)
	kinds.Add("sample.example", "Widget", "k8s:sample.example/widgets", true)
	kinds.Add("sample.example", "Gadget", "k8s:sample.example/gadgets", true)
	derive := facts.NewNative("sample.example", "widgets", "Widget", kinds)
	descriptor := resourcev2.ResourceType{
		Type: "k8s:sample.example/widgets", IdentityDimensions: []resourcev2.Dimension{{Name: "namespace"}},
		QueryDimensions: []resourcev2.Dimension{{Name: "namespace"}, nativeNameDimension},
		Facts:           facts.Fields("sample.example", "widgets"), Links: facts.Links("sample.example", "widgets"),
	}

	record, err := NativeGet(context.Background(), derive, nativeTestClient(object.DeepCopy()), nativeTestGVR, true, nativeTestGet("selected"), nativeTestRepresentation())
	if err != nil {
		t.Fatal(err)
	}
	if record.Derived == nil {
		t.Fatal("a Get record carries no derived facts")
	}
	if err := resourcev2.ValidateDerivedFacts(descriptor, *record.Derived); err != nil {
		t.Fatal(err)
	}
	if *record.Derived.Facts[facts.Group].String != "sample.example" || *record.Derived.Facts[facts.Kind].String != "Widget" {
		t.Fatalf("facts = %+v", record.Derived.Facts)
	}
	want := resourcev2.DerivedLink{Relation: resourcev2.LinkRelationOwns, Direction: resourcev2.EdgeIncoming, UID: "parent-uid", Target: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
		Provider: "kubernetes", Authority: "authority", Type: "k8s:sample.example/gadgets", ID: "parent",
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
	}}}
	if !reflect.DeepEqual(record.Derived.Links, []resourcev2.DerivedLink{want}) {
		t.Fatalf("links = %+v", record.Derived.Links)
	}

	page, err := NativeEnumerate(context.Background(), derive, nativeTestClient(object.DeepCopy()), nativeTestGVR, true, nativeTestEnumerate(nativeTestOneOf("selected")), nativeTestRepresentation())
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Records) != 1 || !reflect.DeepEqual(page.Records[0].Derived, record.Derived) {
		t.Fatalf("enumerated derived facts = %+v", page.Records)
	}

	plain, err := NativeGet(context.Background(), nil, nativeTestClient(object.DeepCopy()), nativeTestGVR, true, nativeTestGet("selected"), nativeTestRepresentation())
	if err != nil {
		t.Fatal(err)
	}
	if plain.Derived != nil {
		t.Fatal("a read without facts derived some")
	}
}

// A created or updated object comes back with its facts; a deleted one with none.
func TestNativeMutationResultsCarryDerivedFacts(t *testing.T) {
	derive := facts.NewNative("", "pods", "Pod", facts.NewKinds(0))
	for _, operation := range []string{"create", "update", "delete"} {
		t.Run(operation, func(t *testing.T) {
			backend := boundaryClient()
			if operation != "create" {
				backend = boundaryClient(boundaryObject("native-name", "selected"))
			}
			record, err := NativeMutate(context.Background(), derive, backend, boundaryGVR, "Pod", true, []string{operation}, boundaryMutation(t, operation), boundaryRepresentation())
			if err != nil {
				t.Fatal(err)
			}
			if operation == "delete" {
				if record.Derived != nil {
					t.Fatal("a deleted object derived facts")
				}
				return
			}
			if record.Derived == nil || *record.Derived.Facts[facts.Kind].String != "Pod" || *record.Derived.Facts[facts.Group].String != "" {
				t.Fatalf("derived facts = %+v", record.Derived)
			}
		})
	}
}
