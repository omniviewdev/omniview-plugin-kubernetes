package diag

import "testing"

func TestSpanAttrsStayInTheirVocabularies(t *testing.T) {
	for action, want := range map[string]string{"cordon": "cordon", "rollout-restart": "rollout-restart", "my-secret-action": "other", "": "other"} {
		if got := OpName(action).Value.AsString(); got != want {
			t.Errorf("OpName(%q) = %q, want %q", action, got, want)
		}
	}
	for resourceType, want := range map[string]string{
		"k8s:/pods": "core", "k8s:apps/deployments": "apps", "k8s:batch/cronjobs": "batch",
		"k8s:cert-manager.io/certificates": "crd", "k8s:storage.k8s.io/storageclasses": "storage",
		"helm:/releases": "other", "k8s:nogroup": "other",
	} {
		if got := KindClassOfType(resourceType).Value.AsString(); got != want {
			t.Errorf("KindClassOfType(%q) = %q, want %q", resourceType, got, want)
		}
	}
	if got := Scope(false, "").Value.AsString(); got != ScopeCluster {
		t.Errorf("a cluster-scoped kind is %q", got)
	}
	if got := Scope(true, "").Value.AsString(); got != ScopeAllNamespaces {
		t.Errorf("a namespaced kind without a namespace is %q", got)
	}
	if got := Scope(true, "team-a").Value.AsString(); got != ScopeNamespace {
		t.Errorf("a namespaced kind with a namespace is %q", got)
	}
}
