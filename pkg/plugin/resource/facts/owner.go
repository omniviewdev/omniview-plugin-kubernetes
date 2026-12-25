package facts

import (
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The ReplicaSets of a Deployment and of an Argo Rollout are named for it and for the hash of the Pod template, which their Pods carry in a label of the
// controller's: the name above them is read from the Pod alone.
var templateHashes = [...]struct{ label, kind string }{
	{label: "pod-template-hash", kind: "Deployment"},
	{label: "rollouts-pod-template-hash", kind: "Rollout"},
}

// The kinds that own nearly every Pod are shared between observations, as the status words are.
var ownerKinds = func() map[string]resource.FactValue {
	kinds := make(map[string]resource.FactValue)
	for _, kind := range []string{"Deployment", "Rollout", "ReplicaSet", "StatefulSet", "DaemonSet", "Job"} {
		kinds[kind] = resource.StringFact(kind)
	}
	return kinds
}()

// podOwner names what a Pod is of: its controller, or the workload above a ReplicaSet where the Pod's own data tells it.
func podOwner(metadata map[string]any, facts map[string]resource.FactValue) {
	owners, _ := metadata["ownerReferences"].([]any)
	for _, value := range owners {
		owner, _ := value.(map[string]any)
		if owner["controller"] != true {
			continue
		}
		kind, _ := owner["kind"].(string)
		name, _ := owner["name"].(string)
		if kind == "ReplicaSet" {
			labels, _ := metadata["labels"].(map[string]any)
			for _, hashed := range templateHashes {
				hash, _ := labels[hashed.label].(string)
				if above, found := strings.CutSuffix(name, "-"+hash); found && hash != "" && above != "" {
					kind, name = hashed.kind, above
					break
				}
			}
		}
		if kind != "" && name != "" && len(kind) <= resource.MaxFactTextBytes && len(name) <= resource.MaxFactTextBytes {
			shared, known := ownerKinds[kind]
			if !known {
				shared = resource.StringFact(kind)
			}
			facts[OwnerKind], facts[OwnerName] = shared, resource.StringFact(name)
		}
		return
	}
}
