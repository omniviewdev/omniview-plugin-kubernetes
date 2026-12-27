package facts

import (
	"slices"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// What is wrong with a Node, a claim, an autoscaler and the cluster's own parts, for the checks of the cluster pack. A fact is there while the object is at fault and
// holds the times of the object, never for how long; one whose time cannot be read has none, so that its check is unknown and not clear.
const (
	NodeNotReady          = "nodeNotReady"
	NodePressure          = "nodePressure"
	ClaimAsked            = "claimAsked"
	AutoscalerStuck       = "autoscalerStuck"
	NamespaceDeleting     = "namespaceDeleting"
	APIServiceUnavailable = "apiserviceUnavailable"
	ServiceNoAddress      = "serviceNoAddress"
)

func problemField(name, description string) resource.FactField {
	return resource.FactField{Name: name, Kind: resource.FactKindStringMap, Track: resource.FactTrackNone, Description: description}
}

type problemKind struct {
	fields []resource.FactField
	derive func(object, metadata map[string]any, facts map[string]resource.FactValue)
}

// problemKinds are the kinds, besides the Pods, that the checks read a fault of.
var problemKinds = map[groupResource]problemKind{
	{"apps", "deployments"}: {[]resource.FactField{
		problemField(Rollout, "While the Deployment cannot make its Pods or its rollout is past its deadline: cannotCreate and stuck (true or false), since when the Pods are refused and the cluster's words of why."),
	}, deploymentProblems},
	{"batch", "jobs"}: {[]resource.FactField{
		problemField(Outcome, "While a Job that no CronJob made has given up: reason and since when."),
	}, jobProblems},
	{"batch", "cronjobs"}: {[]resource.FactField{
		problemField(LastRun, "While the last run of a CronJob has not succeeded and nothing runs: when it was scheduled."),
	}, cronJobProblems},
	{"", "nodes"}: {[]resource.FactField{
		problemField(NodeNotReady, "While the Node is not ready: status (False, or Unknown when it does not answer), reason, since when, and when the Node was made."),
		problemField(NodePressure, "While the Node is short of something: the condition that has been True longest, since when, and when the Node was made."),
	}, nodeProblems},
	{"", "persistentvolumeclaims"}: {[]resource.FactField{
		problemField(ClaimAsked, "While a claim is Pending and a provisioner was asked for its volume: when the claim was made."),
	}, claimProblems},
	{"autoscaling", "horizontalpodautoscalers"}: {[]resource.FactField{
		problemField(AutoscalerStuck, "While the autoscaler does not work: the reason of the condition that says so longest, and since when."),
	}, autoscalerProblems},
	{"", "namespaces"}: {[]resource.FactField{
		problemField(NamespaceDeleting, "While the Namespace is being deleted: since when, and the conditions that say what holds it."),
	}, namespaceProblems},
	{"apiregistration.k8s.io", "apiservices"}: {[]resource.FactField{
		problemField(APIServiceUnavailable, "While an added API is not available: reason and since when."),
	}, apiServiceProblems},
	{"", "services"}: {[]resource.FactField{
		problemField(ServiceNoAddress, "While a Service of type LoadBalancer has no address: when it was made."),
	}, serviceProblems},
}

// A condition as the checks read it: its status, its reason and since when. The time is empty where the object does not say it.
type said struct{ status, reason, since string }

func conditionSaid(object map[string]any, kind string) (said, bool) {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["type"] != kind {
			continue
		}
		since := text(condition, "lastTransitionTime")
		if _, ok := timestamp(since); !ok {
			since = ""
		}
		return said{text(condition, "status"), text(condition, "reason"), since}, true
	}
	return said{}, false
}

// putProblem puts a problem's fact, without the values that are empty.
func putProblem(facts map[string]resource.FactValue, name string, values map[string]string) {
	for key, value := range values {
		if value == "" {
			delete(values, key)
			continue
		}
		values[key] = factText(value)
	}
	facts[name] = resource.StringMapFact(values)
}

func madeAt(metadata map[string]any) string {
	made := text(metadata, "creationTimestamp")
	if _, ok := timestamp(made); !ok {
		return ""
	}
	return made
}

// The taints of an autoscaler that takes a Node away: its not being ready is what is meant.
var leavingTaints = []string{"ToBeDeletedByClusterAutoscaler", "karpenter.sh/disrupted"}

func nodeProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	if metadata["deletionTimestamp"] != nil {
		return
	}
	spec, _ := object["spec"].(map[string]any)
	taints, _ := spec["taints"].([]any)
	for _, value := range taints {
		if taint, _ := value.(map[string]any); slices.Contains(leavingTaints, text(taint, "key")) {
			return
		}
	}
	made := madeAt(metadata)
	if ready, ok := conditionSaid(object, "Ready"); ok && ready.status != "True" {
		putProblem(facts, NodeNotReady, map[string]string{"status": ready.status, "reason": ready.reason, "since": ready.since, "made": made})
	}
	var longest said
	var which string
	for _, kind := range [...]string{"MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable"} {
		// The API writes every time in one form, so the earlier one is the lesser text. One with no time gives way to one that has it.
		if condition, ok := conditionSaid(object, kind); ok && condition.status == "True" && (which == "" || condition.since != "" && (longest.since == "" || condition.since < longest.since)) {
			longest, which = condition, kind
		}
	}
	if which != "" {
		putProblem(facts, NodePressure, map[string]string{"condition": which, "since": longest.since, "made": made})
	}
}

// A provisioner was asked for a claim's volume where either annotation is there. A claim that waits for its first consumer has neither.
var provisionerAnnotations = []string{"volume.kubernetes.io/storage-provisioner", "volume.beta.kubernetes.io/storage-provisioner"}

func claimProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	if metadata["deletionTimestamp"] != nil || status["phase"] != "Pending" {
		return
	}
	annotations, _ := metadata["annotations"].(map[string]any)
	if slices.ContainsFunc(provisionerAnnotations, func(name string) bool { return annotations[name] != nil }) {
		putProblem(facts, ClaimAsked, map[string]string{"made": madeAt(metadata)})
	}
}

func autoscalerProblems(object, _ map[string]any, facts map[string]resource.FactValue) {
	var stuck said
	found := false
	for _, kind := range [...]string{"AbleToScale", "ScalingActive"} {
		condition, ok := conditionSaid(object, kind)
		// ScalingDisabled is a target that is scaled to zero, on purpose.
		if !ok || condition.status != "False" || condition.reason == "ScalingDisabled" {
			continue
		}
		if !found || condition.since != "" && (stuck.since == "" || condition.since < stuck.since) {
			stuck, found = condition, true
		}
	}
	if found {
		putProblem(facts, AutoscalerStuck, map[string]string{"reason": reasonOf(stuck), "since": stuck.since})
	}
}

func reasonOf(condition said) string {
	if condition.reason == "" {
		return "no reason given"
	}
	return condition.reason
}

func namespaceProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	if metadata["deletionTimestamp"] == nil {
		return
	}
	since := text(metadata, "deletionTimestamp")
	if _, ok := timestamp(since); !ok {
		since = ""
	}
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	// Every condition a Namespace has while it is deleted says, when True, what holds it. Their messages count what is left and change; their names do not.
	var held []string
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["status"] == "True" {
			held = append(held, text(condition, "type"))
		}
	}
	slices.Sort(held)
	what := strings.Join(held, ", ")
	if what == "" {
		what = "no condition says why"
	}
	putProblem(facts, NamespaceDeleting, map[string]string{"since": since, "held": what})
}

func apiServiceProblems(object, _ map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	// A built-in API has no service that could fail to answer.
	if spec["service"] == nil {
		return
	}
	if available, ok := conditionSaid(object, "Available"); ok && available.status == "False" {
		putProblem(facts, APIServiceUnavailable, map[string]string{"reason": reasonOf(available), "since": available.since})
	}
}

func serviceProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	if metadata["deletionTimestamp"] != nil || spec["type"] != "LoadBalancer" {
		return
	}
	status, _ := object["status"].(map[string]any)
	balancer, _ := status["loadBalancer"].(map[string]any)
	if ingress, _ := balancer["ingress"].([]any); len(ingress) == 0 {
		putProblem(facts, ServiceNoAddress, map[string]string{"made": madeAt(metadata)})
	}
}
