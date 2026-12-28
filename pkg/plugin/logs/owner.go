package logs

import "k8s.io/apimachinery/pkg/types"

// Workload is a resource that controls pods, as the ownership of a pod is decided. It is the one rule of which pods are
// a workload's, for its logs and for what is totalled of it.
type Workload struct {
	// Resource is the key of the workload's resource, and Name and UID are the workload's.
	Resource, Name string
	UID            types.UID
	// ReplicaSets are those that a Deployment controls, or the Jobs that a CronJob controls: what a pod of either is
	// controlled by. ByName is true where the ReplicaSets cannot be listed: a pod of a Deployment is then told by the
	// name of its ReplicaSet.
	ReplicaSets map[types.UID]bool
	ByName      bool
}

// Owns says whether a pod is the workload's: a pod whose controller is controller, whose ReplicaSet, where its
// controller is one, is called replicaSet, and whose pod-template-hash is hash.
func (w Workload) Owns(controller types.UID, replicaSet, hash string) bool {
	if w.Resource == resourceDeployments {
		if w.ByName {
			return hash != "" && replicaSet == w.Name+"-"+hash
		}
		_, owned := w.ReplicaSets[controller]
		return owned
	}
	if w.Resource == resourceCronJobs {
		_, owned := w.ReplicaSets[controller]
		return owned
	}
	return controller != "" && controller == w.UID
}
