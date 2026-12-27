package facts

import (
	"slices"
	"strings"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// An object that was asked to go stays until its finalizers, its drain or its grace time let it, and what its report says meanwhile ("Ready") is of an object that is leaving. So every kind that says no word of its own
// for this says Deleting over its state. The pages of the UI say it by the same rule (ui/src/kinds/leaving.ts).

// deletingWord is the word, and stuckLeaving how long an object may take to go before it is a warning: what the check of a Pod that does not go away gives (checks/workloads.yaml, pod.stuck-terminating).
const (
	deletingWord = "Deleting"
	stuckLeaving = 5 * time.Minute
)

// ownDeletion are the kinds that say Terminating of their own.
var ownDeletion = map[groupResource]bool{pods: true, {"", "namespaces"}: true, {"", "persistentvolumes"}: true, {"", "persistentvolumeclaims"}: true}

var (
	deleting    = resource.FactValue{String: new(deletingWord)}
	leavingRole = resource.FactValue{String: new("info")}
	stuckRole   = resource.FactValue{String: new("attention")}
)

// hasWord reports a kind whose report gives a state word.
func hasWord(key groupResource) bool {
	return slices.ContainsFunc(statusKinds[key].fields, func(field resource.FactField) bool { return field.Name == Status })
}

// builtin reports a group of Kubernetes itself, whose name has no dot or ends in k8s.io. A custom resource says no state in the graph and in what is kept, and declares no field for one: a cluster can serve thousands
// of them, and the catalog has no room for two more fields of each. The host says the word on its pages.
func builtin(group string) bool {
	return !strings.Contains(group, ".") || strings.HasSuffix(group, ".k8s.io")
}

// leaving puts Deleting over the state of an object that is being deleted.
func leaving(metadata map[string]any, facts map[string]resource.FactValue) {
	asked, ok := metadata["deletionTimestamp"].(string)
	if !ok {
		return
	}
	facts[Status], facts[StatusRole] = deleting, leavingRole
	if since, ok := timestamp(asked); ok && time.Since(time.UnixMilli(since)) > stuckLeaving {
		facts[StatusRole] = stuckRole
	}
}
