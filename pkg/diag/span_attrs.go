package diag

import (
	"strings"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/privacy"
	"go.opentelemetry.io/otel/attribute"
)

// Attribute keys that carry the closed vocabularies of the plugin's spans. They are the
// registry's keys (telemetry/registry.yaml); a span never carries the raw name of a kind,
// namespace, object or connection.
const (
	KeyOpName      = "omniview.op.name"
	KeyKindClass   = "omniview.resource.kind_class"
	KeyScope       = "omniview.k8s.scope"
	KeyActionMode  = "omniview.action.mode"
	KeyCountBucket = "omniview.count_bucket"
)

// Scope classes of a request: the whole cluster (a cluster-scoped kind), one namespace, or every namespace.
const (
	ScopeCluster       = "cluster"
	ScopeNamespace     = "namespace"
	ScopeAllNamespaces = "all_namespaces"
)

// Action modes: the action itself, or its dry run.
const (
	ActionModeRun     = "run"
	ActionModePreview = "preview"
)

// Kind classes, as the registry declares them.
const (
	kindClassCore       = "core"
	kindClassApps       = "apps"
	kindClassBatch      = "batch"
	kindClassNetworking = "networking"
	kindClassStorage    = "storage"
	kindClassRBAC       = "rbac"
	kindClassCRD        = "crd"
	kindClassOther      = "other"
)

// declaredActions is the closed set of action IDs the plugin runs on native objects. Any other
// ID is reported as "other", so that a span never carries a name the registry does not declare.
var declaredActions = map[string]struct{}{
	"cordon": {}, "uncordon": {}, "drain": {}, "add-taint": {}, "remove-taint": {}, "get-conditions": {},
	"trigger": {}, "suspend": {}, "resume": {}, "pause": {}, "scale": {},
	"restart": {}, "rollout-restart": {}, "exec": {},
}

// OpName is the omniview.op.name of an action: the action ID when the plugin declares it, else "other".
func OpName(action string) attribute.KeyValue {
	if _, ok := declaredActions[action]; !ok {
		action = "other"
	}
	return attribute.String(KeyOpName, action)
}

// KindClass is the class of an API group: a built-in group maps to its class, any other group is a CRD.
func KindClass(group string) attribute.KeyValue {
	return attribute.String(KeyKindClass, kindClassOf(group))
}

// KindClassOfType is KindClass for the resource type the plugin mints ("k8s:<group>/<plural>").
// Any other form is "other".
func KindClassOfType(resourceType string) attribute.KeyValue {
	rest, ok := strings.CutPrefix(resourceType, "k8s:")
	if !ok {
		return attribute.String(KeyKindClass, kindClassOther)
	}
	group, _, ok := strings.Cut(rest, "/")
	if !ok {
		return attribute.String(KeyKindClass, kindClassOther)
	}
	return KindClass(group)
}

func kindClassOf(group string) string {
	switch group {
	case "":
		return kindClassCore
	case "apps":
		return kindClassApps
	case "batch":
		return kindClassBatch
	case "networking.k8s.io":
		return kindClassNetworking
	case "storage.k8s.io":
		return kindClassStorage
	case "rbac.authorization.k8s.io":
		return kindClassRBAC
	case "policy", "autoscaling", "coordination.k8s.io", "discovery.k8s.io", "events.k8s.io", "node.k8s.io",
		"scheduling.k8s.io", "admissionregistration.k8s.io", "apiextensions.k8s.io", "apiregistration.k8s.io",
		"authentication.k8s.io", "authorization.k8s.io", "certificates.k8s.io", "flowcontrol.apiserver.k8s.io",
		"resource.k8s.io", "metrics.k8s.io":
		return kindClassOther
	default:
		return kindClassCRD
	}
}

// Scope classifies a request by its namespace: cluster-scoped kinds have none, a request without a namespace of a namespaced kind spans all of them.
func Scope(namespaced bool, namespace string) attribute.KeyValue {
	switch {
	case !namespaced:
		return attribute.String(KeyScope, ScopeCluster)
	case namespace == "":
		return attribute.String(KeyScope, ScopeAllNamespaces)
	default:
		return attribute.String(KeyScope, ScopeNamespace)
	}
}

// ActionMode is omniview.action.mode: "preview" for a dry run, else "run".
func ActionMode(preview bool) attribute.KeyValue {
	if preview {
		return attribute.String(KeyActionMode, ActionModePreview)
	}
	return attribute.String(KeyActionMode, ActionModeRun)
}

// CountBucket is the omniview.count_bucket of n.
func CountBucket(n int) attribute.KeyValue {
	return attribute.String(KeyCountBucket, privacy.Bucket(int64(n)))
}
