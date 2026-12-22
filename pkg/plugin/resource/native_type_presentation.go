package resource

import resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

// Each native type declares how a host that reads type presentation draws it with no screen of its own (resourcev2.TypePresentation; the SDK sends it only to a host that
// announced it). A type of a built-in group says what this file's table says and nothing a cluster says. Any other type is grouped as a custom resource and takes its
// columns, status word and conditions from its CustomResourceDefinition (native_printer_columns.go), when the watch has read one that says them.

// nativeCustomResourcesGroup is the grouping word of a type outside the built-in groups, which the plugin's sidebar reads. A host reads none of it.
const nativeCustomResourcesGroup = "custom-resources"

var (
	nativeCreatedField = resourcev2.FieldPath{"metadata", "creationTimestamp"}
	nativePhaseField   = resourcev2.FieldPath{"status", "phase"}
	// The paths the server owns: a person never writes them, and a diff of an edit leaves them out.
	nativeReadOnlyPaths = []resourcev2.FieldPath{
		{"status"}, {"metadata", "uid"}, {"metadata", "resourceVersion"}, {"metadata", "generation"},
		nativeCreatedField, {"metadata", "managedFields"}, {"metadata", "selfLink"},
	}
	nativeConditionsPath    = resourcev2.FieldPath{"status", "conditions"}
	nativeBuiltinConditions = &resourcev2.ConditionsHint{
		Path: nativeConditionsPath, Type: "type", Status: "status", Reason: "reason", Message: "message", Time: "lastTransitionTime",
	}
)

// nativeBuiltinStatus says what the status of each built-in kind that has one holds: a phase, conditions or both.
var nativeBuiltinStatus = map[[2]string]struct{ phase, conditions bool }{
	{"", "namespaces"}:             {phase: true, conditions: true},
	{"", "nodes"}:                  {conditions: true},
	{"", "persistentvolumeclaims"}: {phase: true, conditions: true},
	{"", "persistentvolumes"}:      {phase: true},
	{"", "pods"}:                   {phase: true, conditions: true},
	{"", "replicationcontrollers"}: {conditions: true},
	{"", "services"}:               {conditions: true},
	{"apiextensions.k8s.io", "customresourcedefinitions"}: {conditions: true},
	{"apiregistration.k8s.io", "apiservices"}:             {conditions: true},
	{"apps", "daemonsets"}:                                {conditions: true},
	{"apps", "deployments"}:                               {conditions: true},
	{"apps", "replicasets"}:                               {conditions: true},
	{"apps", "statefulsets"}:                              {conditions: true},
	{"autoscaling", "horizontalpodautoscalers"}:           {conditions: true},
	{"batch", "jobs"}:                                     {conditions: true},
	{"certificates.k8s.io", "certificatesigningrequests"}: {conditions: true},
	{"policy", "poddisruptionbudgets"}:                    {conditions: true},
}

func nativeTypePresentation(binding nativeType) *resourcev2.TypePresentation {
	presentation := &resourcev2.TypePresentation{CreatedField: nativeCreatedField, ReadOnlyPaths: nativeReadOnlyPaths}
	if !nativeBuiltinGroup(binding.GVR.Group) {
		presentation.Group = nativeCustomResourcesGroup
		if definition := binding.Definition; definition != nil {
			presentation.Columns = definition.Columns
			presentation.ConditionsField = definition.Conditions
			if definition.Phase {
				presentation.StatusField = nativePhaseField
			}
		}
		return presentation
	}
	status := nativeBuiltinStatus[[2]string{binding.GVR.Group, binding.GVR.Resource}]
	if status.phase {
		presentation.StatusField = nativePhaseField
	}
	if status.conditions {
		presentation.ConditionsField = nativeBuiltinConditions
	}
	return presentation
}
