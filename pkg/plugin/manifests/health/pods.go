package health

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Cause is why one Pod does not serve.
type Cause struct {
	Pod string
	// Container is empty when no container is the reason, and Init says that it is an init container.
	Container string
	Init      bool
	// Reason is the word of Kubernetes, and Message a sentence without anything that a program wrote.
	Reason, Message, Image string
	// Why is one of the fixed sentences of this package, or nothing. LastEnd is the reason of the last run that ended.
	Why, LastEnd string
	Restarts     int64
	// ExitCode is of the last run that ended, when Exited says that there was one.
	ExitCode int64
	Exited   bool
	// Since is when the Pod stopped being ready, or its creation when it never was.
	Since string
	// Problem is false for a Pod that is only starting or stopping.
	Problem bool
	// Ended says that the Pod is over, or that its container ended the last time it ran.
	Ended bool
	// Starting is a Pod that was never ready.
	Starting bool
}

// Lost is a Pod that was ready and is not any more. One that stops was told to.
func (c Cause) Lost() bool { return !c.Starting && c.Reason != "Terminating" }

// Words for a container that has not started yet, which is no problem.
var starting = []string{"", "ContainerCreating", "PodInitializing"}

// CauseOf answers false for a Pod that is ready or that finished its work.
func CauseOf(pod *unstructured.Unstructured) (Cause, bool) {
	phase := text(mapAt(pod.Object, "status"), "phase")
	ready := conditionOf(pod, "Ready")
	if phase == "Succeeded" || ready.status == "True" && pod.GetDeletionTimestamp() == nil {
		return Cause{}, false
	}
	out := Cause{Pod: pod.GetName(), Since: ready.since}
	if out.Since == "" {
		if created := pod.GetCreationTimestamp(); !created.IsZero() {
			out.Since = created.UTC().Format(time.RFC3339)
		}
	}
	if pod.GetDeletionTimestamp() != nil {
		out.Reason = "Terminating"
		return out, true
	}
	out.Starting = neverReady(pod, ready.since)
	best := out
	for _, kind := range []struct {
		statuses, specs string
		init            bool
	}{{"initContainerStatuses", "initContainers", true}, {"containerStatuses", "containers", false}} {
		for _, item := range listAt(pod.Object, "status", kind.statuses) {
			status, _ := item.(map[string]any)
			found := out.container(status, kind.init)
			if found.Reason == "" || best.Problem || best.Reason != "" && !found.Problem {
				continue
			}
			found.Image = imageOf(pod, kind.specs, found.Container)
			found.Message, found.Why = found.explain(status)
			best = found
		}
	}
	if best.Problem {
		best.Ended = best.Exited
		return best, true
	}
	if scheduled := conditionOf(pod, "PodScheduled"); scheduled.status == "False" {
		out.Reason, out.Message, out.Problem = word(scheduled.reason), scheduling(scheduled.message), true
		return out, true
	}
	if phase == "Failed" || phase == "Unknown" {
		status := mapAt(pod.Object, "status")
		out.Reason, out.Message, out.Problem, out.Ended = cmp.Or(word(text(status, "reason")), phase), message(text(status, "message")), true, phase == "Failed"
		return out, true
	}
	if best.Reason == "" {
		best.Reason, best.Message = cmp.Or(word(ready.reason), "NotReady"), message(ready.message)
	}
	return best, true
}

// neverReady compares the time of the condition with the start of the Pod: the kubelet sets both at once, and the
// condition again when it changes.
func neverReady(pod *unstructured.Unstructured, since string) bool {
	changed, err := time.Parse(time.RFC3339, since)
	started, missing := time.Parse(time.RFC3339, text(mapAt(pod.Object, "status"), "startTime"))
	return err != nil || missing == nil && changed.Sub(started) <= 2*time.Second
}

func mapAt(fields map[string]any, path ...string) map[string]any {
	value, _, _ := unstructured.NestedFieldNoCopy(fields, path...)
	out, _ := value.(map[string]any)
	return out
}

func whole(fields map[string]any, name string) (int64, bool) {
	n, ok, err := unstructured.NestedInt64(fields, name)
	return n, ok && err == nil
}

// container answers without a reason for a container that is as it should be.
func (c Cause) container(status map[string]any, init bool) Cause {
	c.Container, c.Init = text(status, "name"), init
	c.Restarts, _ = whole(status, "restartCount")
	waiting, terminated := mapAt(status, "state", "waiting"), mapAt(status, "state", "terminated")
	ended := terminated
	if ended == nil {
		ended = mapAt(status, "lastState", "terminated")
	}
	c.ExitCode, c.Exited = whole(ended, "exitCode")
	c.LastEnd = word(text(ended, "reason"))
	switch {
	case waiting != nil:
		reason := text(waiting, "reason")
		c.Reason, c.Problem = cmp.Or(word(reason), "Waiting"), !slices.Contains(starting, reason)
	case terminated != nil && c.ExitCode != 0:
		c.Reason, c.Problem = cmp.Or(word(text(terminated, "reason")), "Error"), true
	case terminated == nil && !init && status["ready"] == false:
		// It runs, and its probe has not said yes. That is a problem once it was started again for it.
		c.Reason, c.Problem = "ContainersNotReady", c.Restarts > 0
	}
	return c
}

func imageOf(pod *unstructured.Unstructured, specs, name string) string {
	for _, item := range listAt(pod.Object, "spec", specs) {
		if fields, _ := item.(map[string]any); text(fields, "name") == name {
			if image := text(fields, "image"); len(image) <= 2*253 {
				return image
			}
		}
	}
	return ""
}

var (
	absent = regexp.MustCompile(`^(?i:secret|configmap) "[a-z0-9.-]{1,253}" not found$`)
	// What a failed pull is about, the most telling first.
	pulls = []struct{ holds, told string }{
		{"no such host", "The host of the registry was not found."},
		{"unauthorized", "The registry refused the login."},
		{"authentication required", "The registry refused the login."},
		{"denied", "The registry refused access, or has no such image."},
		{"not found", "The registry has no such image."},
		{"manifest unknown", "The registry has no such image."},
		{"toomanyrequests", "The registry refused more pulls for now."},
		{"x509", "The certificate of the registry was not accepted."},
		{"timeout", "The registry did not answer in time."},
		{"connection refused", "The registry refused the connection."},
	}
)

// explain never quotes a program: what a container wrote when it ended can hold anything.
func (c Cause) explain(status map[string]any) (says, why string) {
	told := text(mapAt(status, "state", "waiting"), "message")
	switch c.Reason {
	case "ImagePullBackOff", "ErrImagePull", "ErrImageNeverPull", "InvalidImageName", "ImageInspectError", "RegistryUnavailable":
		out := "The image could not be pulled."
		if c.Image != "" {
			out = `The image "` + c.Image + `" could not be pulled.`
		}
		for _, pull := range pulls {
			if strings.Contains(told, pull.holds) {
				return out + " " + pull.told, pull.told
			}
		}
		return out, ""
	case "ContainersNotReady":
		return "The container runs and does not report that it is ready.", ""
	}
	if c.Exited && c.ExitCode != 0 {
		out := "The container ended with exit code " + strconv.FormatInt(c.ExitCode, 10)
		if c.LastEnd != "" && c.LastEnd != "Error" {
			out += " (" + c.LastEnd + ")"
		}
		return out + ".", ""
	}
	if absent.MatchString(told) {
		return told, ""
	}
	return message(told), ""
}

var (
	nodes  = regexp.MustCompile(`^[0-9]{1,6}/[0-9]{1,6} nodes are available`)
	chosen = regexp.MustCompile(`\{[^{}]*\}`)
	plain  = regexp.MustCompile(`^[A-Za-z0-9 /:.,()'*-]{1,1000}$`)
)

// scheduling tells the sentence of the scheduler without the taints and names that it quotes.
func scheduling(told string) string {
	if out := chosen.ReplaceAllString(told, "*"); plain.MatchString(out) && nodes.MatchString(out) {
		return out
	}
	if first := nodes.FindString(told); first != "" {
		return first + ". " + withheld
	}
	return message(told)
}

// Worst picks the Pod that explains a workload best: a named problem before waiting, then the one that
// is down for the longest time.
func Worst(causes []Cause) Cause {
	return slices.MinFunc(causes, func(a, b Cause) int {
		if a.Problem != b.Problem {
			if a.Problem {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.Since, b.Since), cmp.Compare(a.Pod, b.Pod))
	})
}

// Explain takes what its Pods say into a verdict. A Pod with a named problem ends the hope that the
// workload only needs time; whether it still serves is said by its counts.
func (v Verdict) Explain(cause Cause) Verdict {
	if !cause.Problem || v.Word == Ready || v.Word == ScaledToZero {
		return v
	}
	if v.Word == Progressing && v.Counted && v.Ready < v.Desired {
		v.Word = Degraded
	}
	v.Problem = true
	return v
}

// Restarts counts how often the containers of a Pod were started again.
func Restarts(pod *unstructured.Unstructured) (total int64) {
	for _, statuses := range []string{"initContainerStatuses", "containerStatuses"} {
		for _, item := range listAt(pod.Object, "status", statuses) {
			status, _ := item.(map[string]any)
			n, _ := whole(status, "restartCount")
			total += n
		}
	}
	return total
}

// LogOf says which log of a container is about its last end: the current one until it starts again, and then the previous
// one. ended is zero for a container that only runs. It answers false for one that never ran.
func LogOf(pod *unstructured.Unstructured, container string) (previous bool, ended time.Time, ok bool) {
	for _, statuses := range []string{"initContainerStatuses", "containerStatuses"} {
		for _, item := range listAt(pod.Object, "status", statuses) {
			status, _ := item.(map[string]any)
			if text(status, "name") != container {
				continue
			}
			now, last := mapAt(status, "state", "terminated"), mapAt(status, "lastState", "terminated")
			switch {
			case now != nil:
				last = now
			case last != nil:
				previous = true
			default:
				return false, time.Time{}, mapAt(status, "state", "running") != nil
			}
			ended, _ = time.Parse(time.RFC3339, text(last, "finishedAt"))
			return previous, ended, true
		}
	}
	return false, time.Time{}, false
}

// Crashed answers the container that ended after since and runs again, with how it ended, and since when it runs. Its
// state alone says nothing of that: without a probe it is ready for the seconds until it ends once more.
func Crashed(pod *unstructured.Unstructured, since time.Time) (last Cause, up time.Time, ok bool) {
	for _, statuses := range []string{"initContainerStatuses", "containerStatuses"} {
		for _, item := range listAt(pod.Object, "status", statuses) {
			status, _ := item.(map[string]any)
			started, err := time.Parse(time.RFC3339, text(mapAt(status, "state", "running"), "startedAt"))
			ended, missing := time.Parse(time.RFC3339, text(mapAt(status, "lastState", "terminated"), "finishedAt"))
			if err != nil || missing != nil || ended.Before(since.Truncate(time.Second)) || ok && started.Before(up) {
				continue
			}
			last, up, ok = Cause{Pod: pod.GetName()}.container(status, statuses == "initContainerStatuses"), started, true
		}
	}
	return last, up, ok
}
