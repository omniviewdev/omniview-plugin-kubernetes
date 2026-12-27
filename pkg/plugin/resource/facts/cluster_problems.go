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
	{"rbac.authorization.k8s.io", "clusterrolebindings"}: {[]resource.FactField{
		problemField(OpenToAnybody, "While the binding gives its role to anybody: who it names for that, and the role."),
		problemField(AdminAccount, "While the binding makes a program outside kube-system a cluster administrator: the first ServiceAccount or group of them."),
	}, bindingExposure},
	{"batch", "jobs"}: {[]resource.FactField{
		problemField(Outcome, "While a Job that no CronJob made has given up: reason and since when."),
	}, jobProblems},
	{"batch", "cronjobs"}: {[]resource.FactField{
		problemField(LastRun, "While a run of a CronJob is over and nothing has succeeded since it was due: when the first run after its last success was due."),
	}, cronJobProblems},
	{"", "nodes"}: {[]resource.FactField{
		problemField(NodeNotReady, "While the Node is not ready: status (False, or Unknown when it does not answer), reason, since when, when the Node was made, and cordoned while it is."),
		problemField(NodePressure, "While the Node is short of something or without its network: a sentence of what, since when the first of it began, and when the Node was made."),
	}, nodeProblems},
	{"", "persistentvolumeclaims"}: {[]resource.FactField{
		problemField(ClaimAsked, "While a claim is Pending and a provisioner was asked for its volume: since when."),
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
		problemField(ServiceNoAddress, "While a Service of type LoadBalancer has no address: since when it has had that type."),
	}, serviceProblems},
}

// A condition as the checks read it: its status, its reason and since when. The time is empty where the object does not say it.
type said struct{ status, reason, message, since string }

func conditionSaid(object map[string]any, kind string) (said, bool) {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["type"] != kind {
			continue
		}
		return said{text(condition, "status"), text(condition, "reason"), text(condition, "message"), readableTime(condition["lastTransitionTime"])}, true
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

// The taints of a Node that is taken away or shut down on purpose: its not being ready is what is meant. karpenter.sh/disruption is Karpenter's before v1.
var leavingTaints = []string{"ToBeDeletedByClusterAutoscaler", "karpenter.sh/disrupted", "karpenter.sh/disruption", "node.cloudprovider.kubernetes.io/shutdown"}

// The conditions of a Node's pressure and what each is short of, in the order they are named.
var pressures = []struct{ condition, short string }{{"MemoryPressure", "memory"}, {"DiskPressure", "disk"}, {"PIDPressure", "process ids"}, {"NetworkUnavailable", ""}}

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
	made := readableTime(metadata["creationTimestamp"])
	if ready, ok := conditionSaid(object, "Ready"); ok && ready.status != "True" {
		cordoned := ""
		if spec["unschedulable"] == true {
			cordoned = "true"
		}
		putProblem(facts, NodeNotReady, map[string]string{"status": ready.status, "reason": ready.reason, "since": ready.since, "made": made, "cordoned": cordoned})
	}
	var short []string
	since, network := "", false
	for _, pressure := range pressures {
		condition, ok := conditionSaid(object, pressure.condition)
		if !ok || condition.status != "True" {
			continue
		}
		if pressure.short == "" {
			network = true
		} else {
			short = append(short, pressure.short)
		}
		// The API writes every time in one form, so the earlier one is the lesser text.
		if condition.since != "" && (since == "" || condition.since < since) {
			since = condition.since
		}
	}
	if detail := pressureText(short, network); detail != "" {
		putProblem(facts, NodePressure, map[string]string{"detail": detail, "since": since, "made": made})
	}
}

// pressureText says what a Node is short of, and that it has no network.
func pressureText(short []string, network bool) string {
	var said []string
	switch len(short) {
	case 0:
	case 1:
		said = append(said, "is short of "+short[0])
	default:
		said = append(said, "is short of "+strings.Join(short[:len(short)-1], ", ")+" and "+short[len(short)-1])
	}
	if network {
		said = append(said, "has no network")
	}
	if len(said) == 0 {
		return ""
	}
	return "The Node " + strings.Join(said, " and ") + "."
}

// A provisioner was asked for a claim's volume where either annotation is there. A claim that waits for its first consumer has neither.
var provisionerAnnotations = []string{"volume.kubernetes.io/storage-provisioner", "volume.beta.kubernetes.io/storage-provisioner"}

func claimProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	if metadata["deletionTimestamp"] != nil || status["phase"] != "Pending" {
		return
	}
	annotations, _ := metadata["annotations"].(map[string]any)
	asked, since := false, ""
	for _, name := range provisionerAnnotations {
		if annotations[name] != nil {
			asked, since = true, max(since, fieldSince(metadata, "metadata", "annotations", name))
		}
	}
	// The annotation is written when the volume is asked for: of a claim that waited for its first Pod, long after it was made.
	if asked {
		putProblem(facts, ClaimAsked, map[string]string{"since": since})
	}
}

func autoscalerProblems(object, _ map[string]any, facts map[string]resource.FactValue) {
	var stuck said
	found := false
	for _, kind := range [...]string{"AbleToScale", "ScalingActive"} {
		condition, ok := conditionSaid(object, kind)
		// ScalingDisabled is a target that is scaled to zero, on purpose.
		if !ok || condition.status != "False" || condition.reason == "ScalingDisabled" || metricsDown(condition) {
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

// metricsDown says that the autoscaler lacks its metrics because the API that serves them does not answer, which apiservice.unavailable says.
func metricsDown(condition said) bool {
	return strings.HasPrefix(condition.reason, "FailedGet") && strings.Contains(condition.message, "the server is currently unable to handle the request")
}

func reasonOf(condition said) string {
	if condition.reason == "" {
		return "no reason given"
	}
	return condition.reason
}

// What each condition of a Namespace that is being deleted means.
var holds = map[string]string{
	"NamespaceContentRemaining":                   "objects remain in it",
	"NamespaceFinalizersRemaining":                "finalizers remain",
	"NamespaceDeletionContentFailure":             "its objects cannot be deleted",
	"NamespaceDeletionDiscoveryFailure":           "an API cannot be discovered",
	"NamespaceDeletionGroupVersionParsingFailure": "an API version cannot be read",
}

func namespaceProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	if metadata["deletionTimestamp"] == nil {
		return
	}
	since := readableTime(metadata["deletionTimestamp"])
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	// Every condition a Namespace has while it is deleted says, when True, what holds it. Their messages count what is left and change; what they are does not.
	var held []string
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["status"] == "True" {
			kind := text(condition, "type")
			if words := holds[kind]; words != "" {
				kind = words
			}
			held = append(held, kind)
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
		// A Service can become a LoadBalancer long after it was made.
		putProblem(facts, ServiceNoAddress, map[string]string{"since": fieldSince(metadata, "spec", "type")})
	}
}
