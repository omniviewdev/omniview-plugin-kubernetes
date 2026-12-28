package facts

import (
	"slices"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Times far from any clock a test runs at: one long past, one not yet reached.
const longAgo, justNow = "2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z"

func leavingObject(deleted string, rest map[string]any) *unstructured.Unstructured {
	object := map[string]any{"metadata": map[string]any{"name": "n", "uid": "u", "deletionTimestamp": deleted}}
	for key, value := range rest {
		object[key] = value
	}
	return &unstructured.Unstructured{Object: object}
}

func stateOf(t *testing.T, group, resourceName, kind string, object *unstructured.Unstructured) (word, role string) {
	t.Helper()
	facts := derive(t, group, resourceName, kind, object).Facts
	if said := facts[Status].String; said != nil {
		word = *said
	}
	if said := facts[StatusRole].String; said != nil {
		role = *said
	}
	return word, role
}

func TestAnObjectBeingDeletedSaysDeletingWhateverItsReportSays(t *testing.T) {
	ready := map[string]any{"spec": map[string]any{}, "status": map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "True"}, map[string]any{"type": "Complete", "status": "True"}}}}
	for _, kind := range []struct{ group, resource, kind string }{
		{"", "nodes", "Node"}, {"batch", "jobs", "Job"}, {"", "configmaps", "ConfigMap"}, {"networking.k8s.io", "ingresses", "Ingress"},
	} {
		word, role := stateOf(t, kind.group, kind.resource, kind.kind, leavingObject(justNow, ready))
		assert.Equal(t, "Deleting progress", word+" "+role, kind.resource)
		word, role = stateOf(t, kind.group, kind.resource, kind.kind, leavingObject(longAgo, ready))
		assert.Equal(t, "Deleting attention", word+" "+role, kind.resource)
		assert.True(t, declares(Fields(kind.group, kind.resource), Status), kind.resource)
		assert.True(t, declares(Fields(kind.group, kind.resource), StatusRole), kind.resource)
	}
}

func TestAPodAndAClaimKeepTheirOwnWordForDeletion(t *testing.T) {
	word, _ := stateOf(t, "", "pods", "Pod", leavingObject(longAgo, map[string]any{"spec": map[string]any{}, "status": map[string]any{"phase": "Running"}}))
	assert.Equal(t, "Terminating", word)
	for _, resourceName := range []string{"namespaces", "persistentvolumes", "persistentvolumeclaims"} {
		word, _ = stateOf(t, "", resourceName, "Kind", leavingObject(longAgo, nil))
		assert.Equal(t, "Terminating", word, resourceName)
	}
}

func TestTheHealthOfADeploymentBeingDeletedIsNotTheHealthItReports(t *testing.T) {
	word, role, ok := StatusOf("apps", "deployments", leavingObject(justNow, map[string]any{"spec": map[string]any{"replicas": int64(1)}, "status": map[string]any{"readyReplicas": int64(1), "availableReplicas": int64(1), "updatedReplicas": int64(1)}}).Object)

	assert.True(t, ok)
	assert.Equal(t, "Deleting progress", word+" "+role)
}

func TestTheWordForDeletionKeepsTheFailureTheReportSays(t *testing.T) {
	broken := map[string]any{"status": map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False"}}}}
	for _, deleted := range []string{justNow, longAgo} {
		word, role := stateOf(t, "", "nodes", "Node", leavingObject(deleted, broken))
		assert.Equal(t, "Deleting error", word+" "+role)
	}
}

func declares(fields []resource.FactField, name string) bool {
	return slices.ContainsFunc(fields, func(field resource.FactField) bool { return field.Name == name })
}

// A cluster can serve thousands of custom resources: they declare no state field, and the host says the word on its pages.
func TestACustomResourceDeclaresNoStateForItsDeletion(t *testing.T) {
	assert.False(t, declares(Fields("karpenter.sh", "nodeclaims"), Status))
	word, _ := stateOf(t, "karpenter.sh", "nodeclaims", "NodeClaim", leavingObject(longAgo, nil))
	assert.Empty(t, word)
}
