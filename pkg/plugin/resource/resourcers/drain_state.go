package resourcers

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
)

// drainStateAction is the read that fills the form of drain (`Descriptor.FormState`): what a drain of the node would hit.
const drainStateAction = "drain-state"

// drainFactRows are the lines the form draws about a drain, in order. The read declares them, so the form has its lines before the answer and nothing moves when it comes.
var drainFactRows = []struct{ key, title string }{
	{"evicted", "Evicted"},
	{"stays", "Stay"},
	{"budgets", "Blocked"},
	{"localData", "Local data"},
	{"unowned", "No owner"},
}

func drainStateDescriptor() sdkaction.Descriptor {
	rows := sdkaction.SchemaProperty{Type: sdkaction.SchemaObject, Properties: map[string]sdkaction.SchemaProperty{}}
	for _, row := range drainFactRows {
		rows.Properties[row.key] = sdkaction.SchemaProperty{Type: sdkaction.SchemaObject, Title: row.title}
		rows.Required = append(rows.Required, row.key)
	}
	return sdkaction.Descriptor{
		ID:           drainStateAction,
		Label:        "Drain state",
		Description:  "The Pods a drain of the node would evict, those that stay and those that would hold it up",
		Icon:         "arrow-down-to-line",
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectRead,
		Group:        "maintenance",
		Order:        20,
		Hidden:       true,
		ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
		OutputSchema: &sdkaction.Schema{Properties: map[string]sdkaction.SchemaProperty{"facts": rows}},
	}
}

// drainPasses reports whether a drain leaves the Pod where it is: a static Pod, a DaemonSet's unless those are asked to go, and one that has finished.
func drainPasses(pod *corev1.Pod, ignoreDaemonSets bool) bool {
	_, mirror := pod.Annotations[corev1.MirrorPodAnnotationKey]
	return mirror || (ignoreDaemonSets && isDaemonSetPod(pod)) || pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
}

func keepsLocalData(pod *corev1.Pod) bool {
	return slices.ContainsFunc(pod.Spec.Volumes, func(v corev1.Volume) bool { return v.EmptyDir != nil })
}

type drainFact struct{ value, detail, tone string }

func drainPods(n int) string {
	if n == 1 {
		return "1 Pod"
	}
	return fmt.Sprintf("%d Pods", n)
}

// drainHeld is the line of the Pods that stop a drain before anything is changed: how many, what lifts it, and the first of them by name. The read is not told
// what stands in the form, so the line says what lifts it and stays true once the switch is on.
func drainHeld(names []string, unless string) drainFact {
	if len(names) == 0 {
		return drainFact{value: "None"}
	}
	slices.Sort(names)
	detail := "unless " + unless + " · " + names[0]
	if len(names) > 1 {
		detail = fmt.Sprintf("%s +%d", detail, len(names)-1)
	}
	value := drainPods(len(names)) + " stop it"
	if len(names) == 1 {
		value = "1 Pod stops it"
	}
	return drainFact{value: value, detail: detail, tone: "error"}
}

// drainState says what a drain with the form's starting values would hit. A Pod's local data and a Pod without an owner stop such a drain until the form
// says otherwise, and a budget keeps the Pods beyond what it allows: each is counted by itself. What cannot be read is said to be not known.
func drainState(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest) (resource.Value, error) {
	node := input.Reference.Address.ID
	found, err := client.KubeClient.CoreV1().Pods("").List(ctx, metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector("spec.nodeName", node).String()})
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to list pods on node %s: %w", node, err)
	}
	var static, daemons, finished int
	var scratch, unowned []string
	var going []*corev1.Pod
	for i := range found.Items {
		pod := &found.Items[i]
		if drainPasses(pod, true) {
			switch _, mirror := pod.Annotations[corev1.MirrorPodAnnotationKey]; {
			case mirror:
				static++
			case isDaemonSetPod(pod):
				daemons++
			default:
				finished++
			}
			continue
		}
		going = append(going, pod)
		if keepsLocalData(pod) {
			scratch = append(scratch, pod.Name)
		}
		if metav1.GetControllerOf(pod) == nil {
			unowned = append(unowned, pod.Name)
		}
	}
	stays := drainFact{value: "None"}
	if passed := static + daemons + finished; passed > 0 {
		var parts []string
		for _, part := range []struct {
			n    int
			word string
		}{{daemons, "DaemonSet"}, {static, "static"}, {finished, "finished"}} {
			if part.n > 0 {
				parts = append(parts, fmt.Sprintf("%d %s", part.n, part.word))
			}
		}
		stays = drainFact{value: drainPods(passed), detail: strings.Join(parts, " · ")}
	}
	budgets, err := drainBudgets(ctx, client, going)
	if err != nil {
		return resource.Value{}, err
	}
	evicted := drainFact{value: drainPods(len(going))}
	if len(scratch)+len(unowned) > 0 {
		evicted.detail = "if nothing stops it"
	}
	said := map[string]drainFact{
		"evicted": evicted, "stays": stays, "budgets": budgets,
		"localData": drainHeld(scratch, "deleted"), "unowned": drainHeld(unowned, "evicted"),
	}
	text := func(s string) resource.Value { return resource.Value{Kind: "string", String: s} }
	answer := make(map[string]resource.Value, len(said))
	for key, fact := range said {
		members := map[string]resource.Value{"value": text(fact.value)}
		if fact.detail != "" {
			members["detail"] = text(fact.detail)
		}
		if fact.tone != "" {
			members["tone"] = text(fact.tone)
		}
		answer[key] = resource.Value{Kind: "map", Map: members}
	}
	// The form state of the SDK knows the fields alone; a host reads "facts" beside them and one that does not know it ignores it.
	return resource.Value{Kind: "map", Map: map[string]resource.Value{
		"fields": {Kind: "map", Map: map[string]resource.Value{}},
		"facts":  {Kind: "map", Map: answer},
	}}, nil
}

// drainBudgets counts the Pods to go that a disruption budget keeps now: of the running Pods a budget covers, those beyond the disruptions it allows. A Pod
// that two budgets cover is evicted by nobody, whatever they allow.
func drainBudgets(ctx context.Context, client *clients.ClientSet, going []*corev1.Pod) (drainFact, error) {
	list, err := client.KubeClient.PolicyV1().PodDisruptionBudgets("").List(ctx, metav1.ListOptions{})
	if err != nil {
		if ctx.Err() != nil {
			return drainFact{}, ctx.Err()
		}
		return drainFact{value: "Not known"}, nil
	}
	slices.SortFunc(list.Items, func(a, b policyv1.PodDisruptionBudget) int { return strings.Compare(a.Name, b.Name) })
	covered := make([][]*corev1.Pod, len(list.Items))
	budgetsOf := map[*corev1.Pod]int{}
	for i, budget := range list.Items {
		selector, err := metav1.LabelSelectorAsSelector(budget.Spec.Selector)
		if err != nil {
			continue
		}
		for _, pod := range going {
			// A Pod that does not run yet is evicted whatever a budget says.
			if pod.Namespace == budget.Namespace && pod.Status.Phase != corev1.PodPending && selector.Matches(labels.Set(pod.Labels)) {
				covered[i] = append(covered[i], pod)
				budgetsOf[pod]++
			}
		}
	}
	waiting := 0
	var short, twice []string
	for i, budget := range list.Items {
		alone, shared := 0, false
		for _, pod := range covered[i] {
			if budgetsOf[pod] == 1 {
				alone++
			} else {
				shared = true
			}
		}
		if shared {
			twice = append(twice, budget.Name)
		}
		if allowed := int(budget.Status.DisruptionsAllowed); alone > allowed {
			waiting += alone - allowed
			short = append(short, fmt.Sprintf("%s allows %d", budget.Name, allowed))
		}
	}
	for _, budgets := range budgetsOf {
		if budgets > 1 {
			waiting++
		}
	}
	if waiting == 0 {
		return drainFact{value: "None"}, nil
	}
	value := drainPods(waiting) + " wait"
	if waiting == 1 {
		value = "1 Pod waits"
	}
	names, more := short, ""
	if len(short) == 0 {
		names, more = twice, ", two budgets"
	}
	detail := names[0]
	if len(names) > 1 {
		detail = fmt.Sprintf("%s +%d", detail, len(names)-1)
	}
	return drainFact{value: value, detail: detail + more, tone: "error"}, nil
}
