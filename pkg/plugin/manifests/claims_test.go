package manifests

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestAStatefulSetHasTheClaimsThatItNamedAndNoOthers(t *testing.T) {
	v := volumes{mounted: []string{"uploads"}, made: []string{"data"}}
	for claim, want := range map[string]bool{
		"uploads": true, "data-db-0": true, "data-db-12": true, // one that a smaller set left behind too
		"data-db": false, "data-db-": false, "data-db-01": false, "data-db--1": false, "data-db-x": false, "data-other-db-0": false, "logs-db-0": false,
	} {
		if got := v.has("db", claim); got != want {
			t.Errorf("%s: %v, want %v", claim, got, want)
		}
	}
}

func TestAReleaseThatKeepsNoDataFollowsNoClaims(t *testing.T) {
	object := newLiveObject(Planned{Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: "shop"}})
	if queries := claimQueries([]LiveObject{object}); len(queries) != 0 {
		t.Fatalf("%v", queries)
	}
}

func TestTheClaimsOfPodsAndCronJobsAreFoundWhereEachStatesThem(t *testing.T) {
	volume := map[string]any{"volumes": []any{map[string]any{"persistentVolumeClaim": map[string]any{"claimName": "backups"}}, map[string]any{"ephemeral": map[string]any{}}}}
	for _, c := range []struct {
		object Object
		spec   map[string]any
	}{
		{Object{APIVersion: "v1", Kind: "Pod"}, volume},
		{Object{APIVersion: "apps/v1", Kind: "Deployment"}, map[string]any{"template": map[string]any{"spec": volume}}},
		{Object{APIVersion: "batch/v1", Kind: "CronJob"}, map[string]any{"jobTemplate": map[string]any{"spec": map[string]any{"template": map[string]any{"spec": volume}}}}},
	} {
		if v := volumesOf(c.object, &unstructured.Unstructured{Object: map[string]any{"spec": c.spec}}); len(v.mounted) != 1 || v.mounted[0] != "backups" {
			t.Errorf("%s: %v", c.object.Kind, v)
		}
	}
}

func TestAWorkloadThatCannotBeReadIsNoReleaseWithoutData(t *testing.T) {
	object := func(kind string, state ObjectState) LiveObject {
		o := newLiveObject(Planned{Object: Object{APIVersion: "apps/v1", Kind: kind, Name: "db", Namespace: "shop"}})
		o.State, o.Needs = state, "get statefulsets in shop"
		return o
	}
	for state, want := range map[ObjectState]any{Denied: "denied", Unknown: "denied", Observed: "known", Absent: "known"} {
		a := &Around{}
		a.claims(nil, []LiveObject{object("StatefulSet", state)})
		if got := a.Claims.object()["state"]; got != want {
			t.Errorf("%s: %v, want %v", state, got, want)
		}
	}
}
