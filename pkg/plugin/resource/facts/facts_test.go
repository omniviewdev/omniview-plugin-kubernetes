package facts

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

const digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func object(t testing.TB, value map[string]any) *unstructured.Unstructured {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	u := &unstructured.Unstructured{}
	if err := u.UnmarshalJSON(data); err != nil {
		t.Fatal(err)
	}
	return u
}

func testKinds() *Kinds {
	kinds := NewKinds(8)
	kinds.Add("", "Pod", "k8s:/pods", true)
	kinds.Add("apps", "ReplicaSet", "k8s:apps/replicasets", true)
	kinds.Add("apps", "Deployment", "k8s:apps/deployments", true)
	kinds.Add("", "Node", "k8s:/nodes", false)
	kinds.Add("", "ServiceAccount", "k8s:/serviceaccounts", true)
	kinds.Add("", "PersistentVolumeClaim", "k8s:/persistentvolumeclaims", true)
	kinds.Add("", "Secret", "k8s:/secrets", true)
	return kinds
}

func derive(t testing.TB, group, resourceName, kind string, u *unstructured.Unstructured) *resource.DerivedFacts {
	t.Helper()
	native := NewNative(group, resourceName, kind, testKinds())
	derived := resource.Derive[*unstructured.Unstructured](native.For("kubernetes", "cluster"), u)
	if derived == nil {
		t.Fatal("nothing derived")
	}
	descriptor := resource.ResourceType{Type: "k8s:" + group + "/" + resourceName, IdentityDimensions: []resource.Dimension{{Name: "namespace"}}, QueryDimensions: []resource.Dimension{{Name: "namespace"}, {Name: "name"}}, Facts: Fields(group, resourceName), Links: Links(group, resourceName)}
	if err := resource.ValidateDerivedFacts(descriptor, *derived); err != nil {
		t.Fatalf("derived facts violate the declared schema: %v", err)
	}
	return derived
}

func factString(t testing.TB, facts map[string]resource.FactValue, name string) (string, bool) {
	t.Helper()
	value, ok := facts[name]
	if !ok {
		return "", false
	}
	if value.String == nil {
		t.Fatalf("%s is not a string fact: %+v", name, value)
	}
	return *value.String, true
}

func mixedPod() map[string]any {
	return map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": "grafana-0", "namespace": "observability", "uid": "pod-uid"},
		"spec": map[string]any{
			"containers": []any{
				map[string]any{"name": "app", "image": "index.docker.io/grafana/grafana:13.3.2@" + digest},
				map[string]any{"name": "sidecar", "image": "quay.io/kiwigrid/k8s-sidecar:2"},
			},
			"initContainers":      []any{map[string]any{"name": "migrate", "image": "busybox:1.37"}},
			"ephemeralContainers": []any{map[string]any{"name": "debug", "image": "mirror.test:5000/grafana/grafana:13.3.2"}},
		},
	}
}

func TestRepositoryFollowsOCINaming(t *testing.T) {
	cases := map[string]string{
		"nginx":                                   "docker.io/library/nginx",
		"nginx:1.27":                              "docker.io/library/nginx",
		"nginx@" + digest:                         "docker.io/library/nginx",
		"grafana/grafana:13.3.2":                  "docker.io/grafana/grafana",
		"index.docker.io/grafana/grafana:13.3.2":  "docker.io/grafana/grafana",
		"registry-1.docker.io/library/busybox":    "docker.io/library/busybox",
		"docker.io/busybox":                       "docker.io/library/busybox",
		"quay.io/kiwigrid/k8s-sidecar:2":          "quay.io/kiwigrid/k8s-sidecar",
		"mirror.test:5000/grafana/grafana:13.3.2": "mirror.test:5000/grafana/grafana",
		"localhost/app":                           "localhost/app",
		"Registry.Example/team/app":               "registry.example/team/app",
		"[::1]:5000/app":                          "[::1]:5000/app",
		"ghcr.io/a/b__c/d-e.f:v1.2_3":             "ghcr.io/a/b__c/d-e.f",
	}
	for image, want := range cases {
		if got, ok := Repository(image); !ok || got != want {
			t.Errorf("Repository(%q) = %q, %v; want %q", image, got, ok, want)
		}
	}
	for _, image := range []string{"", "Grafana/grafana", "nginx@sha256:short", "nginx:bad tag", "nginx:-x", "a//b", "/nginx", "nginx@md5:" + digest[7:], string(make([]byte, 513))} {
		if got, ok := Repository(image); ok {
			t.Errorf("Repository(%q) = %q; want invalid", image, got)
		}
	}
}

func TestPodFactsKeepMixedPodUnclassifiedAndDistinguishParts(t *testing.T) {
	derived := derive(t, "", "pods", "Pod", object(t, mixedPod()))
	if _, ok := derived.Facts[PrimaryImage]; ok {
		t.Fatal("a Pod running two images has no primary image")
	}
	if got := derived.Facts[Images].Strings; !reflect.DeepEqual(got, []string{"docker.io/grafana/grafana", "quay.io/kiwigrid/k8s-sidecar"}) {
		t.Fatalf("images = %v", got)
	}
	if group, _ := factString(t, derived.Facts, Group); group != "" {
		t.Fatalf("group = %q", group)
	}
	if kind, _ := factString(t, derived.Facts, Kind); kind != "Pod" {
		t.Fatalf("kind = %q", kind)
	}
	want := map[[2]string]string{
		{CategoryContainer, "app"}:            "docker.io/grafana/grafana",
		{CategoryContainer, "sidecar"}:        "quay.io/kiwigrid/k8s-sidecar",
		{CategoryInitContainer, "migrate"}:    "docker.io/library/busybox",
		{CategoryEphemeralContainer, "debug"}: "mirror.test:5000/grafana/grafana",
	}
	if len(derived.Parts) != len(want) {
		t.Fatalf("parts = %+v", derived.Parts)
	}
	for _, part := range derived.Parts {
		if image, _ := factString(t, part.Facts, Image); image != want[[2]string{part.Category, part.Name}] {
			t.Errorf("part %s/%s image = %q", part.Category, part.Name, image)
		}
	}

	only := mixedPod()
	only["spec"].(map[string]any)["containers"] = []any{map[string]any{"name": "app", "image": "grafana/grafana@" + digest}}
	derived = derive(t, "", "pods", "Pod", object(t, only))
	if primary, _ := factString(t, derived.Facts, PrimaryImage); primary != "docker.io/grafana/grafana" {
		t.Fatalf("primary image = %q", primary)
	}
}

func TestWorkloadPrimaryImageFollowsTheTemplateDefaultContainer(t *testing.T) {
	pod := mixedPod()
	deployment := map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "grafana", "namespace": "observability", "uid": "deployment-uid",
			"annotations": map[string]any{defaultContainerAnnotation: "sidecar"}},
		"spec": map[string]any{"template": map[string]any{
			"metadata": map[string]any{"annotations": map[string]any{defaultContainerAnnotation: "app"}},
			"spec":     pod["spec"],
		}},
	}
	derived := derive(t, "apps", "deployments", "Deployment", object(t, deployment))
	if primary, _ := factString(t, derived.Facts, PrimaryImage); primary != "docker.io/grafana/grafana" {
		t.Fatalf("primary image = %q", primary)
	}
	deployment["spec"].(map[string]any)["template"].(map[string]any)["metadata"] = map[string]any{"annotations": map[string]any{defaultContainerAnnotation: "migrate"}}
	derived = derive(t, "apps", "deployments", "Deployment", object(t, deployment))
	if _, ok := derived.Facts[PrimaryImage]; ok {
		t.Fatal("an init container never speaks for the workload")
	}

	cronjob := map[string]any{
		"apiVersion": "batch/v1", "kind": "CronJob", "metadata": map[string]any{"name": "report", "namespace": "jobs"},
		"spec": map[string]any{"jobTemplate": map[string]any{"spec": map[string]any{"template": map[string]any{"spec": map[string]any{
			"containers": []any{map[string]any{"name": "report", "image": "ghcr.io/acme/report:1"}, map[string]any{"name": "again", "image": "ghcr.io/acme/report:2"}},
		}}}}},
	}
	derived = derive(t, "batch", "cronjobs", "CronJob", object(t, cronjob))
	if primary, _ := factString(t, derived.Facts, PrimaryImage); primary != "ghcr.io/acme/report" {
		t.Fatalf("unanimous primary image = %q", primary)
	}

	repository := "quay.io/prometheus/prometheus"
	selected := map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": "prometheus-0", "namespace": "monitoring", "annotations": map[string]any{defaultContainerAnnotation: "primary"}},
		"spec": map[string]any{"containers": []any{
			map[string]any{"name": "config-reloader", "image": "quay.io/prometheus-operator/prometheus-config-reloader:0.91.0"},
			map[string]any{"name": "primary", "image": repository + ":latest"},
		}},
	}
	derived = derive(t, "", "pods", "Pod", object(t, selected))
	if primary, _ := factString(t, derived.Facts, PrimaryImage); primary != repository {
		t.Fatalf("default container image = %q", primary)
	}
}

// The containers of a workload's template are parts of the workload, the way a Pod's containers are parts of the Pod: the visual rules that give a container of a Pod the logo of its image give the same
// container of the Deployment that makes the Pod the same logo, and a rule a person writes for a part applies to both. Only the template's own lists are parts: a template has no debug containers.
func TestWorkloadTemplateContainersAreParts(t *testing.T) {
	spec := mixedPod()["spec"].(map[string]any)
	template := map[string]any{"spec": map[string]any{"containers": spec["containers"], "initContainers": spec["initContainers"]}}
	want := map[[2]string]string{
		{CategoryContainer, "app"}:         "docker.io/grafana/grafana",
		{CategoryContainer, "sidecar"}:     "quay.io/kiwigrid/k8s-sidecar",
		{CategoryInitContainer, "migrate"}: "docker.io/library/busybox",
	}
	workload := func(apiVersion, kind string, body map[string]any) *unstructured.Unstructured {
		return object(t, map[string]any{"apiVersion": apiVersion, "kind": kind, "metadata": map[string]any{"name": "grafana", "namespace": "observability", "uid": "uid"}, "spec": body})
	}
	cases := []struct {
		group, resource, kind string
		object                *unstructured.Unstructured
	}{
		{"apps", "deployments", "Deployment", workload("apps/v1", "Deployment", map[string]any{"template": template})},
		{"apps", "statefulsets", "StatefulSet", workload("apps/v1", "StatefulSet", map[string]any{"template": template})},
		{"apps", "daemonsets", "DaemonSet", workload("apps/v1", "DaemonSet", map[string]any{"template": template})},
		{"apps", "replicasets", "ReplicaSet", workload("apps/v1", "ReplicaSet", map[string]any{"template": template})},
		{"", "replicationcontrollers", "ReplicationController", workload("v1", "ReplicationController", map[string]any{"template": template})},
		{"batch", "jobs", "Job", workload("batch/v1", "Job", map[string]any{"template": template})},
		{"batch", "cronjobs", "CronJob", workload("batch/v1", "CronJob", map[string]any{"jobTemplate": map[string]any{"spec": map[string]any{"template": template}}})},
	}
	for _, c := range cases {
		t.Run(c.kind, func(t *testing.T) {
			derived := derive(t, c.group, c.resource, c.kind, c.object)
			if len(derived.Parts) != len(want) {
				t.Fatalf("parts = %+v", derived.Parts)
			}
			for _, part := range derived.Parts {
				if image, _ := factString(t, part.Facts, Image); image != want[[2]string{part.Category, part.Name}] {
					t.Errorf("part %s/%s image = %q", part.Category, part.Name, image)
				}
			}
		})
	}
}

// A workload keeps the history of its images in `images`, as changes; its parts name the image of each container for the visual rules and nothing else, so no history is kept of them (they would restate it on every version).
func TestWorkloadPartImageIsShownAndNeverKept(t *testing.T) {
	for _, c := range [][2]string{{"apps", "deployments"}, {"apps", "statefulsets"}, {"apps", "daemonsets"}, {"apps", "replicasets"}, {"batch", "jobs"}, {"batch", "cronjobs"}} {
		var found *resource.FactField
		for _, field := range Fields(c[0], c[1]) {
			if field.Name == Image {
				found = &field
			}
		}
		if found == nil {
			t.Fatalf("%s/%s declares no %s fact for the images of its parts", c[0], c[1], Image)
		}
		if found.Tracking() != resource.FactTrackNone {
			t.Errorf("%s/%s keeps the image of its parts: %s", c[0], c[1], found.Tracking())
		}
	}
}

func TestControllerLinkNamesOnlyTheSingleController(t *testing.T) {
	owner := map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "grafana-7c8b", "uid": "rs-uid"}
	withOwners := func(owners ...map[string]any) *unstructured.Unstructured {
		pod := mixedPod()
		list := make([]any, len(owners))
		for i, o := range owners {
			list[i] = o
		}
		pod["metadata"].(map[string]any)["ownerReferences"] = list
		pod["metadata"].(map[string]any)["labels"] = map[string]any{"app": "grafana"}
		return object(t, pod)
	}
	controlling := func(o map[string]any) map[string]any {
		c := map[string]any{"controller": true}
		for k, v := range o {
			c[k] = v
		}
		return c
	}
	if links := derive(t, "", "pods", "Pod", withOwners(owner)).Links; links != nil {
		t.Fatalf("a non-controller owner is linked: %+v", links)
	}
	links := derive(t, "", "pods", "Pod", withOwners(owner, controlling(owner))).Links
	want := resource.DerivedLink{Relation: resource.LinkRelationOwns, Direction: resource.EdgeIncoming, UID: "rs-uid", Target: resource.ResourceReference{Address: resource.ResourceAddress{
		Provider: "kubernetes", Authority: "cluster", Type: "k8s:apps/replicasets", ID: "grafana-7c8b",
		Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "observability"}},
	}}}
	if !reflect.DeepEqual(links, []resource.DerivedLink{want}) {
		t.Fatalf("links = %+v", links)
	}
	node := controlling(map[string]any{"apiVersion": "v1", "kind": "Node", "name": "node-a", "uid": "node-uid"})
	if links := derive(t, "", "pods", "Pod", withOwners(node)).Links; len(links) != 1 || len(links[0].Target.Address.Scope) != 0 {
		t.Fatalf("a cluster-scoped controller has no namespace: %+v", links)
	}
	other := controlling(map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "grafana", "uid": "d-uid"})
	unknown := controlling(map[string]any{"apiVersion": "example.com/v1", "kind": "Widget", "name": "w", "uid": "w-uid"})
	self := controlling(map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "grafana-0", "uid": "pod-uid"})
	incomplete := controlling(map[string]any{"apiVersion": "apps/v1/extra", "kind": "ReplicaSet", "name": "x", "uid": "x-uid"})
	for name, owners := range map[string][]map[string]any{
		"two controllers": {controlling(owner), other}, "unserved kind": {unknown}, "self": {self}, "malformed apiVersion": {incomplete},
	} {
		if links := derive(t, "", "pods", "Pod", withOwners(owners...)).Links; links != nil {
			t.Errorf("%s: linked %+v", name, links)
		}
	}
}

func TestCreationTimeUsesObjectMetadataOnly(t *testing.T) {
	pod := podWithStatus(map[string]any{"startTime": "1970-01-01T00:00:10Z"}, "")
	metadata := pod["metadata"].(map[string]any)
	for _, stamp := range []any{nil, "", "not a time", "0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z"} {
		metadata["creationTimestamp"] = stamp
		values := derive(t, "", "pods", "Pod", object(t, pod)).Facts
		if _, present := values[CreatedAt]; present {
			t.Errorf("creationTimestamp %v produced a creation time", stamp)
		}
	}
	metadata["creationTimestamp"] = "1970-01-01T01:00:02.345+01:00"
	values := derive(t, "", "pods", "Pod", object(t, pod)).Facts
	if ms, ok := factNumber(t, values, CreatedAt); !ok || ms != 2345 {
		t.Errorf("createdAt = %v, %t; want 2345", ms, ok)
	}
	if ms, ok := factNumber(t, values, StartedAt); !ok || ms != 10000 {
		t.Errorf("startedAt = %v, %t; want 10000", ms, ok)
	}

	custom := object(t, map[string]any{"apiVersion": "example.com/v1", "kind": "Widget", "metadata": metadata})
	values = derive(t, "example.com", "widgets", "Widget", custom).Facts
	if ms, ok := factNumber(t, values, CreatedAt); !ok || ms != 2345 {
		t.Errorf("custom resource createdAt = %v, %t; want 2345", ms, ok)
	}
}

func TestSecretTypeWithoutValues(t *testing.T) {
	secret := object(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "tls", "namespace": "web"}, "data": map[string]any{"tls.key": "c2VjcmV0"}})
	derived := derive(t, "", "secrets", "Secret", secret)
	if secretType, _ := factString(t, derived.Facts, SecretType); secretType != "kubernetes.io/tls" || len(derived.Facts) != 3 {
		t.Fatalf("facts = %+v", derived.Facts)
	}
	custom := derive(t, "monitoring.coreos.com", "prometheuses", "Prometheus", object(t, map[string]any{"apiVersion": "monitoring.coreos.com/v1", "kind": "Prometheus", "metadata": map[string]any{"name": "k8s", "namespace": "monitoring"}}))
	if group, _ := factString(t, custom.Facts, Group); group != "monitoring.coreos.com" || len(custom.Facts) != 2 {
		t.Fatalf("custom resource facts = %+v", custom.Facts)
	}
}

// statusPod is a controlled two-container Pod whose status is large.
func statusPod(t testing.TB, phase string, ready bool) *unstructured.Unstructured {
	pod := mixedPod()
	pod["metadata"].(map[string]any)["ownerReferences"] = []any{map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "grafana-7c8b", "uid": "rs-uid", "controller": true}}
	statuses := make([]any, 32)
	for i := range statuses {
		statuses[i] = map[string]any{"name": fmt.Sprint("c", i), "ready": ready, "restartCount": i, "image": "busybox"}
	}
	pod["status"] = map[string]any{"phase": phase, "containerStatuses": statuses}
	return object(t, pod)
}

// Unrelated status changes do not affect the facts. Changes to readiness and
// phase do. Allocations do not grow with the size of the status.
func TestStatusOnlyPodUpdateDerivesEqualFactsWithinAllocationBound(t *testing.T) {
	extractor := NewNative("", "pods", "Pod", testKinds()).For("kubernetes", "cluster")
	ready, unready, failed := statusPod(t, "Running", true), statusPod(t, "Running", false), statusPod(t, "Failed", false)
	before := resource.Derive[*unstructured.Unstructured](extractor, ready)
	ready.Object["status"].(map[string]any)["podIP"] = "192.0.2.1"
	after := resource.Derive[*unstructured.Unstructured](extractor, ready)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("a Pod IP change changed the facts:\n%+v\n%+v", before, after)
	}
	if next := resource.Derive[*unstructured.Unstructured](extractor, unready); !*before.Facts[Ready].Bool || *next.Facts[Ready].Bool {
		t.Fatal("a container readiness change did not change the ready fact")
	}
	changed := resource.Derive[*unstructured.Unstructured](extractor, failed)
	if reflect.DeepEqual(before, changed) || *changed.Facts[Phase].String != "Failed" {
		t.Fatalf("a phase change did not change the phase fact:\n%+v\n%+v", before, changed)
	}
	for _, pod := range []*unstructured.Unstructured{ready, failed} {
		allocations := testing.AllocsPerRun(200, func() { resource.Derive[*unstructured.Unstructured](extractor, pod) })
		if allocations > maxStatusUpdateAllocations {
			t.Fatalf("status-only Pod update allocates %.0f objects, want at most %d", allocations, maxStatusUpdateAllocations)
		}
	}
}

// maxStatusUpdateAllocations: the DerivedFacts, its facts map (three for one of
// more than eight facts), the images and the container names of a multi-container
// Pod, the parts list, the controller link and its scope, and the restart count,
// which is above the small numbers that observations share.
const maxStatusUpdateAllocations = 11

func BenchmarkStatusOnlyPodUpdateFacts(b *testing.B) {
	extractor := NewNative("", "pods", "Pod", testKinds()).For("kubernetes", "cluster")
	pod := statusPod(b, "Running", true)
	b.ReportAllocs()
	for b.Loop() {
		resource.Derive[*unstructured.Unstructured](extractor, pod)
	}
}
