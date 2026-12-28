package resourcers

import (
	"slices"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/tidwall/gjson"
)

// A Pod spec that reads something in each of the ways podSpecReferences knows, and one container that reads nothing.
const podSpec = `{
	"serviceAccountName": "api-sa",
	"priorityClassName": "high",
	"runtimeClassName": "gvisor",
	"imagePullSecrets": [{"name": "pull-secret"}, {"name": "second-pull"}],
	"initContainers": [
		{"name": "init", "envFrom": [{"secretRef": {"name": "init-secret"}}], "env": [{"name": "A", "valueFrom": {"configMapKeyRef": {"name": "init-cm", "key": "k"}}}]}
	],
	"containers": [
		{"name": "empty"},
		{"name": "app",
			"envFrom": [{"configMapRef": {"name": "env-cm"}}, {"secretRef": {"name": "env-secret"}}],
			"env": [
				{"name": "PLAIN", "value": "x"},
				{"name": "B", "valueFrom": {"secretKeyRef": {"name": "key-secret", "key": "k"}}},
				{"name": "C", "valueFrom": {"configMapKeyRef": {"name": "key-cm", "key": "k"}}},
				{"name": "D", "valueFrom": {"fieldRef": {"fieldPath": "metadata.name"}}}
			]}
	],
	"volumes": [
		{"name": "a", "configMap": {"name": "vol-cm"}},
		{"name": "b", "secret": {"secretName": "vol-secret"}},
		{"name": "c", "persistentVolumeClaim": {"claimName": "data"}},
		{"name": "d", "csi": {"driver": "x", "nodePublishSecretRef": {"name": "csi-secret"}}},
		{"name": "e", "emptyDir": {}}
	]
}`

// found runs every declaration of the references against the object and gathers what each target type names, with the label of each.
func found(t *testing.T, descriptors []resource.RelationshipDescriptor, object string) map[string][]string {
	t.Helper()
	names := map[string][]string{}
	for _, descriptor := range descriptors {
		result := gjson.Get(object, descriptor.Extractor.FieldPath)
		values := []gjson.Result{result}
		if result.IsArray() {
			values = result.Array()
		}
		for _, value := range values {
			// The host names no target from an empty string.
			if value.Type == gjson.String && value.String() == "" {
				continue
			}
			if value.Type == gjson.String {
				names[descriptor.TargetType] = append(names[descriptor.TargetType], descriptor.Label+": "+value.String())
			} else if value.Exists() {
				t.Errorf("%s gave %s: a name must be a native string", descriptor.Extractor.FieldPath, value.Raw)
			}
		}
	}
	for target := range names {
		slices.Sort(names[target])
	}
	return names
}

func TestPodSpecReferencesFindWhatTheSpecReadsInEveryWay(t *testing.T) {
	want := map[string][]string{
		"k8s:/serviceaccounts":                  {"runs as: api-sa"},
		"k8s:scheduling.k8s.io/priorityclasses": {"takes its priority from: high"},
		"k8s:node.k8s.io/runtimeclasses":        {"runs with: gvisor"},
		"k8s:/persistentvolumeclaims":           {"mounts: data"},
		"k8s:/configmaps":                       {"mounts: vol-cm", "reads variables from: env-cm", "reads variables from: init-cm", "reads variables from: key-cm"},
		"k8s:/secrets": {
			"mounts with: csi-secret", "mounts: vol-secret", "pulls images with: pull-secret", "pulls images with: second-pull",
			"reads variables from: env-secret", "reads variables from: init-secret", "reads variables from: key-secret",
		},
	}
	// The same spec stands in a Pod, in the template of a workload and in the template of a CronJob's Jobs: each is read from where it stands.
	for name, wrapped := range map[string]struct {
		prefix string
		object string
	}{
		"a Pod":          {"spec", `{"spec":` + podSpec + `}`},
		"a Deployment":   {"spec.template.spec", `{"spec":{"template":{"spec":` + podSpec + `}}}`},
		"a CronJob":      {"spec.jobTemplate.spec.template.spec", `{"spec":{"jobTemplate":{"spec":{"template":{"spec":` + podSpec + `}}}}}`},
		"a Job template": {"spec.template.spec", `{"spec":{"template":{"spec":` + podSpec + `}}}`},
	} {
		t.Run(name, func(t *testing.T) {
			got := found(t, podSpecReferences(wrapped.prefix), wrapped.object)
			for target, names := range want {
				if !slices.Equal(got[target], names) {
					t.Errorf("%s: got %v, want %v", target, got[target], names)
				}
			}
			if len(got) != len(want) {
				t.Errorf("got targets %v, want %d of them", got, len(want))
			}
		})
	}
}

func TestServiceAccountNamesTheSecretsItPullsWithAndListsAsTokens(t *testing.T) {
	const account = `{"imagePullSecrets":[{"name":"pull"},{"name":"second"}],"secrets":[{"name":"builder-token"}]}`
	descriptors := RelationshipTable()["k8s:/serviceaccounts"]
	if len(descriptors) != 2 {
		t.Fatalf("want two declarations, got %d", len(descriptors))
	}
	got := found(t, descriptors, account)
	want := []string{"lists as its token: builder-token", "pulls images with: pull", "pulls images with: second"}
	if !slices.Equal(got["k8s:/secrets"], want) || len(got) != 1 {
		t.Errorf("got %v, want %v", got, want)
	}
	if got := found(t, descriptors, `{"metadata":{"name":"x"}}`); len(got) != 0 {
		t.Errorf("an account that names nothing: got %v", got)
	}
}

func TestPodSpecReferencesFindNothingInASpecThatReadsNothing(t *testing.T) {
	for _, object := range []string{`{"spec":{}}`, `{"spec":{"containers":[{"name":"a","env":[{"name":"X","value":"1"}]}],"volumes":[{"name":"v","emptyDir":{}}]}}`, `{}`} {
		if got := found(t, podSpecReferences("spec"), object); len(got) != 0 {
			t.Errorf("%s: got %v, want nothing", object, got)
		}
	}
}

func TestPodSpecReferencesDoNotTreatProjectedSourcesAsUses(t *testing.T) {
	// Every Pod has the volume the platform adds for its token, which projects the cluster's root certificate: that is not a use a person made.
	const token = `{"spec":{"volumes":[{"name":"kube-api-access-x","projected":{"sources":[{"serviceAccountToken":{"path":"token"}},{"configMap":{"name":"kube-root-ca.crt"}}]}}]}}`
	if got := found(t, podSpecReferences("spec"), token); len(got) != 0 {
		t.Errorf("got %v, want nothing", got)
	}
}

func TestPodSpecReferencesAreWellFormedAndDistinct(t *testing.T) {
	clusterWide := map[string]bool{"k8s:scheduling.k8s.io/priorityclasses": true, "k8s:node.k8s.io/runtimeclasses": true}
	seen := map[string]bool{}
	for _, prefix := range []string{"spec", "spec.template.spec", "spec.jobTemplate.spec.template.spec"} {
		for _, descriptor := range podSpecReferences(prefix) {
			if descriptor.Type != resource.RelUses || descriptor.Label == "" || descriptor.Direction != "" {
				t.Errorf("%s: not a plain uses declaration with a label: %+v", prefix, descriptor)
			}
			if descriptor.Extractor == nil || descriptor.Extractor.Method != "fieldPath" || !strings.HasPrefix(descriptor.Extractor.FieldPath, prefix+".") {
				t.Errorf("%s: extractor must read a field path of the spec: %+v", prefix, descriptor.Extractor)
			}
			if clusterWide[descriptor.TargetType] {
				// A class lives in no namespace: its edge leaves the scope of the object that names it.
				if len(descriptor.ScopeExtractors) != 0 || descriptor.TargetScope == nil || len(descriptor.TargetScope) != 0 {
					t.Errorf("%s: a cluster-wide target must declare an empty target scope and no scope extractor: %+v", prefix, descriptor)
				}
			} else if len(descriptor.ScopeExtractors) != 1 || descriptor.ScopeExtractors[0].Dimension != "namespace" || descriptor.ScopeExtractors[0].FieldPath != "metadata.namespace" {
				t.Errorf("%s: a namespaced target must extract the namespace of the object that declares it", prefix)
			}
			key := descriptor.TargetType + "\x00" + descriptor.Extractor.FieldPath
			if seen[key] {
				t.Errorf("%s declared twice", key)
			}
			seen[key] = true
		}
	}
	// The slices a call returns are its own: a caller that changes one changes no other.
	first, second := podSpecReferences("spec"), podSpecReferences("spec")
	first[0].Label = "changed"
	first[0].ScopeExtractors[0].FieldPath = "changed"
	if second[0].Label == "changed" || second[0].ScopeExtractors[0].FieldPath == "changed" {
		t.Error("two calls share what they return")
	}
}
