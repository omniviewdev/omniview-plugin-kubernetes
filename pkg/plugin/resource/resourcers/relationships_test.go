package resourcers

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/tidwall/gjson"
)

func TestRelationshipTable_AllKeysPresent(t *testing.T) {
	table := RelationshipTable()

	expectedKeys := []string{
		"k8s:/pods",
		"k8s:apps/replicasets",
		"k8s:batch/jobs",
		"k8s:batch/cronjobs",
		"k8s:/serviceaccounts",
		"k8s:apps/deployments",
		"k8s:apps/daemonsets",
		"k8s:apps/statefulsets",
		"k8s:networking.k8s.io/ingresses",
		"k8s:/persistentvolumeclaims",
		"k8s:/persistentvolumes",
		"k8s:autoscaling/horizontalpodautoscalers",
		"k8s:/services",
		"k8s:elbv2.k8s.aws/targetgroupbindings",
		"k8s:discovery.k8s.io/endpointslices",
		"k8s:networking.k8s.io/networkpolicies",
		"k8s:vpcresources.k8s.aws/securitygrouppolicies",
		"k8s:policy/poddisruptionbudgets",
		"k8s:rbac.authorization.k8s.io/clusterrolebindings",
		"k8s:rbac.authorization.k8s.io/rolebindings",
		"k8s:/nodes",
		"k8s:karpenter.sh/nodeclaims",
		"k8s:karpenter.sh/nodepools",
	}

	for _, key := range expectedKeys {
		if _, ok := table[key]; !ok {
			t.Errorf("missing key %q in RelationshipTable", key)
		}
	}
}

func TestRelationshipTable_PodRelationships(t *testing.T) {
	table := RelationshipTable()
	rels := table["k8s:/pods"]

	// A Pod has: 5 ownership (RS, DS, SS, Job, ReplicationController), the Node it runs on, and the 16 references its spec makes (podSpecReferences).
	if len(rels) != 22 {
		t.Fatalf("expected 22 Pod relationships, got %d", len(rels))
	}

	ownershipCount, uses, runsOn := 0, 0, 0
	for _, r := range rels {
		switch {
		case r.Type == resource.RelOwns && r.Direction == resource.EdgeIncoming:
			ownershipCount++
		case r.Type == resource.RelUses:
			uses++
		case r.Type == resource.RelRunsOn:
			runsOn++
		}
	}
	if ownershipCount != 5 || uses != 16 || runsOn != 1 {
		t.Errorf("expected 5 ownership (EdgeIncoming), 16 uses and 1 runs-on declarations, got %d, %d and %d", ownershipCount, uses, runsOn)
	}

	for _, r := range rels {
		if r.TargetType == "k8s:/nodes" {
			if r.TargetScope == nil || len(r.TargetScope) != 0 {
				t.Errorf("Pod→Node should have empty target scope")
			}
		}
	}
}

func TestRelationshipTable_ClusterScopedTargets(t *testing.T) {
	table := RelationshipTable()

	clusterScoped := map[string]bool{
		"k8s:/nodes":                                 true,
		"k8s:/persistentvolumes":                     true,
		"k8s:storage.k8s.io/storageclasses":          true,
		"k8s:rbac.authorization.k8s.io/clusterroles": true,
		"k8s:networking.k8s.io/ingressclasses":       true,
		"k8s:scheduling.k8s.io/priorityclasses":      true,
		"k8s:node.k8s.io/runtimeclasses":             true,
		"k8s:karpenter.sh/nodeclaims":                true,
		"k8s:karpenter.sh/nodepools":                 true,
		"k8s:karpenter.k8s.aws/ec2nodeclasses":       true,
	}

	for sourceKey, rels := range table {
		for _, r := range rels {
			if clusterScoped[r.TargetType] {
				if r.TargetScope == nil || len(r.TargetScope) != 0 {
					t.Errorf("%s → %s should have empty target scope",
						sourceKey, r.TargetType)
				}
			}
		}
	}
}

// Every row is one the host's extractor reads and records from the type that declares it: it names a method of the vocabulary and a path, and
// the type that declares it is the end that holds the relationship (HolderDirection), which is how the host decides what it records. A row with no
// extractor, or held by the other end, would be a declaration nothing reads.
func TestRelationshipTable_EveryRowIsRecordedByTheHost(t *testing.T) {
	table := RelationshipTable()

	for key, rels := range table {
		for i, r := range rels {
			switch {
			case r.Extractor == nil:
				t.Errorf("%s relationship[%d] (%s) has no extractor, so the host reads nothing of it", key, i, r.Type)
			case !r.Extractor.Method.Valid() || r.Extractor.FieldPath == "":
				t.Errorf("%s relationship[%d] (%s) names method %q at %q", key, i, r.Type, r.Extractor.Method, r.Extractor.FieldPath)
			case !r.HeldBySource():
				t.Errorf("%s relationship[%d] (%s, %q) is not held by the type that declares it", key, i, r.Type, r.Direction)
			}
		}
	}
	if err := resource.ValidateRelationshipCatalog(table); err != nil {
		t.Fatalf("the relationships of the types are not a valid catalog: %v", err)
	}
}

// TestRelationshipTable_PodSelectorsUseFullLabelSelector checks that
// resources whose selector is a metav1.LabelSelector hand the host the whole
// object (matchLabels and matchExpressions), not just matchLabels.
func TestRelationshipTable_PodSelectorsUseFullLabelSelector(t *testing.T) {
	table := RelationshipTable()

	for key, path := range map[string]string{
		"k8s:networking.k8s.io/networkpolicies":          "spec.podSelector",
		"k8s:policy/poddisruptionbudgets":                "spec.selector",
		"k8s:vpcresources.k8s.aws/securitygrouppolicies": "spec.podSelector",
	} {
		rels := table[key]
		if len(rels) != 1 || rels[0].Extractor == nil {
			t.Fatalf("%s: want one selector relationship, got %+v", key, rels)
		}
		r := rels[0]
		if r.Type != resource.RelSelects || r.TargetType != "k8s:/pods" {
			t.Errorf("%s: want selects -> k8s:/pods, got %s -> %s", key, r.Type, r.TargetType)
		}
		if r.Extractor.Method != "labelSelectorObject" || r.Extractor.FieldPath != path {
			t.Errorf("%s: want labelSelectorObject at %s, got %s at %s", key, path, r.Extractor.Method, r.Extractor.FieldPath)
		}
	}
}

func TestRelationshipNamespaceScopeExtractors(t *testing.T) {
	for source, descriptors := range RelationshipTable() {
		for _, descriptor := range descriptors {
			if descriptor.TargetScope != nil {
				if len(descriptor.ScopeExtractors) != 0 {
					t.Errorf("%s: cluster target must not extract namespace", source)
				}
				continue
			}
			if len(descriptor.ScopeExtractors) != 1 ||
				descriptor.ScopeExtractors[0].Dimension != "namespace" ||
				descriptor.ScopeExtractors[0].FieldPath != "metadata.namespace" {
				t.Errorf("%s: namespaced target must extract source namespace", source)
			}
		}
	}
}

func TestPodEnvFromExtractorsProduceFlatNativeIDs(t *testing.T) {
	const pod = `{"spec":{"containers":[
		{"name":"empty"},
		{"name":"first","envFrom":[{"configMapRef":{"name":"cfg-a"}},{"secretRef":{"name":"sec-a"}}]},
		{"name":"second","envFrom":[{"configMapRef":{"name":"cfg-b"}},{"secretRef":{"name":"sec-b"}}]}
	]}}`
	for _, tc := range []struct {
		target string
		want   []string
	}{
		{"k8s:/configmaps", []string{"cfg-a", "cfg-b"}},
		{"k8s:/secrets", []string{"sec-a", "sec-b"}},
	} {
		t.Run(tc.target, func(t *testing.T) {
			var path string
			want := map[string]string{
				"k8s:/configmaps": "spec.containers.#.envFrom.#.configMapRef.name|@flatten",
				"k8s:/secrets":    "spec.containers.#.envFrom.#.secretRef.name|@flatten",
			}[tc.target]
			for _, rel := range RelationshipTable()["k8s:/pods"] {
				if rel.TargetType == tc.target && rel.Extractor != nil && rel.Extractor.FieldPath == want {
					path = rel.Extractor.FieldPath
				}
			}
			if path == "" {
				t.Fatal("missing envFrom extractor")
			}
			result := gjson.Get(pod, path)
			if !result.IsArray() {
				t.Fatalf("expected array, got %s", result.Raw)
			}
			values := result.Array()
			if len(values) != len(tc.want) {
				t.Fatalf("got %s, want %v", result.Raw, tc.want)
			}
			for i, value := range values {
				if value.Type != gjson.String || value.String() != tc.want[i] {
					t.Errorf("value %d = %s, want native string %q", i, value.Raw, tc.want[i])
				}
			}
			malformed := gjson.Get(`{"spec":{"containers":[{"envFrom":[{"configMapRef":{"name":123},"secretRef":{"name":123}}]}]}}`, path).Array()
			if len(malformed) != 1 || malformed[0].Type != gjson.Number {
				t.Errorf("malformed ID must remain non-string, got %v", malformed)
			}
		})
	}
}
