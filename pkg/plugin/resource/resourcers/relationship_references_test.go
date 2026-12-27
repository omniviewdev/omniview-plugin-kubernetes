package resourcers

import (
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	discoveryv1 "k8s.io/api/discovery/v1"
)

func rowsTo(t *testing.T, source, target string, relationship resource.RelationshipType) []resource.RelationshipDescriptor {
	t.Helper()
	var rows []resource.RelationshipDescriptor
	for _, descriptor := range RelationshipTable()[source] {
		if descriptor.TargetType == target && descriptor.Type == relationship {
			rows = append(rows, descriptor)
		}
	}
	if len(rows) == 0 {
		t.Fatalf("%s declares no %s of %s", source, relationship, target)
	}
	return rows
}

// A slice of a Service with three endpoints that name a Pod, one that names a Node, and one that names nothing.
const endpointSliceObject = `{
	"metadata": {"name": "web-x7k2p", "namespace": "shop", "labels": {"kubernetes.io/service-name": "web", "endpointslice.kubernetes.io/managed-by": "endpointslice-controller.k8s.io"}},
	"endpoints": [
		{"addresses": ["10.0.0.4"], "targetRef": {"kind": "Pod", "name": "web-1", "namespace": "shop"}},
		{"addresses": ["10.0.0.5"], "targetRef": {"kind": "Pod", "name": "web-2", "namespace": "shop"}},
		{"addresses": ["10.0.0.6"], "targetRef": {"kind": "Pod", "name": "web-3", "namespace": "shop"}},
		{"addresses": ["192.168.1.9"], "targetRef": {"kind": "Node", "name": "node-a"}},
		{"addresses": ["203.0.113.7"]}
	]
}`

func TestAnEndpointSliceIsMemberOfItsServiceAndExposesThePodsItsEndpointsNameAndNoOtherTarget(t *testing.T) {
	if discoveryv1.LabelServiceName != "kubernetes.io/service-name" {
		t.Fatalf("the Service a slice is of is named by %q, which the member_of row reads", discoveryv1.LabelServiceName)
	}
	const sliceType = "k8s:discovery.k8s.io/endpointslices"
	service := rowsTo(t, sliceType, "k8s:/services", resource.RelMemberOf)
	if got := found(t, service, endpointSliceObject)["k8s:/services"]; len(got) != 1 || got[0] != "member of: web" {
		t.Fatalf("the Service of the slice: got %v", got)
	}
	pods := rowsTo(t, sliceType, "k8s:/pods", resource.RelExposes)
	want := []string{"exposes: web-1", "exposes: web-2", "exposes: web-3"}
	if got := found(t, pods, endpointSliceObject)["k8s:/pods"]; !slices.Equal(got, want) {
		t.Fatalf("the Pods of the slice: got %v, want %v", got, want)
	}
	for name, object := range map[string]string{
		"a slice with no label and an endpoint with no target": `{"metadata":{"namespace":"shop"},"endpoints":[{"addresses":["10.0.0.4"]}]}`,
		"a slice with labels that name no Service":             `{"metadata":{"namespace":"shop","labels":{"app":"web"}}}`,
	} {
		if got := found(t, append(service, pods...), object); len(got) != 0 {
			t.Errorf("%s names %v", name, got)
		}
	}
}

// Karpenter writes an owner reference that has no controller field, so what owns a Node and a NodeClaim is read by its kind.
func TestKarpentersObjectsNameWhatTheyAreOwnedByAndTheNodeClassTheyUse(t *testing.T) {
	const (
		claims = "k8s:karpenter.sh/nodeclaims"
		pools  = "k8s:karpenter.sh/nodepools"
	)
	for _, tc := range []struct {
		name, source, object string
		want                 map[string][]string
	}{
		{
			"a Node of a NodeClaim", "k8s:/nodes",
			`{"metadata":{"name":"n","ownerReferences":[{"apiVersion":"karpenter.sh/v1","kind":"NodeClaim","name":"default-abc","uid":"u"}]}}`,
			map[string][]string{claims: {"owned by: default-abc"}},
		},
		{"a Node with no owner", "k8s:/nodes", `{"metadata":{"name":"n"}}`, map[string][]string{}},
		{
			"a Node of a NodePool", "k8s:/nodes",
			`{"metadata":{"name":"n","labels":{"karpenter.sh/nodepool":"default"},"ownerReferences":[{"kind":"NodeClaim","name":"default-abc"}]}}`,
			map[string][]string{claims: {"owned by: default-abc"}, pools: {"member of: default"}},
		},
		{
			"a Node whose NodeClaim is gone", "k8s:/nodes",
			`{"metadata":{"name":"n","labels":{"karpenter.sh/nodepool":"default"}}}`,
			map[string][]string{pools: {"member of: default"}},
		},
		{"a Node whose pool label is empty", "k8s:/nodes", `{"metadata":{"name":"n","labels":{"karpenter.sh/nodepool":""}}}`, map[string][]string{}},
		{"a Node of another owner", "k8s:/nodes", `{"metadata":{"name":"n","ownerReferences":[{"kind":"Machine","name":"m","controller":true}]}}`, map[string][]string{}},
		{
			"a NodeClaim", claims,
			`{"metadata":{"name":"c","ownerReferences":[{"kind":"NodePool","name":"default"}]},"spec":{"nodeClassRef":{"group":"karpenter.k8s.aws","kind":"EC2NodeClass","name":"al2023"}}}`,
			map[string][]string{pools: {"owned by: default"}},
		},
	} {
		got := found(t, RelationshipTable()[tc.source], tc.object)
		assert.Equal(t, tc.want, got, tc.name)
	}
	// A Node is a member of its pool. What a pool owns stays its NodeClaims, so a Node is not counted a second time.
	if rows := rowsTo(t, "k8s:/nodes", pools, resource.RelMemberOf); len(rows) != 1 {
		t.Errorf("a pool's page lists a Node once for each row: got %d rows", len(rows))
	}
	for _, descriptor := range RelationshipTable()["k8s:/nodes"] {
		if descriptor.TargetType == pools && descriptor.Type != resource.RelMemberOf {
			t.Errorf("a Node %s its NodePool", descriptor.Type)
		}
	}
}

// The node classes a cluster serves, each as its CRD names it. Two share a kind across groups, so that the group of a reference is read too.
var servedClasses = []NodeClass{
	{Type: "k8s:karpenter.k8s.aws/ec2nodeclasses", Group: "karpenter.k8s.aws", Kind: "EC2NodeClass"},
	{Type: "k8s:eks.amazonaws.com/nodeclasses", Group: "eks.amazonaws.com", Kind: "NodeClass"},
	{Type: "k8s:other.example/nodeclasses", Group: "other.example", Kind: "NodeClass"},
	{Type: "k8s:karpenter.azure.com/aksnodeclasses", Group: "karpenter.azure.com", Kind: "AKSNodeClass"},
	{Type: "k8s:karpenter.k8s.gcp/gcenodeclasses", Group: "karpenter.k8s.gcp", Kind: "GCENodeClass"},
}

// A pool and a claim use the class their nodeClassRef names by group and kind, and a Node the one Karpenter's label of that group and kind names.
func TestPoolsClaimsAndNodesUseTheNodeClassOfAnyCloud(t *testing.T) {
	for _, class := range servedClasses {
		reference := `{"group":"` + class.Group + `","kind":"` + class.Kind + `","name":"default"}`
		want := map[string][]string{class.Type: {"uses: default"}}
		for source, object := range map[string]string{
			"k8s:karpenter.sh/nodeclaims": `{"spec":{"nodeClassRef":` + reference + `}}`,
			"k8s:karpenter.sh/nodepools":  `{"spec":{"template":{"spec":{"nodeClassRef":` + reference + `}}}}`,
			"k8s:/nodes":                  `{"metadata":{"labels":{"` + class.Group + `/` + strings.ToLower(class.Kind) + `":"default"}}}`,
		} {
			assert.Equal(t, want, found(t, NodeClassRelationships(source, servedClasses), object), "%s of %s", source, class.Type)
		}
	}
	// A reference to a class the cluster does not serve, and a Node with no such label, use none.
	assert.Empty(t, found(t, NodeClassRelationships("k8s:karpenter.sh/nodeclaims", servedClasses), `{"spec":{"nodeClassRef":{"group":"karpenter.kwok.sh","kind":"KWOKNodeClass","name":"default"}}}`))
	assert.Empty(t, found(t, NodeClassRelationships("k8s:/nodes", servedClasses), `{"metadata":{"labels":{"karpenter.sh/nodepool":"default"}}}`))
	assert.Empty(t, NodeClassRelationships("k8s:/pods", servedClasses))
}

// A v1beta1 reference names no group: it names the class where only one kind the cluster serves has its name.
func TestAReferenceWithoutAGroupUsesTheOnlyClassOfItsKind(t *testing.T) {
	claim := func(reference string) map[string][]string {
		return found(t, NodeClassRelationships("k8s:karpenter.sh/nodeclaims", servedClasses), `{"spec":{"nodeClassRef":`+reference+`}}`)
	}
	assert.Equal(t, map[string][]string{"k8s:karpenter.k8s.aws/ec2nodeclasses": {"uses: old"}}, claim(`{"apiVersion":"karpenter.k8s.aws/v1beta1","kind":"EC2NodeClass","name":"old"}`))
	// Two kinds are called NodeClass here: which one is not said. A group that is none of them names neither.
	assert.Empty(t, claim(`{"kind":"NodeClass","name":"old"}`))
	assert.Empty(t, claim(`{"group":"elsewhere.example","kind":"EC2NodeClass","name":"old"}`))
}

// A binding registers the Pods of a Service in a target group that the cloud holds. The Service is named by `spec.serviceRef.name`, in the namespace of the binding, and a binding that names none uses none.
func TestATargetGroupBindingUsesTheServiceItsServiceRefNames(t *testing.T) {
	rows := rowsTo(t, "k8s:elbv2.k8s.aws/targetgroupbindings", "k8s:/services", resource.RelUses)
	const named = `{"metadata":{"name":"web","namespace":"shop"},"spec":{"serviceRef":{"name":"web","port":8080},"targetGroupARN":"arn:aws:elasticloadbalancing:eu-west-1:111122223333:targetgroup/k8s-shop-web-4f3a2b1c9d/9e8d7c6b5a4f3e2d","targetType":"ip"}}`
	if got := found(t, rows, named)["k8s:/services"]; !slices.Equal(got, []string{"registers the Pods of: web"}) {
		t.Fatalf("the Service of the binding: got %v", got)
	}
	if got := found(t, rows, `{"metadata":{"name":"web","namespace":"shop"},"spec":{"targetType":"ip"}}`); len(got) != 0 {
		t.Fatalf("a binding that names no Service uses none: got %v", got)
	}
}

func TestAnHPAManagesTheDeploymentOrTheStatefulSetItsScaleTargetNamesAndNothingElse(t *testing.T) {
	const hpas = "k8s:autoscaling/horizontalpodautoscalers"
	both := slices.Concat(rowsTo(t, hpas, "k8s:apps/deployments", resource.RelManages), rowsTo(t, hpas, "k8s:apps/statefulsets", resource.RelManages))
	for _, tc := range []struct {
		name, ref string
		want      map[string][]string
	}{
		{"a Deployment", `{"apiVersion":"apps/v1","kind":"Deployment","name":"web"}`, map[string][]string{"k8s:apps/deployments": {"manages: web"}}},
		{"a StatefulSet", `{"apiVersion":"apps/v1","kind":"StatefulSet","name":"db"}`, map[string][]string{"k8s:apps/statefulsets": {"manages: db"}}},
		{"a kind the table has no row for", `{"apiVersion":"argoproj.io/v1alpha1","kind":"Rollout","name":"web"}`, map[string][]string{}},
		{"no target", `null`, map[string][]string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := found(t, both, `{"metadata":{"namespace":"shop"},"spec":{"scaleTargetRef":`+tc.ref+`}}`)
			if len(got) != len(tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
			for target, names := range tc.want {
				if !slices.Equal(got[target], names) {
					t.Errorf("%s: got %v, want %v", target, got[target], names)
				}
			}
		})
	}
}

func TestARoleBindingUsesTheRoleOrTheClusterRoleItsRoleRefNamesAndNotBoth(t *testing.T) {
	const bindings = "k8s:rbac.authorization.k8s.io/rolebindings"
	roles := rowsTo(t, bindings, "k8s:rbac.authorization.k8s.io/roles", resource.RelUses)
	clusterRoles := rowsTo(t, bindings, "k8s:rbac.authorization.k8s.io/clusterroles", resource.RelUses)
	both := slices.Concat(roles, clusterRoles)
	for _, tc := range []struct {
		name, kind, target string
	}{
		{"a Role", "Role", "k8s:rbac.authorization.k8s.io/roles"},
		{"a ClusterRole of the same name", "ClusterRole", "k8s:rbac.authorization.k8s.io/clusterroles"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := found(t, both, `{"metadata":{"namespace":"shop"},"roleRef":{"apiGroup":"rbac.authorization.k8s.io","kind":"`+tc.kind+`","name":"viewer"}}`)
			if len(got) != 1 || !slices.Equal(got[tc.target], []string{"uses: viewer"}) {
				t.Fatalf("got %v, want only %s", got, tc.target)
			}
		})
	}
	clusterBinding := rowsTo(t, "k8s:rbac.authorization.k8s.io/clusterrolebindings", "k8s:rbac.authorization.k8s.io/clusterroles", resource.RelUses)
	got := found(t, clusterBinding, `{"roleRef":{"apiGroup":"rbac.authorization.k8s.io","kind":"ClusterRole","name":"admin"}}`)["k8s:rbac.authorization.k8s.io/clusterroles"]
	if !slices.Equal(got, []string{"uses: admin"}) {
		t.Fatalf("a ClusterRoleBinding uses the ClusterRole it names: got %v", got)
	}
}

// Each of these names another object by one member of its body, and names nothing when the member is absent.
func TestTheStorageFlowControlAndAdmissionKindsUseWhatTheyName(t *testing.T) {
	table := RelationshipTable()
	for key, want := range map[string]map[string]string{
		"k8s:storage.k8s.io/volumeattachments": {
			"k8s:/persistentvolumes": "spec.source.persistentVolumeName",
			"k8s:/nodes":             "spec.nodeName",
		},
		"k8s:storage.k8s.io/csinodes":             {"k8s:storage.k8s.io/csidrivers": "spec.drivers.#.name"},
		"k8s:storage.k8s.io/csistoragecapacities": {"k8s:storage.k8s.io/storageclasses": "storageClassName"},
		"k8s:flowcontrol.apiserver.k8s.io/flowschemas": {
			"k8s:flowcontrol.apiserver.k8s.io/prioritylevelconfigurations": "spec.priorityLevelConfiguration.name",
		},
		"k8s:admissionregistration.k8s.io/validatingadmissionpolicybindings": {
			"k8s:admissionregistration.k8s.io/validatingadmissionpolicies": "spec.policyName",
		},
	} {
		got := map[string]string{}
		for _, row := range table[key] {
			if row.Type != resource.RelUses || row.TargetScope == nil || len(row.TargetScope) != 0 || row.Extractor == nil {
				t.Errorf("%s: want a use of a cluster-scoped object, got %+v", key, row)
				continue
			}
			got[row.TargetType] = row.Extractor.FieldPath
		}
		if !maps.Equal(got, want) {
			t.Errorf("%s: want %v, got %v", key, want, got)
		}
	}
}

func TestAReplicationControllerReadsWhatItsTemplateSays(t *testing.T) {
	table := RelationshipTable()
	want := len(podSpecReferences("spec.template.spec"))
	if got := len(table["k8s:/replicationcontrollers"]); got != want {
		t.Errorf("want %d references of the Pod template, got %d", want, got)
	}
}
