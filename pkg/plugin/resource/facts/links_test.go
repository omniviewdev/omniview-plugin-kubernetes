package facts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/pluginid"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

const rbac = "rbac.authorization.k8s.io"

func linkTo(relation, typ, namespace, name string) resource.DerivedLink {
	return resource.DerivedLink{
		Relation: relation, Direction: resource.EdgeOutgoing,
		Target: resource.ResourceReference{Address: resource.ResourceAddress{
			Provider: "kubernetes", Authority: "cluster", Type: typ, ID: name, Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}},
		}},
	}
}

func accountLink(namespace, name string) resource.DerivedLink {
	return linkTo("kubernetes.grants", "k8s:/serviceaccounts", namespace, name)
}

func claimLink(namespace, name string) resource.DerivedLink {
	return linkTo("uses", "k8s:/persistentvolumeclaims", namespace, name)
}

func subject(kind, name, namespace string) map[string]any {
	s := map[string]any{"kind": kind, "name": name}
	if namespace != "" {
		s["namespace"] = namespace
	}
	return s
}

func binding(kind string, namespace string, subjects ...any) map[string]any {
	metadata := map[string]any{"name": "binding"}
	if namespace != "" {
		metadata["namespace"] = namespace
	}
	return map[string]any{
		"apiVersion": "rbac.authorization.k8s.io/v1", "kind": kind, "metadata": metadata,
		"roleRef": map[string]any{"kind": "ClusterRole", "name": "edit"}, "subjects": subjects,
	}
}

// A binding holds a link to each ServiceAccount among its subjects, in the namespace the subject names: a RoleBinding's own when it names none, as the
// authorizer reads it. A user, a group, a subject with no name and one that repeats an account are no link.
func TestABindingGrantsEachServiceAccountItNamesAndNoOtherSubject(t *testing.T) {
	roleBinding := object(t, binding("RoleBinding", "shop",
		subject("ServiceAccount", "builder", ""), subject("ServiceAccount", "deployer", "ci"), subject("ServiceAccount", "builder", "shop"),
		subject("User", "jane", ""), subject("Group", "system:masters", ""), subject("ServiceAccount", "", "shop")))
	got := derive(t, rbac, "rolebindings", "RoleBinding", roleBinding).Links
	if want := []resource.DerivedLink{accountLink("shop", "builder"), accountLink("ci", "deployer")}; !reflect.DeepEqual(got, want) {
		t.Fatalf("a RoleBinding links %+v, want %+v", got, want)
	}

	// A ClusterRoleBinding has no namespace of its own to default to: an account that names none is no object.
	clusterBinding := object(t, binding("ClusterRoleBinding", "", subject("ServiceAccount", "root", "kube-system"), subject("ServiceAccount", "orphan", "")))
	got = derive(t, rbac, "clusterrolebindings", "ClusterRoleBinding", clusterBinding).Links
	if want := []resource.DerivedLink{accountLink("kube-system", "root")}; !reflect.DeepEqual(got, want) {
		t.Fatalf("a ClusterRoleBinding links %+v, want %+v", got, want)
	}

	if links := derive(t, rbac, "rolebindings", "RoleBinding", object(t, binding("RoleBinding", "shop"))).Links; links != nil {
		t.Fatalf("a binding with no subject links %+v", links)
	}
}

// A Gateway holds a link to each Secret its listeners and its connections to backends name for a certificate, once: in the namespace the reference says, else the
// Gateway's own. A reference to a kind that is not a Secret, or with no name, is no link.
func TestAGatewayUsesEachSecretItNamesForACertificate(t *testing.T) {
	refs := func(list ...any) map[string]any {
		return map[string]any{"tls": map[string]any{"certificateRefs": list}}
	}
	gateway := object(t, map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1", "kind": "Gateway", "metadata": map[string]any{"name": "edge", "namespace": "shop"},
		"spec": map[string]any{
			"gatewayClassName": "lb",
			"listeners": []any{
				refs(map[string]any{"name": "web-tls"}, map[string]any{"name": "shared", "namespace": "certs", "kind": "Secret", "group": ""}),
				refs(map[string]any{"name": "web-tls", "namespace": "shop"}, map[string]any{"name": "store", "kind": "Vault", "group": "example.io"}, map[string]any{}),
				map[string]any{"name": "http"},
			},
			"tls":        map[string]any{"backend": map[string]any{"clientCertificateRef": map[string]any{"name": "client"}}},
			"backendTLS": map[string]any{"clientCertificateRef": map[string]any{"name": "older"}},
		},
	})
	got := derive(t, "gateway.networking.k8s.io", "gateways", "Gateway", gateway).Links
	secret := func(namespace, name string) resource.DerivedLink {
		return linkTo("uses", "k8s:/secrets", namespace, name)
	}
	want := []resource.DerivedLink{secret("shop", "web-tls"), secret("certs", "shared"), secret("shop", "client"), secret("shop", "older")}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("a Gateway links %+v, want %+v", got, want)
	}
}

func TestBindingSubjectsDoNotDependOnLinks(t *testing.T) {
	for _, tc := range []struct {
		kind, resource, namespace, account string
	}{
		{"RoleBinding", "rolebindings", "shop", ""},
		{"ClusterRoleBinding", "clusterrolebindings", "", "shop"},
	} {
		obj := object(t, binding(tc.kind, tc.namespace,
			subject("Group", "developers", ""), subject("User", "jane", ""), subject("ServiceAccount", "builder", tc.account)))
		want := []string{"Group//developers", "User//jane", "ServiceAccount/shop/builder"}
		withLinks := derive(t, rbac, tc.resource, tc.kind, obj)
		withoutLinks := resource.Derive(NewNative(rbac, tc.resource, tc.kind, NewKinds(0)).For("kubernetes", "cluster"), obj)
		for _, got := range []*resource.DerivedFacts{withLinks, withoutLinks} {
			if !slices.Equal(got.Facts[Subjects].Strings, want) {
				t.Errorf("%s subjects = %v, want %v", tc.kind, got.Facts[Subjects].Strings, want)
			}
		}
	}
}

func TestBindingSubjectsFitRecordedJSON(t *testing.T) {
	size := func(names []string) int {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(names); err != nil {
			t.Fatal(err)
		}
		return buf.Len() - 1
	}
	for _, prefix := range []string{"developer", `user"<&`, strings.Repeat("<", 200), "é\u2028name"} {
		var list []any
		for i := range resource.MaxFactListItems {
			list = append(list, subject("User", fmt.Sprintf("%s%02d", prefix, i), ""))
		}
		list = append(list, subject("ServiceAccount", "builder", "shop"))
		got := derive(t, rbac, "rolebindings", "RoleBinding", object(t, binding("RoleBinding", "shop", list...)))
		names := got.Facts[Subjects].Strings
		if n := size(names); n > 1024 || len(names) == 0 {
			t.Fatalf("history cannot retain the subjects: %d bytes", n)
		}
		next := append(names, fmt.Sprintf("User//%s%02d", prefix, len(names)))
		if size(next) <= 1024 || !reflect.DeepEqual(got.Links, []resource.DerivedLink{accountLink("shop", "builder")}) {
			t.Fatalf("expected the longest fitting prefix and the later grant, got %v", got)
		}
	}
}

// The flag is the one word of completeness: it is set whenever a named subject is missing from the fact, whatever dropped it, and the count is the original one.
func TestBindingSubjectsSayWhenTheyAreCut(t *testing.T) {
	cutOf := func(list ...any) (bool, float64, int) {
		facts := derive(t, rbac, "rolebindings", "RoleBinding", object(t, binding("RoleBinding", "shop", list...))).Facts
		cut, ok := factBool(t, facts, SubjectsCut)
		if !ok {
			t.Fatal("a binding states whether its subjects are cut")
		}
		count, ok := factNumber(t, facts, SubjectCount)
		if !ok {
			t.Fatal("a binding states how many subjects it holds")
		}
		return cut, count, len(facts[Subjects].Strings)
	}
	many := make([]any, 0, resource.MaxFactListItems+3)
	for i := range resource.MaxFactListItems + 3 {
		many = append(many, subject("User", fmt.Sprintf("u%d", i), ""))
	}
	for _, tc := range []struct {
		name  string
		list  []any
		cut   bool
		count float64
		kept  int
	}{
		{"none", nil, false, 0, 0},
		{"whole", []any{subject("User", "ada", ""), subject("Group", "devs", "")}, false, 2, 2},
		// An entry the fact cannot say (no kind, no name, not an object) is a subject that is missing from it: counted, and cut.
		{"unnamed subjects are counted and cut", []any{subject("User", "", ""), subject("", "x", ""), subject("User", "ada", "")}, true, 3, 1},
		{"an entry that is no object is counted and cut", []any{"garbage", subject("User", "ada", "")}, true, 2, 1},
		{"more than the list holds", many, true, resource.MaxFactListItems + 3, resource.MaxFactListItems},
		{"one text over the bound is skipped and the rest kept", []any{subject("User", strings.Repeat("a", resource.MaxFactTextBytes), ""), subject("User", "ada", "")}, true, 2, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if cut, count, kept := cutOf(tc.list...); cut != tc.cut || count != tc.count || kept != tc.kept {
				t.Errorf("cut = %t, count = %v, kept = %d; want %t, %v, %d", cut, count, kept, tc.cut, tc.count, tc.kept)
			}
		})
	}

	// Subjects that overrun the recorded size are dropped for size, and say so.
	var heavy []any
	for i := range 9 {
		heavy = append(heavy, subject("User", strings.Repeat("x", 120)+fmt.Sprint(i), ""))
	}
	if cut, count, kept := cutOf(heavy...); !cut || count != 9 || kept >= 9 {
		t.Errorf("size cut: cut = %t, count = %v, kept = %d", cut, count, kept)
	}
}

func TestSubjectBoundDoesNotCutGrants(t *testing.T) {
	list := []any{subject("User", strings.Repeat("a", resource.MaxFactTextBytes), "")}
	want := make([]string, resource.MaxFactListItems)
	for i := range want {
		name := fmt.Sprintf("u%d", i)
		list = append(list, subject("User", name, ""))
		want[i] = "User//" + name
	}
	list = append(list, subject("ServiceAccount", "builder", "shop"))
	got := derive(t, rbac, "rolebindings", "RoleBinding", object(t, binding("RoleBinding", "shop", list...)))
	if !slices.Equal(got.Facts[Subjects].Strings, want) || !reflect.DeepEqual(got.Links, []resource.DerivedLink{accountLink("shop", "builder")}) {
		t.Fatalf("subjects = %v, links = %+v", got.Facts[Subjects].Strings, got.Links)
	}
}

func statefulSet(spec map[string]any) map[string]any {
	return map[string]any{"apiVersion": "apps/v1", "kind": "StatefulSet", "metadata": map[string]any{"name": "db", "namespace": "shop", "uid": "sts-uid"}, "spec": spec}
}

func templates(names ...string) []any {
	list := make([]any, 0, len(names))
	for _, name := range names {
		list = append(list, map[string]any{"metadata": map[string]any{"name": name}})
	}
	return list
}

// The controller makes a claim of each template for each ordinal, named from the template, the StatefulSet and the ordinal, so a StatefulSet uses the claims its
// spec says it will have, from the first ordinal for as many replicas as it has, whether or not a Pod exists yet.
func TestAStatefulSetUsesTheClaimsItsTemplatesMakeForEachOrdinal(t *testing.T) {
	for name, tc := range map[string]struct {
		spec map[string]any
		want []resource.DerivedLink
	}{
		"each template for each replica": {
			map[string]any{"replicas": int64(2), "volumeClaimTemplates": templates("data", "logs")},
			[]resource.DerivedLink{claimLink("shop", "data-db-0"), claimLink("shop", "data-db-1"), claimLink("shop", "logs-db-0"), claimLink("shop", "logs-db-1")},
		},
		"one replica when the count is left out": {
			map[string]any{"volumeClaimTemplates": templates("data")}, []resource.DerivedLink{claimLink("shop", "data-db-0")},
		},
		"from the first ordinal of the spec": {
			map[string]any{"replicas": int64(2), "ordinals": map[string]any{"start": int64(5)}, "volumeClaimTemplates": templates("data")},
			[]resource.DerivedLink{claimLink("shop", "data-db-5"), claimLink("shop", "data-db-6")},
		},
		"none when it is scaled to zero":            {map[string]any{"replicas": int64(0), "volumeClaimTemplates": templates("data")}, nil},
		"none when it has no template":              {map[string]any{"replicas": int64(3)}, nil},
		"none for a template with no name":          {map[string]any{"volumeClaimTemplates": templates("")}, nil},
		"none when the count is not a whole number": {map[string]any{"replicas": "three", "volumeClaimTemplates": templates("data")}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			got := derive(t, "apps", "statefulsets", "StatefulSet", object(t, statefulSet(tc.spec))).Links
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("links = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// An object of thousands of links must not push its derived facts past what the SDK admits, which would drop its other facts with its links.
func TestAnObjectOfManyLinksMakesAtMostTheBoundAndKeepsItsFacts(t *testing.T) {
	subjects := make([]any, 0, 2*maxKindLinks)
	for i := range 2 * maxKindLinks {
		subjects = append(subjects, subject("ServiceAccount", fmt.Sprintf("sa-%d", i), "ci"))
	}
	for name, big := range map[string]struct {
		group, resource, kind string
		fields                map[string]any
	}{
		"a StatefulSet": {"apps", "statefulsets", "StatefulSet", statefulSet(map[string]any{"replicas": int64(100000), "volumeClaimTemplates": templates("data", "logs")})},
		"a binding":     {rbac, "clusterrolebindings", "ClusterRoleBinding", binding("ClusterRoleBinding", "", subjects...)},
	} {
		derived := derive(t, big.group, big.resource, big.kind, object(t, big.fields))
		if len(derived.Links) != maxKindLinks {
			t.Errorf("%s makes %d links, want the bound %d", name, len(derived.Links), maxKindLinks)
		}
		if derived.Facts[Kind].String == nil || *derived.Facts[Kind].String != big.kind {
			t.Errorf("%s keeps the facts %+v", name, derived.Facts)
		}
	}
}

// A connection that serves no ServiceAccount or no claim has no type to link to: nothing is linked and nothing is guessed.
func TestAKindTheConnectionDoesNotServeIsNoLinkTarget(t *testing.T) {
	bare := NewKinds(1)
	for _, tc := range []struct {
		group, name, kind string
		fields            map[string]any
	}{
		{"apps", "statefulsets", "StatefulSet", statefulSet(map[string]any{"volumeClaimTemplates": templates("data")})},
		{rbac, "rolebindings", "RoleBinding", binding("RoleBinding", "shop", subject("ServiceAccount", "builder", "shop"))},
	} {
		derived := resource.Derive[*unstructured.Unstructured](NewNative(tc.group, tc.name, tc.kind, bare).For("kubernetes", "cluster"), object(t, tc.fields))
		if derived != nil && derived.Links != nil {
			t.Errorf("%s links %+v with no type to link to", tc.kind, derived.Links)
		}
	}
}

// What each kind may link is declared in its type, and the links it makes are within it: the SDK drops all the derived facts of an observation whose link relation its
// type does not declare. A relation of the plugin's own is one the SDK takes, and the host takes under the ID of the plugin.
func TestEveryKindDeclaresTheRelationsItsLinksUse(t *testing.T) {
	for _, tc := range []struct {
		group, name string
		want        []string
	}{
		{"", "pods", []string{"owns"}},
		{"example.test", "widgets", []string{"owns"}},
		{"apps", "statefulsets", []string{"owns", "uses"}},
		{rbac, "rolebindings", []string{"kubernetes.grants", "owns"}},
		{rbac, "clusterrolebindings", []string{"kubernetes.grants", "owns"}},
	} {
		got := Links(tc.group, tc.name)
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s/%s declares %v, want %v", tc.group, tc.name, got, tc.want)
		}
		if len(got) > resource.MaxLinkRelations {
			t.Errorf("%s/%s declares %d relations", tc.group, tc.name, len(got))
		}
		for _, relation := range got {
			if !resource.RelationshipType(relation).Valid() {
				t.Errorf("%s/%s declares %q, which is not a relation of the vocabulary", tc.group, tc.name, relation)
			}
		}
	}
	changed := Links("", "pods")
	changed[0] = "changed"
	if got := Links("", "pods"); !slices.Equal(got, []string{"owns"}) {
		t.Fatalf("a caller that changes what Links returns changed what it returns next: %v", got)
	}
}

// The host takes a relation of a plugin's own only under the ID the plugin is installed as, which a build published under another ID sets at link time.
func TestTheGrantsRelationIsNamedUnderTheIDThePluginIsInstalledAs(t *testing.T) {
	if got := GrantsRelation(); got != "kubernetes.grants" {
		t.Fatalf("GrantsRelation = %q", got)
	}
	installed := pluginid.ID
	t.Cleanup(func() { pluginid.ID = installed })
	pluginid.ID = "acme-kube"
	if got := GrantsRelation(); got != "acme-kube.grants" || !resource.RelationshipType(got).Valid() {
		t.Fatalf("GrantsRelation under another ID = %q", got)
	}
	if got := Links(rbac, "rolebindings"); !slices.Contains(got, "acme-kube.grants") {
		t.Fatalf("the type declares %v", got)
	}
}
