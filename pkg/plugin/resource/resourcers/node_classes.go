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
	// How many of the classes a cluster serves are of each kind.
	kinds := map[string]int{}
	for _, class := range classes {
		kinds[class.Kind]++
	}
	// A dot is the path's own sign.
	escaped := strings.NewReplacer(".", `\.`)
	out := make([]resource.RelationshipDescriptor, 0, 2*len(classes))
	for _, class := range classes {
		if source == "k8s:/nodes" {
			out = append(out, usesCluster(class.Type, "uses", "metadata.labels."+escaped.Replace(class.Group+"/"+strings.ToLower(class.Kind))))
			continue
		}
		reference := "spec.nodeClassRef"
		if source == "k8s:karpenter.sh/nodepools" {
			reference = "spec.template.spec.nodeClassRef"
		}
		out = append(out, usesCluster(class.Type, "uses", whenGroupKind(reference, class.Group, class.Kind)))
		// A v1beta1 reference names no group. Where one served class has its kind, that is the class.
		if kinds[class.Kind] == 1 {
			out = append(out, usesCluster(class.Type, "uses", `[`+reference+`]|#(group==~null)#|#(kind=="`+class.Kind+`").name`))
		}
	}
	return out
}

// whenGroupKind is [whenKind] of a reference that names a group too: two clouds may call their classes alike.
func whenGroupKind(reference, group, kind string) string {
	return `[` + reference + `]|#(group=="` + group + `")#|#(kind=="` + kind + `").name`
}
