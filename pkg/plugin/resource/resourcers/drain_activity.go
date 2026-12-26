package resourcers

import (
	"cmp"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// drainRunEvery is the shortest time between two reports of the run. The last one does not wait.
const drainRunEvery = 500 * time.Millisecond

const (
	drainCordon = "cordon"
	drainEvict  = "evict"
	drainWait   = "wait"
)

// drainRun is the drain for the activity: its steps, the Pods by what controls them, and what holds one up. It names
// objects and causes, and no text of the API server.
type drainRun struct {
	node   resource.ResourceAddress
	phases []resource.ActivityPhase
	pods   []*drainPod
	byUID  map[string]*drainPod
	groups []drainGroup
	until  string
	// changed says that something was not reported yet, and told when the last report was.
	changed bool
	told    time.Time
}

type drainPod struct {
	pod             *corev1.Pod
	group           string
	state           resource.ActivityState
	reason, message string
	budget          string // that holds it, if it has a name
}

type drainGroup struct {
	id        string
	owner     metav1.OwnerReference
	namespace string
}

// ownerOf is what a person knows the Pod by: the Deployment, whose ReplicaSets have its name and the hash that is a
// label of their Pods.
func ownerOf(pod *corev1.Pod) *metav1.OwnerReference {
	owner := metav1.GetControllerOf(pod)
	if owner == nil || owner.Kind != "ReplicaSet" || owner.APIVersion != appsv1.SchemeGroupVersion.String() {
		return owner
	}
	hash := pod.Labels[appsv1.DefaultDeploymentUniqueLabelKey]
	name, ok := strings.CutSuffix(owner.Name, "-"+hash)
	if hash == "" || !ok || name == "" {
		return owner
	}
	return &metav1.OwnerReference{APIVersion: owner.APIVersion, Kind: "Deployment", Name: name}
}

func newDrainRun(node resource.ResourceAddress, deadline time.Time) *drainRun {
	return &drainRun{node: node, until: deadline.UTC().Format(time.RFC3339), byUID: make(map[string]*drainPod), phases: []resource.ActivityPhase{
		{ID: drainCordon, Title: "Cordon node", State: resource.ActivityWaiting},
		{ID: drainEvict, Title: "Evict Pods", State: resource.ActivityWaiting},
		{ID: drainWait, Title: "Wait for Pods to stop", State: resource.ActivityWaiting},
	}}
}

// begin ends the phase before and starts this one.
func (d *drainRun) begin(id string) {
	now := time.Now().UTC().Format(time.RFC3339)
	for i := range d.phases {
		p := &d.phases[i]
		switch {
		case p.ID == id:
			p.State, p.Started = resource.ActivityRunning, now
			if id != drainCordon {
				p.Until = d.until
			}
		case p.State == resource.ActivityRunning:
			p.State, p.Ended, p.Until = resource.ActivityDone, now, ""
		}
	}
	d.changed = true
}

func (d *drainRun) selects(pods []*corev1.Pod) {
	seen := make(map[string]bool)
	for _, pod := range pods {
		it := &drainPod{pod: pod, state: resource.ActivityWaiting}
		if owner := ownerOf(pod); owner != nil {
			it.group = cmp.Or(string(owner.UID), owner.Kind+"/"+pod.Namespace+"/"+owner.Name)
			if !seen[it.group] {
				seen[it.group] = true
				d.groups = append(d.groups, drainGroup{id: it.group, owner: *owner, namespace: pod.Namespace})
			}
		}
		d.pods = append(d.pods, it)
		d.byUID[string(pod.UID)] = it
	}
	d.changed = true
}

func (d *drainRun) set(pod *corev1.Pod, state resource.ActivityState, reason, message string) {
	if it := d.byUID[string(pod.UID)]; it != nil {
		it.state, it.reason, it.message, it.budget = state, reason, message, ""
		d.changed = true
	}
}

// waitsFor says what a Pod waits for that is asked for again.
func (d *drainRun) waitsFor(pod *corev1.Pod, err error) {
	it := d.byUID[string(pod.UID)]
	before, changed := *it, d.changed
	if apierrors.HasStatusCause(err, policyv1.DisruptionBudgetCause) {
		name, says := budgetSays(err)
		reason := string(policyv1.DisruptionBudgetCause)
		if name != "" && len(name) <= maxReason {
			reason = name
		}
		d.set(pod, resource.ActivityBlocked, reason, says)
		it.budget = name
	} else {
		d.set(pod, resource.ActivityRunning, refusalWord(err), "")
	}
	d.changed = changed || before != *it // The same answer again is nothing new.
}

// refused says why a Pod stays that is not asked for again.
func (d *drainRun) refused(pod *corev1.Pod, err error, uncertain bool) {
	switch {
	case uncertain:
		d.set(pod, resource.ActivityUnknown, "", "The answer of the API server was lost.")
	case apierrors.HasStatusCause(err, policyv1.DisruptionBudgetCause):
		name, says := budgetSays(err)
		d.set(pod, resource.ActivityBlocked, string(policyv1.DisruptionBudgetCause), says)
		d.byUID[string(pod.UID)].budget = name
	case saysTwoBudgets(err):
		d.set(pod, resource.ActivityFailed, "", "More than one disruption budget selects this Pod, and Kubernetes evicts none of those.")
	default:
		d.set(pod, resource.ActivityFailed, refusalWord(err), "")
	}
}

// fails is for a phase that is over without having done all of it.
func (d *drainRun) fails(id, reason string) {
	for i := range d.phases {
		if d.phases[i].ID == id {
			d.phases[i].State, d.phases[i].Reason = resource.ActivityFailed, reason
		}
	}
	d.changed = true
}

// holdsSay is what the Pods wait for that are not evicted yet: the first one with its budget, and how many others wait.
func (d *drainRun) holdsSay() string {
	says, more := "", 0
	for _, it := range d.pods {
		switch {
		case it.state != resource.ActivityBlocked:
		case says != "":
			more++
		case it.budget != "":
			says = it.pod.Name + " waits for budget " + it.budget
		default:
			says = it.pod.Name + " waits for a disruption budget"
		}
	}
	if says == "" {
		return "Evicting selected pods"
	}
	if more != 0 {
		says += ", +" + strconv.Itoa(more)
	}
	return says
}

// held says that budgets hold every Pod that is left, while the drain goes on.
func (d *drainRun) held() bool { return d.phases[1].State == resource.ActivityRunning && d.stuck() }

// maxReason is the longest reason that an activity takes.
const maxReason = 64

var budgetText = regexp.MustCompile(`^The disruption budget ([a-z0-9.-]{1,253}) (?:needs [0-9]{1,9} healthy pods and has [0-9]{1,9} currently|is still being processed by the server\.)$`)

// budgetSays answers the name of the budget and the one sentence of Kubernetes that has it, and no other text.
func budgetSays(err error) (name, says string) {
	var status apierrors.APIStatus
	if errors.As(err, &status) && status.Status().Details != nil {
		for _, cause := range status.Status().Details.Causes {
			if found := budgetText.FindStringSubmatch(cause.Message); found != nil && cause.Type == policyv1.DisruptionBudgetCause {
				says := strings.Replace(cause.Message, " needs 1 healthy pods ", " needs 1 healthy pod ", 1)
				return found[1], strings.TrimSuffix(says, ".") + "."
			}
		}
	}
	return "", "A disruption budget allows no eviction now."
}

func saysTwoBudgets(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status) && status.Status().Code == http.StatusInternalServerError && strings.HasPrefix(status.Status().Message, "This pod has more than one PodDisruptionBudget")
}

// refusalWord answers the reasons that Kubernetes defines, and nothing for another one: a server can write any text there.
func refusalWord(err error) string {
	switch reason := apierrors.ReasonForError(err); reason {
	case metav1.StatusReasonForbidden, metav1.StatusReasonUnauthorized, metav1.StatusReasonConflict, metav1.StatusReasonInvalid,
		metav1.StatusReasonTooManyRequests, metav1.StatusReasonInternalError, metav1.StatusReasonServiceUnavailable,
		metav1.StatusReasonTimeout, metav1.StatusReasonServerTimeout, metav1.StatusReasonMethodNotAllowed, metav1.StatusReasonBadRequest:
		return string(reason)
	}
	return ""
}

// ends is for a drain that did not get through. A Pod whose eviction was accepted goes on stopping.
func (d *drainRun) ends(state resource.ActivityState, reason string) {
	now := time.Now().UTC().Format(time.RFC3339)
	for i := range d.phases {
		switch p := &d.phases[i]; p.State {
		case resource.ActivityRunning:
			p.State, p.Reason, p.Ended, p.Until = state, reason, now, ""
		case resource.ActivityWaiting:
			p.State = resource.ActivitySkipped
		}
	}
	for _, it := range d.pods {
		if it.state == resource.ActivityWaiting || it.state == resource.ActivityRunning && it.reason != "Terminating" {
			it.state = resource.ActivitySkipped
		}
	}
	d.changed = true
}

// done is for a drain that got through.
func (d *drainRun) done() {
	for i := range d.phases {
		if p := &d.phases[i]; p.State == resource.ActivityFailed { // What was refused is gone all the same.
			p.State, p.Reason = resource.ActivityRunning, ""
		}
	}
	d.begin("")
}

// waits says that something is left to be told, and that its time came.
func (d *drainRun) waits() bool { return d.changed && time.Since(d.told) >= drainRunEvery }

// drainEndWord is why a drain ended.
func drainEndWord(err error) string {
	if apierrors.HasStatusCause(err, policyv1.DisruptionBudgetCause) {
		return string(policyv1.DisruptionBudgetCause)
	}
	return refusalWord(err)
}

// due answers the run when it changed and may be told again. A host keeps the last one meanwhile.
func (d *drainRun) due(last bool) *resource.ActivityRun {
	if !d.changed || !last && time.Since(d.told) < drainRunEvery {
		return nil
	}
	d.changed, d.told = false, time.Now()
	out := &resource.ActivityRun{Phases: append([]resource.ActivityPhase(nil), d.phases...)}
	if evict := &out.Phases[1]; d.held() {
		evict.State, evict.Reason = resource.ActivityBlocked, string(policyv1.DisruptionBudgetCause)
	}
	counts := make(map[string]*resource.ActivityGroup, len(d.groups))
	out.Groups = make([]resource.ActivityGroup, len(d.groups))
	for i, g := range d.groups {
		out.Groups[i] = resource.ActivityGroup{
			ID: g.id, Title: g.owner.Name, Kind: g.owner.Kind, Phase: drainEvict, State: resource.ActivityWaiting,
			Resource: d.reference(ownerType[g.owner.APIVersion+" "+g.owner.Kind], g.namespace, g.owner.Name, string(g.owner.UID)),
		}
		counts[g.id] = &out.Groups[i]
	}
	for _, it := range d.pods {
		out.Items = append(out.Items, resource.ActivityItem{
			ID: string(it.pod.UID), Group: it.group, Title: it.pod.Name, State: it.state, Reason: it.reason, Message: it.message,
			Resource: d.reference("k8s:/pods", it.pod.Namespace, it.pod.Name, string(it.pod.UID)),
		})
		g := counts[it.group]
		if g == nil {
			continue
		}
		g.Total++
		switch it.state {
		case resource.ActivityDone:
			g.Done++
		case resource.ActivityFailed:
			g.Failed++
		}
		if drainRank[it.state] > drainRank[g.State] {
			g.State, g.Reason, g.Message = it.state, it.reason, it.message
		}
	}
	out.Groups = append(out.Groups, d.budgets()...)
	for i := range out.Groups {
		if g := &out.Groups[i]; g.State == resource.ActivityDone && g.Done < g.Total {
			g.State = resource.ActivityRunning // Others of it are still waiting.
		}
	}
	return out
}

// stuck says that nothing goes on: a budget holds every Pod that is left.
func (d *drainRun) stuck() bool {
	held := false
	for _, it := range d.pods {
		switch it.state {
		case resource.ActivityWaiting, resource.ActivityRunning:
			return false
		case resource.ActivityBlocked:
			held = true
		}
	}
	return held
}

// budgets are those that hold a Pod now, each with the way to it.
func (d *drainRun) budgets() (out []resource.ActivityGroup) {
	at := make(map[string]int)
	for _, it := range d.pods {
		if it.state != resource.ActivityBlocked || it.budget == "" {
			continue
		}
		id := "budget/" + it.pod.Namespace + "/" + it.budget
		i, known := at[id]
		if !known {
			i, at[id] = len(out), len(out)
			out = append(out, resource.ActivityGroup{
				ID: id, Title: it.budget, Kind: "PodDisruptionBudget", Phase: drainEvict, State: resource.ActivityBlocked, Message: it.message,
				Resource: d.reference("k8s:policy/poddisruptionbudgets", it.pod.Namespace, it.budget, ""),
			})
		}
		out[i].Total++
	}
	return out
}

// drainRank says which of its Pods a group stands as.
var drainRank = map[resource.ActivityState]int{
	resource.ActivityWaiting: 0, resource.ActivityDone: 1, resource.ActivitySkipped: 2, resource.ActivityRunning: 3,
	resource.ActivityBlocked: 4, resource.ActivityUnknown: 5, resource.ActivityFailed: 6,
}

// ownerType are the owners that have a page.
var ownerType = map[string]string{
	"apps/v1 Deployment": "k8s:apps/deployments", "apps/v1 ReplicaSet": "k8s:apps/replicasets", "apps/v1 StatefulSet": "k8s:apps/statefulsets", "apps/v1 DaemonSet": "k8s:apps/daemonsets",
	"batch/v1 Job": "k8s:batch/jobs",
}

func (d *drainRun) reference(typ, namespace, name, uid string) *resource.ResourceReference {
	if typ == "" {
		return nil
	}
	out := &resource.ResourceReference{Address: resource.ResourceAddress{
		Provider: d.node.Provider, Authority: d.node.Authority, Type: typ, ID: name,
		Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}},
	}}
	if uid != "" {
		out.Incarnation = &uid
	}
	return out
}
