package facts

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// A Pod with a problem names what it is of at the top that its own data tells, so that the Pods of one Deployment can be put together: not the ReplicaSet between them.
func TestAPodWithAProblemNamesItsTopOwner(t *testing.T) {
	extractor := NewNative("", "pods", "Pod", NewKinds(0)).For("kubernetes", "cluster")
	for _, tc := range []struct {
		name, kind, owner  string
		created            string
		labels             map[string]any
		wantKind, wantName string
	}{
		{name: "of a Deployment", kind: "ReplicaSet", owner: "web-68cf98589c", labels: map[string]any{"pod-template-hash": "68cf98589c"}, wantKind: "Deployment", wantName: "web"},
		{name: "of a Rollout", kind: "ReplicaSet", owner: "api-7d4b9", labels: map[string]any{"rollouts-pod-template-hash": "7d4b9"}, wantKind: "Rollout", wantName: "api"},
		{name: "of a ReplicaSet of its own", kind: "ReplicaSet", owner: "lone", wantKind: "ReplicaSet", wantName: "lone"},
		{name: "a hash that the name does not end in", kind: "ReplicaSet", owner: "web", labels: map[string]any{"pod-template-hash": "68cf98589c"}, wantKind: "ReplicaSet", wantName: "web"},
		{name: "of a StatefulSet", kind: "StatefulSet", owner: "db", wantKind: "StatefulSet", wantName: "db"},
		// A CronJob's Job is named for it and for the minute it was due, which is when its Pods are made, or a little before.
		{name: "of a CronJob", kind: "Job", owner: "tick-29969961", created: "2026-12-25T11:21:30Z", wantKind: "CronJob", wantName: "tick"},
		{name: "of a Job of its own with a number", kind: "Job", owner: "load-12345678", created: "2026-12-25T11:21:30Z", wantKind: "Job", wantName: "load-12345678"},
		{name: "of a Job", kind: "Job", owner: "migrate", created: "2026-12-25T11:21:30Z", wantKind: "Job", wantName: "migrate"},
		{name: "of no one"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			metadata := map[string]any{"name": "p", "labels": tc.labels, "creationTimestamp": tc.created}
			if tc.kind != "" {
				metadata["ownerReferences"] = []any{map[string]any{"apiVersion": "apps/v1", "kind": tc.kind, "name": tc.owner, "uid": "u", "controller": true}}
			}
			stopped := map[string]any{"containerStatuses": []any{map[string]any{"name": "app", "state": map[string]any{"waiting": map[string]any{"reason": "ImagePullBackOff"}}}}}
			derived := resource.Derive[*unstructured.Unstructured](extractor, &unstructured.Unstructured{Object: map[string]any{"metadata": metadata, "status": stopped}})
			kind, named := derived.Facts["ownerKind"]
			assert.Equal(t, tc.wantKind != "", named)
			if named {
				assert.Equal(t, resource.StringFact(tc.wantKind), kind)
				assert.Equal(t, resource.StringFact(tc.wantName), derived.Facts["ownerName"])
			}
		})
	}
}
