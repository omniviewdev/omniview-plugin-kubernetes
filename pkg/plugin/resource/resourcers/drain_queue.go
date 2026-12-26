package resourcers

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

const (
	// drainTimeout and drainLongest are the seconds that a drain has when nothing is said, and at most. The longest leaves
	// it the time to say what is left before the deadline of the action.
	drainTimeout = 600
	drainLongest = 21000
	// drainEvery is the pause before a Pod that a budget holds is asked for again, as kubectl has it.
	drainEvery = 5 * time.Second
	// drainBusy is the longest pause that a busy API server can ask for.
	drainBusy = 30 * time.Second
	// drainLastAnswer is how long the answer to a last request is waited for after the timeout.
	drainLastAnswer = 10 * time.Second
	// drainNamed is how many Pods the end of a drain names.
	drainNamed = 4
	// drainLastLook is how long the end of a drain waits for a last look at the Pods.
	drainLastLook = 2 * time.Second

	evictUnownedTitle = "Evict unowned Pods"
)

// drainTogether is how many evictions are on their way at once.
var drainTogether = 10

var (
	errDrainTimeout      = fmt.Errorf("the drain took too long: %w", context.DeadlineExceeded)
	errDrainNodeGone     = errors.New("the node was deleted during the drain")
	errDrainNodeReplaced = errors.New("node incarnation changed during drain")
	errDrainUncordoned   = errors.New("the node was uncordoned during the drain")
)

// drainNodeEnded says that the node is not the one any more that was cordoned for this drain.
func drainNodeEnded(err error) bool {
	return errors.Is(err, errDrainNodeGone) || errors.Is(err, errDrainNodeReplaced) || errors.Is(err, errDrainUncordoned)
}

// drainUnread is a read that failed. The next one can work: an API server can be away for a while.
type drainUnread struct{ error }

func (e drainUnread) Unwrap() error { return e.error }

// again says that another try can help. A login without the right does not get it by waiting.
func (e drainUnread) again() bool {
	return !apierrors.IsForbidden(e.error) && !apierrors.IsUnauthorized(e.error)
}

type queuedState int

const (
	podWaits   queuedState = iota // for its turn, for a budget or for the API server
	podStops                      // it was told to
	podGone                       // or another one has its name
	podEnded                      // by itself, before anybody told it to
	podRefused                    // and asking again does not help
	podUnknown                    // whether the eviction was taken
)

type queuedPod struct {
	pod            *corev1.Pod
	state          queuedState
	tried, evicted bool
	next           time.Time
	// err is why it was refused or got no answer, and operation what was asked.
	err       error
	operation string
	// conflicted says that the API server found another Pod under this name, and seen that one without an answer was
	// looked for.
	conflicted, seen bool
}

// drainAnswer is what one eviction came to.
type drainAnswer struct {
	disposition string
	err         error
	operation   string
}

// accepted is for a Pod that stops now, by this drain or because it was gone already.
func (it *queuedPod) accepted(run *drainRun, evicted bool) {
	it.state, it.evicted = podStops, evicted
	run.set(it.pod, resource.ActivityRunning, "Terminating", "")
}

// drainQueue is the Pods of a drain in their order.
type drainQueue struct {
	node string
	pods []*queuedPod
}

func (q *drainQueue) takes(pods []*corev1.Pod) {
	for _, pod := range pods {
		q.pods = append(q.pods, &queuedPod{pod: pod})
	}
}

func (q *drainQueue) count(state queuedState) (n int) {
	for _, it := range q.pods {
		if it.state == state {
			n++
		}
	}
	return n
}

// failure is the first Pod that is not asked for again and is still there.
func (q *drainQueue) failure() *queuedPod {
	for _, it := range q.pods {
		if it.state == podRefused || it.state == podUnknown {
			return it
		}
	}
	return nil
}

// due are the Pods to ask for now.
func (q *drainQueue) due(now time.Time) (out []*queuedPod) {
	for _, it := range q.pods {
		if it.state == podWaits && !now.Before(it.next) {
			out = append(out, it)
		}
	}
	return out
}

// open says that something can still happen to a Pod.
func (q *drainQueue) open() bool {
	return slices.ContainsFunc(q.pods, func(it *queuedPod) bool {
		return it.state == podWaits || it.state == podStops || it.state == podUnknown && !it.seen
	})
}

func (q *drainQueue) looksNoMore() {
	for _, it := range q.pods {
		it.seen = true
	}
}

// sees takes what is on the node now. It answers how many Pods are gone since, and how many ended by themselves.
func (q *drainQueue) sees(pods []corev1.Pod, run *drainRun) (removed, ended int) {
	there := make(map[types.UID]*corev1.Pod, len(pods))
	for i := range pods {
		there[pods[i].UID] = &pods[i]
	}
	for _, it := range q.pods {
		if it.state == podGone || it.state == podEnded {
			continue
		}
		current := there[it.pod.UID]
		// One whose eviction got no answer was evicted all the same, when it goes.
		unknown := it.state == podUnknown
		switch {
		case current == nil:
			it.state, it.evicted = podGone, it.evicted || unknown
			removed++
			run.set(it.pod, resource.ActivityDone, "", "")
		case it.state == podStops:
		case current.Status.Phase == corev1.PodSucceeded || current.Status.Phase == corev1.PodFailed:
			it.state = podEnded
			ended++
			run.set(it.pod, resource.ActivityDone, "Completed", "")
		case current.DeletionTimestamp != nil:
			it.accepted(run, unknown)
		default:
			it.seen = true
		}
	}
	return removed, ended
}

// next is when to look again: in a second while a Pod stops or got no answer, or else when the first one is asked for
// again.
func (q *drainQueue) next(now time.Time) time.Time {
	next := now.Add(drainBusy)
	for _, it := range q.pods {
		at := now.Add(time.Second)
		if it.state == podWaits {
			at = it.next
		} else if it.state != podStops && (it.state != podUnknown || it.seen) {
			continue
		}
		if at.Before(next) {
			next = at
		}
	}
	return next
}

// drainAgain is when to ask for a Pod again, or nothing when that does not help.
func drainAgain(err error) time.Duration {
	switch {
	case apierrors.HasStatusCause(err, policyv1.DisruptionBudgetCause), apierrors.HasStatusCause(err, corev1.NamespaceTerminatingCause):
		return drainEvery // The namespace deletes the Pod itself.
	case !apierrors.IsTooManyRequests(err):
		return 0
	}
	if seconds, ok := apierrors.SuggestsClientDelay(err); ok && seconds > 0 {
		return min(time.Duration(seconds)*time.Second, drainBusy)
	}
	return drainEvery
}

// says is how far a drain came that did not get through.
func (q *drainQueue) says(cordoned bool) string {
	evicted, all := 0, 0
	var left []string
	for _, it := range q.pods {
		if it.evicted {
			evicted++
		}
		if it.state != podEnded {
			all++
		}
		if it.state != podGone && it.state != podEnded {
			left = append(left, it.pod.Namespace+"/"+it.pod.Name)
		}
	}
	verb := " were"
	if evicted == 1 || all == 1 {
		verb = " was"
	}
	out := strconv.Itoa(evicted) + " of " + podsSay(all) + verb + " evicted."
	if len(left) != 0 {
		out += " Left: " + namesSay(left) + "."
	}
	if cordoned {
		out += " Node " + q.node + " stays cordoned."
	}
	return out
}

// unanswered says how many evictions nobody knows the fate of.
func (q *drainQueue) unanswered() string {
	if n := q.count(podUnknown); n != 0 {
		return "Eviction of " + podsSay(n) + " got no answer."
	}
	return ""
}

// whyEnded says why in our own words. The text of the API server is not repeated. A host shows some 40 characters and cuts
// the rest, so what matters comes first, and the node has its name in the title.
func (q *drainQueue) whyEnded(err error) string {
	refused := q.count(podRefused)
	switch {
	case errors.Is(err, errDrainNodeGone):
		return "The node was deleted during the drain."
	case errors.Is(err, errDrainNodeReplaced):
		return "The node was replaced by another one of its name."
	case errors.Is(err, errDrainUncordoned):
		return "Somebody uncordoned the node during the drain."
	case refused != 0 && drainEndWord(err) != "":
		return "Eviction of " + podsSay(refused) + " refused: " + drainEndWord(err) + "."
	case refused != 0:
		return "Eviction of " + podsSay(refused) + " refused."
	case q.count(podUnknown) != 0:
		return q.unanswered()
	}
	return "The drain could not go on."
}

// drainEarlySays is why a drain ended before its Pods were chosen, and how it leaves the node.
func drainEarlySays(err error, word, node string, cordoning, cordoned bool) string {
	why := "."
	if word != "" {
		why = ": " + word + "."
	}
	left := " Nothing was changed."
	switch {
	case cordoned:
		left = " Node " + node + " stays cordoned."
	case cordoning && drainMutationDisposition(err) != "":
		return "Node " + node + " may be cordoned now. The answer of the API server was lost."
	case cordoning && word != "Stopped":
		return "Could not cordon the node" + why
	}
	if word == "Stopped" {
		return "Stopped." + left
	}
	return "Pods could not be read" + why + left
}

// unownedSay names the Pods that nothing starts again. The first two have to do, as a host cuts the rest.
func unownedSay(names []string) string {
	if len(names) == 1 {
		return names[0] + " has no owner that starts it again."
	}
	first := strings.Join(names[:2], ", ")
	if more := len(names) - 2; more > 0 {
		first += ", +" + strconv.Itoa(more)
	}
	return first + " have no owner that starts them again."
}

// scratchSay names the Pods whose emptyDir data a drain would delete.
func scratchSay(names []string) string {
	verb := " keep data in an emptyDir, which would go with them."
	if len(names) == 1 {
		verb = " keeps data in an emptyDir, which would go with it."
	}
	return namesSay(names) + verb + " \"Delete emptyDir data\" evicts such Pods."
}

// namesSay names a few and counts the others.
func namesSay(names []string) string {
	more := len(names) - drainNamed
	if more <= 0 {
		return strings.Join(names, ", ")
	}
	return strings.Join(names[:drainNamed], ", ") + " and " + strconv.Itoa(more) + " " + map[bool]string{true: "other", false: "others"}[more == 1]
}

func podsSay(n int) string {
	if n == 1 {
		return "1 Pod"
	}
	return strconv.Itoa(n) + " Pods"
}

func durationSays(d time.Duration) string {
	n, unit := int(d/time.Second), "second"
	switch {
	case d%time.Hour == 0:
		n, unit = int(d/time.Hour), "hour"
	case d%time.Minute == 0:
		n, unit = int(d/time.Minute), "minute"
	}
	if n != 1 {
		unit += "s"
	}
	return strconv.Itoa(n) + " " + unit
}
