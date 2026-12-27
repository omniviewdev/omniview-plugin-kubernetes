package resourcers

import (
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// A node class is what a Karpenter NodePool's nodeClassRef names, by its group and kind: each cloud has its own (EC2NodeClass, EKS Auto Mode's NodeClass, AKSNodeClass, GCENodeClass), and so does a provider nobody listed here. So what uses
// a class is declared from the classes a cluster serves, not by hand.

// NodeClass is a kind of node class that a cluster serves: the token of its catalog type, its group and its kind.
type NodeClass struct{ Type, Group, Kind string }

// NodeClassSources are the types that use a node class.
var NodeClassSources = map[string]struct{}{"k8s:/nodes": {}, "k8s:karpenter.sh/nodeclaims": {}, "k8s:karpenter.sh/nodepools": {}}

// NodeClassRelationships are what a type declares of the classes: a NodePool and a NodeClaim use the one their nodeClassRef names, and a Node the one in the label that Karpenter writes, `<group>/<kind in lower case>`.
func NodeClassRelationships(source string, classes []NodeClass) []resource.RelationshipDescriptor {
	if _, uses := NodeClassSources[source]; !uses {
		return nil
	}
	// A dot is the path's own sign.
	escaped := strings.NewReplacer(".", `\.`)
	out := make([]resource.RelationshipDescriptor, 0, len(classes))
	for _, class := range classes {
		var path string
		switch source {
		case "k8s:/nodes":
			path = "metadata.labels." + escaped.Replace(class.Group+"/"+strings.ToLower(class.Kind))
		case "k8s:karpenter.sh/nodeclaims":
			path = whenGroupKind("spec.nodeClassRef", class.Group, class.Kind)
		default:
			path = whenGroupKind("spec.template.spec.nodeClassRef", class.Group, class.Kind)
		}
		out = append(out, usesCluster(class.Type, "uses", path))
	}
	return out
}

// whenGroupKind is [whenKind] of a reference that names a group too: two clouds may call their classes alike.
func whenGroupKind(reference, group, kind string) string {
	return `[` + reference + `]|#(group=="` + group + `")#|#(kind=="` + kind + `").name`
}
