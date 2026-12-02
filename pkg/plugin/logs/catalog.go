package logs

import (
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
)

// catalog is the sources of one session as the plugin has told them to the SDK, and what the plugin
// has seen of the cluster that decides which sources it tells.
type catalog struct{}

// newCatalog is the catalog of a session on resource. A Pod resource reads the pod called name; the
// other resources read the pods of the workload called name, whose UID is uid.
func newCatalog(resource, name string, uid types.UID) *catalog { return &catalog{} }

// podChanged takes in what the cluster says about one pod, and returns the events that tell the SDK
// what the catalog has become.
func (c *catalog) podChanged(typ watch.EventType, pod *corev1.Pod) []logsv2.SourceEvent { return nil }

// podsListed takes in the pods of a list, which replace every pod seen before.
func (c *catalog) podsListed(pods []corev1.Pod) []logsv2.SourceEvent { return nil }

// replicaSetChanged takes in what the cluster says about one ReplicaSet of a Deployment.
func (c *catalog) replicaSetChanged(typ watch.EventType, rs *appsv1.ReplicaSet) []logsv2.SourceEvent {
	return nil
}

// replicaSetsListed takes in the ReplicaSets of a list, which replace every one seen before.
func (c *catalog) replicaSetsListed(sets []appsv1.ReplicaSet) []logsv2.SourceEvent { return nil }

// sources is the catalog as the SDK has been told it, in the order of the IDs.
func (c *catalog) sources() []logsv2.LogSource { return nil }
