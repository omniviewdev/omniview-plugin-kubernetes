package manifests

import (
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

func TestTheClusterKeepsARecordOfATemplateThatServed(t *testing.T) {
	progressing := func(reason string) map[string]any {
		return map[string]any{"observedGeneration": int64(2), "conditions": []any{map[string]any{"type": "Available", "reason": "MinimumReplicasAvailable"}, map[string]any{"type": "Progressing", "reason": reason}}}
	}
	revisions := func(current, update string) map[string]any {
		return map[string]any{"observedGeneration": int64(2), "currentRevision": current, "updateRevision": update}
	}
	for name, c := range map[string]struct {
		kind       cluster.Kind
		generation int64
		status     map[string]any
		want       bool
	}{
		"a Deployment that was there in full":       {deploymentKind, 2, progressing("NewReplicaSetAvailable"), true},
		"a Deployment that never was":               {deploymentKind, 2, progressing("ProgressDeadlineExceeded"), false},
		"a Deployment that is on its way":           {deploymentKind, 2, progressing("ReplicaSetUpdated"), false},
		"a Deployment whose status is the last one": {deploymentKind, 3, progressing("NewReplicaSetAvailable"), false},
		"a StatefulSet that was there in full":      {statefulKind, 2, revisions("db-2", "db-2"), true},
		"a StatefulSet that never was":              {statefulKind, 2, revisions("db-1", "db-2"), false},
		"a StatefulSet without a status":            {statefulKind, 2, map[string]any{"observedGeneration": int64(2)}, false},
		"a DaemonSet":                               {daemonSetKind, 2, progressing("NewReplicaSetAvailable"), false},
	} {
		o := &LiveObject{served: cluster.Served{Kind: c.kind}}
		if got := o.servedOnce(map[string]any{"metadata": map[string]any{"generation": c.generation}, "status": c.status}); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}
