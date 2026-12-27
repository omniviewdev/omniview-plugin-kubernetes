package resource

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/pluginid"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/discovery/fake"
	clienttesting "k8s.io/client-go/testing"
)

var updateRelationships = flag.Bool("update-relationships", false, "rewrite testdata/relationships/relationships.golden.json, which these tests make the same bytes every time")

// The relationships of the plugin, as the host reads them: what every type of a connection's catalog declares (GetRelationships), the relations its links may
// carry (ResourceType.Links), and the links the facts of the kind make for the objects of a small cluster (testdata/relationships/cluster.json). The host reads
// declarations and links with one extractor, so this file is what it is given, and it is held as a golden so that a change of any of them is seen as a change of
// what the host records. It is made from the plugin's own catalog and facts, with no cluster.

type relationshipGolden struct {
	Plugin  string                     `json:"plugin"`
	Types   []relationshipGoldenType   `json:"types"`
	Members []relationshipGoldenMember `json:"members"`
}

// relationshipGoldenType is what the host decides a type's recording from.
type relationshipGoldenType struct {
	Type string `json:"type"`
	// Identity and Query are the names of the dimensions of the type.
	Identity []string `json:"identity"`
	Query    []string `json:"query"`
	// Updates is the scope its source of updates covers: absent when it advertises none, and the host records no type that does not.
	Updates       resourcev2.QueryScope               `json:"updates,omitempty"`
	Links         []string                            `json:"links,omitempty"`
	Relationships []resourcev2.RelationshipDescriptor `json:"relationships,omitempty"`
}

// relationshipGoldenMember is one object of the fixture and the links its facts make.
type relationshipGoldenMember struct {
	Type      string                   `json:"type"`
	Namespace string                   `json:"namespace,omitempty"`
	Name      string                   `json:"name"`
	Links     []resourcev2.DerivedLink `json:"links,omitempty"`
}

// relationshipKinds are the kinds the golden's catalog serves: what the relationships of the plugin name, a custom kind that carries only the owner link, and
// a Pod-less group that carries none.
var relationshipKinds = []struct {
	groupVersion, name, kind string
	namespaced               bool
}{
	{"v1", "pods", "Pod", true}, {"v1", "nodes", "Node", false}, {"v1", "serviceaccounts", "ServiceAccount", true}, {"v1", "secrets", "Secret", true},
	{"v1", "configmaps", "ConfigMap", true}, {"v1", "persistentvolumeclaims", "PersistentVolumeClaim", true}, {"v1", "persistentvolumes", "PersistentVolume", false},
	{"v1", "services", "Service", true}, {"v1", "replicationcontrollers", "ReplicationController", true},
	{"storage.k8s.io/v1", "volumeattachments", "VolumeAttachment", false}, {"storage.k8s.io/v1", "csinodes", "CSINode", false}, {"storage.k8s.io/v1", "csidrivers", "CSIDriver", false},
	{"storage.k8s.io/v1", "csistoragecapacities", "CSIStorageCapacity", true},
	{"flowcontrol.apiserver.k8s.io/v1", "flowschemas", "FlowSchema", false}, {"flowcontrol.apiserver.k8s.io/v1", "prioritylevelconfigurations", "PriorityLevelConfiguration", false},
	{"admissionregistration.k8s.io/v1", "validatingadmissionpolicies", "ValidatingAdmissionPolicy", false},
	{"admissionregistration.k8s.io/v1", "validatingadmissionpolicybindings", "ValidatingAdmissionPolicyBinding", false},
	{"apps/v1", "replicasets", "ReplicaSet", true}, {"apps/v1", "deployments", "Deployment", true}, {"apps/v1", "daemonsets", "DaemonSet", true},
	{"apps/v1", "statefulsets", "StatefulSet", true},
	{"batch/v1", "jobs", "Job", true}, {"batch/v1", "cronjobs", "CronJob", true},
	{"networking.k8s.io/v1", "ingresses", "Ingress", true}, {"networking.k8s.io/v1", "ingressclasses", "IngressClass", false},
	{"networking.k8s.io/v1", "networkpolicies", "NetworkPolicy", true},
	{"storage.k8s.io/v1", "storageclasses", "StorageClass", false}, {"scheduling.k8s.io/v1", "priorityclasses", "PriorityClass", false},
	{"node.k8s.io/v1", "runtimeclasses", "RuntimeClass", false}, {"autoscaling/v2", "horizontalpodautoscalers", "HorizontalPodAutoscaler", true},
	{"policy/v1", "poddisruptionbudgets", "PodDisruptionBudget", true}, {"discovery.k8s.io/v1", "endpointslices", "EndpointSlice", true},
	{"rbac.authorization.k8s.io/v1", "roles", "Role", true}, {"rbac.authorization.k8s.io/v1", "rolebindings", "RoleBinding", true},
	{"rbac.authorization.k8s.io/v1", "clusterroles", "ClusterRole", false}, {"rbac.authorization.k8s.io/v1", "clusterrolebindings", "ClusterRoleBinding", false},
	{"cert-manager.io/v1", "certificates", "Certificate", true},
	{"elbv2.k8s.aws/v1beta1", "targetgroupbindings", "TargetGroupBinding", true}, {"vpcresources.k8s.aws/v1beta1", "securitygrouppolicies", "SecurityGroupPolicy", true},
	{"karpenter.sh/v1", "nodeclaims", "NodeClaim", false}, {"karpenter.sh/v1", "nodepools", "NodePool", false},
	// The node class of each cloud, as its CRD names it, and one of a provider that no list of the plugin names.
	{"karpenter.k8s.aws/v1", "ec2nodeclasses", "EC2NodeClass", false}, {"eks.amazonaws.com/v1", "nodeclasses", "NodeClass", false},
	{"karpenter.azure.com/v1beta1", "aksnodeclasses", "AKSNodeClass", false}, {"karpenter.k8s.gcp/v1alpha1", "gcenodeclasses", "GCENodeClass", false},
	{"karpenter.kwok.sh/v1alpha1", "kwoknodeclasses", "KWOKNodeClass", false},
}

func relationshipSnapshot(t testing.TB, extra ...*metav1.APIResourceList) (*kubernetesProvider, *nativeCatalogSnapshot) {
	t.Helper()
	return snapshotOf(t, func(string) bool { return true }, extra...)
}

// snapshotOf is relationshipSnapshot of a cluster that serves only the group versions that served says.
func snapshotOf(t testing.TB, served func(groupVersion string) bool, extra ...*metav1.APIResourceList) (*kubernetesProvider, *nativeCatalogSnapshot) {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	verbs := metav1.Verbs{"get", "list", "watch"}
	var lists []*metav1.APIResourceList
	for _, kind := range relationshipKinds {
		if !served(kind.groupVersion) {
			continue
		}
		index := slices.IndexFunc(lists, func(list *metav1.APIResourceList) bool { return list.GroupVersion == kind.groupVersion })
		if index < 0 {
			lists = append(lists, &metav1.APIResourceList{GroupVersion: kind.groupVersion})
			index = len(lists) - 1
		}
		lists[index].APIResources = append(lists[index].APIResources, metav1.APIResource{Name: kind.name, Kind: kind.kind, Namespaced: kind.namespaced, Verbs: verbs})
	}
	bindings, _, err := discoverNativeTypes(context.Background(), &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: append(lists, extra...)}})
	require.NoError(t, err)
	logger := zap.NewNop().Sugar()
	provider := &kubernetesProvider{logger: logger, helpers: nativeSpecializedHelpers(logger), relationships: resourcers.RelationshipTable(), helmTypes: helmResourceTypes()}
	provider.helmAncillary = helm.NewHelmAncillary(logger)
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	return provider, snapshot
}

func dimensionNames(dimensions []resourcev2.Dimension) []string {
	names := make([]string, 0, len(dimensions))
	for _, dimension := range dimensions {
		names = append(names, dimension.Name)
	}
	return names
}

func relationshipsGolden(t *testing.T) (relationshipGolden, *nativeCatalogSnapshot) {
	t.Helper()
	provider, snapshot := relationshipSnapshot(t)
	golden := relationshipGolden{Plugin: pluginid.ID}
	declared := make(map[string][]resourcev2.RelationshipDescriptor)
	for _, descriptor := range snapshot.catalog.Types {
		entry := relationshipGoldenType{
			Type: descriptor.Type, Identity: dimensionNames(descriptor.IdentityDimensions), Query: dimensionNames(descriptor.QueryDimensions),
			Links: descriptor.Links, Relationships: provider.declaredRelationships(snapshot, descriptor.Type),
		}
		for _, capability := range descriptor.Capabilities {
			if capability.Operation == resourcev2.OperationSourceUpdates {
				entry.Updates = capability.Scope
			}
		}
		if len(entry.Relationships) != 0 {
			declared[descriptor.Type] = entry.Relationships
		}
		golden.Types = append(golden.Types, entry)
	}
	slices.SortFunc(golden.Types, func(a, b relationshipGoldenType) int { return strings.Compare(a.Type, b.Type) })
	require.NoError(t, resourcev2.ValidateRelationshipCatalog(declared), "the relationships of the types are not a valid catalog")

	var cluster struct {
		Items []map[string]any `json:"items"`
	}
	data, err := os.ReadFile(filepath.Join("testdata", "relationships", "cluster.json"))
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(data, &cluster))
	byType := make(map[string]resourcev2.ResourceType, len(snapshot.catalog.Types))
	for _, descriptor := range snapshot.catalog.Types {
		byType[descriptor.Type] = descriptor
	}
	for _, item := range cluster.Items {
		object := &unstructured.Unstructured{Object: item}
		group := object.GroupVersionKind().Group
		target, known := snapshot.kinds.Lookup(group, object.GetKind())
		require.True(t, known, "the fixture has a %s of group %q that the catalog does not serve", object.GetKind(), group)
		derived := resourcev2.Derive[*unstructured.Unstructured](snapshot.bindings[target.Type].Facts.For("kubernetes", "cluster"), object)
		member := relationshipGoldenMember{Type: target.Type, Namespace: object.GetNamespace(), Name: object.GetName()}
		if derived != nil {
			require.NoError(t, resourcev2.ValidateDerivedFacts(byType[target.Type], *derived), "%s %s", target.Type, object.GetName())
			member.Links = derived.Links
		}
		golden.Members = append(golden.Members, member)
	}
	return golden, snapshot
}

// encode writes the golden as JSON with one line for each type, each declaration and each member, so that a change of one is a change of one line.
func (g relationshipGolden) encode(t *testing.T) []byte {
	t.Helper()
	compact := func(value any) []byte {
		encoded, err := json.Marshal(value)
		require.NoError(t, err)
		return encoded
	}
	var out bytes.Buffer
	out.WriteString("{\n  \"plugin\": " + string(compact(g.Plugin)) + ",\n  \"types\": [\n")
	for i, entry := range g.Types {
		declarations := entry.Relationships
		entry.Relationships = nil
		header := compact(entry)
		out.WriteString("    " + string(header[:len(header)-1]))
		if len(declarations) != 0 {
			out.WriteString(",\"relationships\":[\n")
			for j, declaration := range declarations {
				out.WriteString("      " + string(compact(declaration)))
				if j < len(declarations)-1 {
					out.WriteString(",")
				}
				out.WriteString("\n")
			}
			out.WriteString("    ]")
		}
		out.WriteString("}")
		if i < len(g.Types)-1 {
			out.WriteString(",")
		}
		out.WriteString("\n")
	}
	out.WriteString("  ],\n  \"members\": [\n")
	for i, member := range g.Members {
		out.WriteString("    " + string(compact(member)))
		if i < len(g.Members)-1 {
			out.WriteString(",")
		}
		out.WriteString("\n")
	}
	out.WriteString("  ]\n}\n")
	return out.Bytes()
}

func TestTheRelationshipsTheHostIsGivenAreTheGolden(t *testing.T) {
	golden, _ := relationshipsGolden(t)
	made := golden.encode(t)
	var roundTrip relationshipGolden
	require.NoError(t, json.Unmarshal(made, &roundTrip), "the golden is JSON")
	path := filepath.Join("testdata", "relationships", "relationships.golden.json")
	if *updateRelationships {
		require.NoError(t, os.WriteFile(path, made, 0o644))
	}
	committed, err := os.ReadFile(path)
	require.NoError(t, err)
	if !bytes.Equal(made, committed) {
		t.Fatalf("what the host would read of the plugin's relationships is not the golden; look at the change, and rewrite it with `go test ./pkg/plugin/resource -run TestTheRelationshipsTheHostIsGivenAreTheGolden -update-relationships`")
	}
}

// Karpenter is an extension that most clusters do not run: serving it adds its three types and changes no other.
func TestACatalogWithoutKarpenterIsAsItWas(t *testing.T) {
	_, with := relationshipSnapshot(t)
	_, without := snapshotOf(t, func(groupVersion string) bool { return !strings.HasPrefix(groupVersion, "karpenter.") })

	karpenter := func(descriptor resourcev2.ResourceType) bool {
		return strings.HasPrefix(descriptor.Type, "k8s:karpenter.")
	}
	rest := slices.DeleteFunc(slices.Clone(with.catalog.Types), karpenter)
	assert.Len(t, with.catalog.Types, len(rest)+6)
	assert.ElementsMatch(t, rest, without.catalog.Types)
	assert.Len(t, with.bindings, len(without.bindings)+6)
	for token, binding := range without.bindings {
		assert.Equal(t, with.bindings[token].GVR, binding.GVR, token)
		assert.Equal(t, with.bindings[token].Descriptor, binding.Descriptor, token)
	}
}

// The host takes a relation of the plugin's own only under the ID the plugin is installed as, and a declaration only when it points at a type of the catalog:
// a name that drifts from the ID, or a token that is misspelled, is a relationship the host records no edge of.
func TestEveryRelationshipIsOneTheHostTakesAndPointsAtATypeOfTheCatalog(t *testing.T) {
	golden, _ := relationshipsGolden(t)
	types := make(map[string]relationshipGoldenType, len(golden.Types))
	for _, entry := range golden.Types {
		types[entry.Type] = entry
	}
	ownedByThePlugin := func(relation resourcev2.RelationshipType) bool {
		return relation.Core() || (relation.Valid() && strings.HasPrefix(string(relation), pluginid.ID+"."))
	}
	for _, entry := range golden.Types {
		for _, relation := range entry.Links {
			require.True(t, ownedByThePlugin(resourcev2.RelationshipType(relation)), "%s carries links of %q, which the host refuses", entry.Type, relation)
		}
		for _, declaration := range entry.Relationships {
			require.True(t, ownedByThePlugin(declaration.Type), "%s declares %q, which the host refuses", entry.Type, declaration.Type)
			target, found := types[declaration.TargetType]
			require.True(t, found, "%s declares %s of %s, which the catalog does not have", entry.Type, declaration.Type, declaration.TargetType)
			require.NotEmpty(t, target.Updates, "%s declares %s of %s, which advertises no updates, so the host records none of it", entry.Type, declaration.Type, declaration.TargetType)
			if len(target.Identity) == 0 {
				require.NotNil(t, declaration.TargetScope, "%s declares %s of %s, which has no namespace", entry.Type, declaration.Type, declaration.TargetType)
				require.Empty(t, declaration.ScopeExtractors, "%s: %s of %s has no namespace to read", entry.Type, declaration.Type, declaration.TargetType)
			} else {
				require.Len(t, declaration.ScopeExtractors, len(target.Identity), "%s declares %s of %s, which is named by its namespace", entry.Type, declaration.Type, declaration.TargetType)
			}
		}
	}
}

// Every kind that a nodeClassRef can name is linked, whatever its cloud: by the pool and the claim that name it, and by each Node that carries its label.
func TestEveryNodeClassOfTheClusterIsLinkedToWhatUsesIt(t *testing.T) {
	provider, snapshot := relationshipSnapshot(t)
	provider.catalogs = map[string]*nativeCatalogSnapshot{"route": snapshot}
	declared := func(source string) []string {
		var targets []string
		for _, descriptor := range provider.declaredRelationships(snapshot, source) {
			if strings.Contains(strings.ToLower(descriptor.TargetType), "nodeclass") {
				targets = append(targets, descriptor.TargetType)
			}
		}
		// A pool or a claim declares a class twice where a reference without a group may name it.
		slices.Sort(targets)
		return slices.Compact(targets)
	}
	every := []string{"k8s:eks.amazonaws.com/nodeclasses", "k8s:karpenter.azure.com/aksnodeclasses", "k8s:karpenter.k8s.aws/ec2nodeclasses", "k8s:karpenter.k8s.gcp/gcenodeclasses", "k8s:karpenter.kwok.sh/kwoknodeclasses"}
	for _, source := range []string{"k8s:/nodes", "k8s:karpenter.sh/nodeclaims", "k8s:karpenter.sh/nodepools"} {
		assert.ElementsMatch(t, every, declared(source), source)
	}
	assert.Empty(t, declared("k8s:/pods"))

	// Without Karpenter a class is named by nothing.
	provider, snapshot = snapshotOf(t, func(groupVersion string) bool { return !strings.HasPrefix(groupVersion, "karpenter.sh/") })
	for _, descriptor := range provider.declaredRelationships(snapshot, "k8s:/nodes") {
		assert.NotContains(t, strings.ToLower(descriptor.TargetType), "nodeclass")
	}
}
