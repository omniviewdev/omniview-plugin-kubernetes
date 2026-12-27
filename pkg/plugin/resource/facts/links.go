package facts

import (
	"bytes"
	"encoding/json"
	"strconv"

	"github.com/omniview/kubernetes/pkg/pluginid"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The links of a kind are the relationships its objects hold that a path in the body cannot say: a name that is made of
// several fields (the claims of a StatefulSet), or one that is a list of subjects each in a namespace of its own (the accounts
// a binding grants). The ones a path can say are declarations (resourcers/relationships.go), because the host records a link
// only for a type that holds a recordable declaration: a type that carries links and no declaration is not recorded, and
// neither are its links.

// GrantsRelation is the relation a RoleBinding or a ClusterRoleBinding holds to each ServiceAccount it grants its role to. It is
// the plugin's own, so it is named under the ID the plugin is installed as, which the host checks (a build published under another
// ID sets it at link time: see package pluginid). The binding is the origin, and holds the link.
func GrantsRelation() string { return pluginid.ID + ".grants" }

// maxKindLinks bounds the links an object makes of one relation. An observation whose derived facts pass what the SDK admits
// (resource.MaxDerivedLinks and MaxDerivedBytes) loses all of them, its images and counts with the links, and no history or page
// shows a thousand claims of one StatefulSet.
const maxKindLinks = 256

// maxNameBytes is the longest name of an object of Kubernetes: a DNS subdomain.
const maxNameBytes = 253

// linkFunc adds the links of one object of a kind to derived. metadata is the object's own.
type linkFunc func(x *Extractor, object, metadata map[string]any, derived *resource.DerivedFacts)

// linkKind is a kind that makes links besides its controller: the relations it declares, and what makes them.
type linkKind struct {
	relations func() []string
	derive    linkFunc
	fields    []resource.FactField // object facts collected while making the links
}

// linkKinds are the kinds that declare links of their own.
var linkKinds = map[groupResource]linkKind{
	{"apps", "statefulsets"}:                             {relations: usesRelation, derive: (*Extractor).claimLinks},
	{"rbac.authorization.k8s.io", "rolebindings"}:        {relations: grantsRelation, derive: (*Extractor).grantLinks, fields: bindingFields},
	{"rbac.authorization.k8s.io", "clusterrolebindings"}: {relations: grantsRelation, derive: (*Extractor).grantLinks, fields: bindingFields},
	{"gateway.networking.k8s.io", "gateways"}:            {relations: usesRelation, derive: (*Extractor).certificateLinks},
}

func usesRelation() []string   { return []string{string(resource.RelUses)} }
func grantsRelation() []string { return []string{GrantsRelation()} }

// claimLinks links a StatefulSet to the claims its Pods use. The controller makes one claim of each template for each ordinal,
// named <template>-<StatefulSet>-<ordinal>, so the names are known from the StatefulSet alone: spec.replicas of them from
// spec.ordinals.start, one when it leaves the count out. A claim that is left behind by a smaller count is used by none.
func (x *Extractor) claimLinks(object, metadata map[string]any, derived *resource.DerivedFacts) {
	spec, _ := object["spec"].(map[string]any)
	templates, _ := spec["volumeClaimTemplates"].([]any)
	name, _ := metadata["name"].(string)
	namespace, _ := metadata["namespace"].(string)
	target, known := x.native.kinds.Lookup("", "PersistentVolumeClaim")
	if len(templates) == 0 || name == "" || namespace == "" || !known || !target.Namespaced {
		return
	}
	replicas, first := int64(defaultReplicas), int64(0)
	if value, present := spec["replicas"]; present {
		count, whole := integer(value)
		if !whole || count < 0 {
			return
		}
		replicas = count
	}
	if ordinals, _ := spec["ordinals"].(map[string]any); ordinals != nil {
		if value, present := ordinals["start"]; present {
			start, whole := integer(value)
			if !whole || start < 0 {
				return
			}
			first = start
		}
	}
	scope := []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	made := 0
	for _, value := range templates {
		template, _ := value.(map[string]any)
		templateMetadata, _ := template["metadata"].(map[string]any)
		templateName, _ := templateMetadata["name"].(string)
		if templateName == "" {
			continue
		}
		for ordinal := first; ordinal < first+replicas; ordinal++ {
			if made == maxKindLinks {
				return
			}
			claim := templateName + "-" + name + "-" + strconv.FormatInt(ordinal, 10)
			if len(claim) > maxNameBytes {
				break
			}
			derived.Links = append(derived.Links, resource.DerivedLink{
				Relation: string(resource.RelUses), Direction: resource.EdgeOutgoing,
				Target: resource.ResourceReference{Address: resource.ResourceAddress{Provider: x.provider, Authority: x.authority, Type: target.Type, Scope: scope, ID: claim}},
			})
			made++
		}
	}
}

// certificateLinks links a Gateway to the Secrets that its listeners, and its own connections to backends, name for their certificates. A reference names a Secret
// unless it says another group or kind, and one with no namespace is in the Gateway's own. A reference to another namespace is linked as it is written: whether a
// ReferenceGrant allows it is not on the Gateway.
func (x *Extractor) certificateLinks(object, metadata map[string]any, derived *resource.DerivedFacts) {
	spec, _ := object["spec"].(map[string]any)
	own, _ := metadata["namespace"].(string)
	target, known := x.native.kinds.Lookup("", "Secret")
	if own == "" || !known || !target.Namespaced {
		return
	}
	made := 0
	var seen map[[2]string]struct{}
	link := func(value any) {
		reference, _ := value.(map[string]any)
		group, _ := reference["group"].(string)
		kind, _ := reference["kind"].(string)
		name, _ := reference["name"].(string)
		namespace, _ := reference["namespace"].(string)
		if group != "" || (kind != "" && kind != "Secret") || name == "" || len(name) > maxNameBytes || made == maxKindLinks {
			return
		}
		if namespace == "" {
			namespace = own
		}
		key := [2]string{namespace, name}
		if _, duplicate := seen[key]; duplicate {
			return
		}
		if seen == nil {
			seen = make(map[[2]string]struct{}, 4)
		}
		seen[key] = struct{}{}
		made++
		derived.Links = append(derived.Links, resource.DerivedLink{
			Relation: string(resource.RelUses), Direction: resource.EdgeOutgoing,
			Target: resource.ResourceReference{Address: resource.ResourceAddress{
				Provider: x.provider, Authority: x.authority, Type: target.Type, ID: name, Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}},
			}},
		})
	}
	listeners, _ := spec["listeners"].([]any)
	for _, value := range listeners {
		listener, _ := value.(map[string]any)
		tls, _ := listener["tls"].(map[string]any)
		references, _ := tls["certificateRefs"].([]any)
		for _, reference := range references {
			link(reference)
		}
	}
	// The certificate a Gateway presents to its backends: `spec.tls.backend` since Gateway API 1.4, `spec.backendTLS` before it.
	tls, _ := spec["tls"].(map[string]any)
	backend, _ := tls["backend"].(map[string]any)
	link(backend["clientCertificateRef"])
	backend, _ = spec["backendTLS"].(map[string]any)
	link(backend["clientCertificateRef"])
}

// History drops a fact entirely if its encoded JSON exceeds 1 KiB. Keep a
// prefix of the binding's subjects, independently of the links we emit.
const maxSubjectBytes = 1024

// Charge the quotes and the item's comma or closing bracket. Plain ASCII
// names need no encoding. Otherwise match the host's non-HTML JSON encoder.
func subjectBytes(text string) int {
	for i := range len(text) {
		c := text[i]
		if c < ' ' || c == '"' || c == '\\' || c >= 0x80 {
			var buf bytes.Buffer
			enc := json.NewEncoder(&buf)
			enc.SetEscapeHTML(false)
			_ = enc.Encode(text) // A string always encodes. The newline pays for the separator.
			return buf.Len()
		}
	}
	return len(text) + 3
}

// grantLinks collects a binding's subjects even when this connection cannot serve
// ServiceAccounts. Only ServiceAccounts are link targets, and one without a
// namespace is in the RoleBinding's own namespace, as the authorizer reads it.
// The list of subjects and the links have independent bounds.
func (x *Extractor) grantLinks(object, metadata map[string]any, derived *resource.DerivedFacts) {
	subjects, _ := object["subjects"].([]any)
	bindingNamespace, _ := metadata["namespace"].(string)
	target, known := x.native.kinds.Lookup("", "ServiceAccount")
	names := make([]string, 0, min(len(subjects), resource.MaxFactListItems))
	remaining := maxSubjectBytes - 1 // opening bracket; charge each item its comma or closing bracket
	linkAccounts := known && target.Namespaced
	var seen map[[2]string]struct{}
	named := 0 // every entry of the binding's subjects, whatever the fact kept: an entry the fact cannot say is missing from it, and so is a cut
	for _, value := range subjects {
		named++
		subject, _ := value.(map[string]any)
		kind, _ := subject["kind"].(string)
		name, _ := subject["name"].(string)
		namespace, _ := subject["namespace"].(string)
		if kind == "" || name == "" {
			continue
		}
		if !linkAccounts && (remaining == 0 || len(names) == resource.MaxFactListItems) {
			continue // only counted: nothing more to keep or to link
		}
		if kind == "ServiceAccount" && namespace == "" {
			namespace = bindingNamespace
		}
		if remaining > 0 && len(names) < resource.MaxFactListItems && len(kind)+len(namespace)+len(name)+2 <= resource.MaxFactTextBytes {
			text := kind + "/" + namespace + "/" + name
			if size := subjectBytes(text); size > remaining {
				remaining = 0
			} else {
				remaining -= size
				names = append(names, text)
			}
		}
		if !linkAccounts || kind != "ServiceAccount" || namespace == "" || len(name) > maxNameBytes {
			continue
		}
		key := [2]string{namespace, name}
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		if seen == nil {
			seen = make(map[[2]string]struct{}, min(len(subjects), maxKindLinks))
		}
		seen[key] = struct{}{}
		derived.Links = append(derived.Links, resource.DerivedLink{
			Relation: GrantsRelation(), Direction: resource.EdgeOutgoing,
			Target: resource.ResourceReference{Address: resource.ResourceAddress{
				Provider: x.provider, Authority: x.authority, Type: target.Type, ID: name, Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}},
			}},
		})
		linkAccounts = len(seen) < maxKindLinks
	}
	derived.Facts[Subjects] = resource.StringsFact(names)
	// The one word of completeness: a UI trusts this flag and never the length of the list or its encoding.
	derived.Facts[SubjectCount] = resource.NumberFact(float64(named))
	derived.Facts[SubjectsCut] = resource.BoolFact(len(names) < named)
}
