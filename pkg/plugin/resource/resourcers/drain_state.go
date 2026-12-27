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

// drainFactRows are the lines the form draws about a drain, in order. The read declares them, so the form has its lines before the answer and nothing moves when it comes. The declaration and the answer
// take this one list.
var drainFactRows = []resource.FormFactLine{
	{Key: "evicted", Title: "Evicted"},
	{Key: "stays", Title: "Stay"},
	{Key: "budgets", Title: "Blocked"},
	{Key: "localData", Title: "Local data"},
	{Key: "unowned", Title: "No owner"},
}

func drainStateDescriptor() sdkaction.Descriptor {
	// The lines are constants. The error is of a line that breaks a rule of the SDK, and the form's test reads every one.
	facts, _ := resource.FormFactsSchema(drainFactRows...)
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
		OutputSchema: facts,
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

func drainPods(n int) string {
	if n == 1 {
		return "1 Pod"
	}
	return fmt.Sprintf("%d Pods", n)
}

// drainHeld is the line of the Pods that stop a drain before anything is changed: how many, and the first of them by name. The read is not told what stands
// in the form, so the words say when they stop it and stay true once the switch that lifts it is on. The count stands in the value, which the form never cuts.
func drainHeld(names []string) resource.FormFact {
	if len(names) == 0 {
		return resource.FormFact{Value: "None"}
	}
	slices.Sort(names)
	value, detail := drainPods(len(names))+" stop it if kept", names[0]
	if len(names) == 1 {
		value = "1 Pod stops it if kept"
	} else {
		detail = fmt.Sprintf("%s +%d", detail, len(names)-1)
	}
	return resource.FormFact{Value: value, Detail: detail, Tone: resource.FormFactError}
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
	stays := resource.FormFact{Value: "None"}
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
		stays = resource.FormFact{Value: drainPods(passed), Detail: strings.Join(parts, " · ")}
		// A DaemonSet's Pods stay only while they are ignored, which the read is not told: the words hold with that switch off too.
		if daemons > 0 {
			stays.Value += " if ignored"
			stays.Detail = fmt.Sprintf("%d DaemonSet", daemons)
			if other := passed - daemons; other > 0 {
				stays.Detail += fmt.Sprintf(" · %d other", other)
			}
		}
	}
	budgets, err := drainBudgets(ctx, client, going)
	if err != nil {
		return resource.Value{}, err
	}
	evicted := resource.FormFact{Value: drainPods(len(going))}
	if len(scratch)+len(unowned) > 0 {
		evicted.Detail = "if nothing stops it"
	}
	return resource.FormState{Lines: drainFactRows, Facts: map[string]resource.FormFact{
		"evicted": evicted, "stays": stays, "budgets": budgets,
		"localData": drainHeld(scratch), "unowned": drainHeld(unowned),
	}}.Value()
}

// drainBudgets counts the Pods to go that a disruption budget keeps now: of the running Pods a budget covers, those beyond the disruptions it allows. A Pod
// that two budgets cover is evicted by nobody, whatever they allow.
func drainBudgets(ctx context.Context, client *clients.ClientSet, going []*corev1.Pod) (resource.FormFact, error) {
	list, err := client.KubeClient.PolicyV1().PodDisruptionBudgets("").List(ctx, metav1.ListOptions{})
	if err != nil {
		if ctx.Err() != nil {
			return resource.FormFact{}, ctx.Err()
		}
		return resource.FormFact{Unknown: true}, nil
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
	// The budgets that keep a Pod, by name: the line has room for one.
	var keeping []string
	for i, budget := range list.Items {
		alone, shared := 0, false
		for _, pod := range covered[i] {
			if budgetsOf[pod] == 1 {
				alone++
			} else {
				shared = true
			}
		}
		over := alone - int(budget.Status.DisruptionsAllowed)
		waiting += max(over, 0)
		if shared || over > 0 {
			keeping = append(keeping, budget.Name)
		}
	}
	for _, budgets := range budgetsOf {
		if budgets > 1 {
			waiting++
		}
	}
	if waiting == 0 {
		return resource.FormFact{Value: "None"}, nil
	}
	// Force deletes them at once, whatever a budget says: the line never reads as if they were safe under it.
	value := drainPods(waiting) + " wait unless forced"
	if waiting == 1 {
		value = "1 Pod waits unless forced"
	}
	detail := keeping[0]
	if len(keeping) > 1 {
		detail = fmt.Sprintf("%s +%d", detail, len(keeping)-1)
	}
	return resource.FormFact{Value: value, Detail: detail, Tone: resource.FormFactError}, nil
}
