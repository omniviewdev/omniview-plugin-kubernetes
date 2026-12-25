package facts

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// A Pod names what it is of at the top that its own data tells, so that the Pods of one Deployment can be put together: not the ReplicaSet between them.
func TestAPodNamesItsTopOwner(t *testing.T) {
	extractor := NewNative("", "pods", "Pod", NewKinds(0)).For("kubernetes", "cluster")
	for _, tc := range []struct {
		name, kind, owner  string
		labels             map[string]any
		wantKind, wantName string
	}{
		{name: "of a Deployment", kind: "ReplicaSet", owner: "web-68cf98589c", labels: map[string]any{"pod-template-hash": "68cf98589c"}, wantKind: "Deployment", wantName: "web"},
		{name: "of a Rollout", kind: "ReplicaSet", owner: "api-7d4b9", labels: map[string]any{"rollouts-pod-template-hash": "7d4b9"}, wantKind: "Rollout", wantName: "api"},
		{name: "of a ReplicaSet of its own", kind: "ReplicaSet", owner: "lone", wantKind: "ReplicaSet", wantName: "lone"},
		{name: "a hash that the name does not end in", kind: "ReplicaSet", owner: "web", labels: map[string]any{"pod-template-hash": "68cf98589c"}, wantKind: "ReplicaSet", wantName: "web"},
		{name: "of a StatefulSet", kind: "StatefulSet", owner: "db", wantKind: "StatefulSet", wantName: "db"},
		{name: "of no one"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			metadata := map[string]any{"name": "p", "labels": tc.labels}
			if tc.kind != "" {
				metadata["ownerReferences"] = []any{map[string]any{"apiVersion": "apps/v1", "kind": tc.kind, "name": tc.owner, "uid": "u", "controller": true}}
			}
			derived := resource.Derive[*unstructured.Unstructured](extractor, &unstructured.Unstructured{Object: map[string]any{"metadata": metadata}})
			kind, named := derived.Facts["ownerKind"]
			assert.Equal(t, tc.wantKind != "", named)
			if named {
				assert.Equal(t, resource.StringFact(tc.wantKind), kind)
				assert.Equal(t, resource.StringFact(tc.wantName), derived.Facts["ownerName"])
			}
		})
	}
}
