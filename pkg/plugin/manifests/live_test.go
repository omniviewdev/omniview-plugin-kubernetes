package manifests

import "testing"

// An object whose kind discovery could not read has no known place, and must not widen a watch to the cluster.
func TestAnUnknownKindFollowsNothing(t *testing.T) {
	object := newLiveObject(Planned{Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}})
	object.State = Unknown
	if queries := aroundQueries([]LiveObject{object}); len(queries) != 0 {
		t.Fatalf("%v", queries)
	}
}
