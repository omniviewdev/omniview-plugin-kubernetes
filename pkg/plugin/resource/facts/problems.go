package facts

import (
	"cmp"
	"slices"
	"time"
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The facts of what stops a Pod, one for each cause, which the checks of the plugin read in place of the Pod. A Pod that nothing stops has none, and no name
// of what it is of either: a healthy Pod costs a check nothing and its facts nothing. Each holds the time that says for how long, which the check judges, so
// that a fact changes only when the Pod does. What a finding says of one holds nothing that changes while the problem stays, such as the count of restarts: a
// host ends a snooze by that.
const (
	ImagePull       = "imagePull"
	ContainerConfig = "containerConfig"
	CrashLoop       = "crashLoop"
	OOMKilled       = "oomKilled"
	Unschedulable   = "unschedulable"
	NotReady        = "notReady"
)

var problemFields = func() []resource.FactField {
	fields := []resource.FactField{
		{Name: ImagePull, Description: "A container whose image cannot be pulled: container, image, reason and, as since, when its containers stopped being ready."},
		{Name: ContainerConfig, Description: "A container that cannot be created or run: container, detail and, as since, when its containers stopped being ready; causeType, causeName and causeState where a Secret or ConfigMap it takes is missing or holds no such key."},
		{Name: CrashLoop, Description: "A container that was started three times or more and stopped for another reason than memory: container and, as since, its last end."},
		{Name: OOMKilled, Description: "A container that was started twice or more and last stopped for want of memory: container and, as since, its last end."},
		{Name: Unschedulable, Description: "A Pod that no node can take: detail and, as since, since when; causeType, causeName and causeState where a claim of a volume is missing."},
		{Name: NotReady, Description: "A running Pod that is not ready while none of its containers is stopped or still starting: detail and, as since, since when."},
		{Name: StuckCreating, Description: "A scheduled Pod whose containers are still to be made, with no cause of its own: container and, as since, since it was scheduled."},
		{Name: StuckTerminating, Description: "A Pod that is being deleted: its finalizers and, as since, when its grace time ends."},
		{Name: FailedPod, Description: "A Pod that failed and that nothing starts again, or that was evicted: reason and, as since, when it ended."},
		{Name: OwnerKind, Description: "Kind of what a Pod with a problem is of: its controller, or the Deployment or Rollout above its ReplicaSet."},
		{Name: OwnerName, Description: "Name of what a Pod with a problem is of."},
	}
	for i := range fields {
		fields[i].Kind, fields[i].Track = resource.FactKindStringMap, resource.FactTrackNone
		if fields[i].Name == OwnerKind || fields[i].Name == OwnerName {
			fields[i].Kind = resource.FactKindString
		}
	}
	return fields
}()

// podProblems puts the facts of what stops a Pod. One that is being deleted can only fail to go away, one that failed can only be left over, and one that
// succeeded is stopped by nothing.
func podProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	phase, _ := status["phase"].(string)
	switch {
	case metadata["deletionTimestamp"] != nil:
		stuckTerminating(metadata, facts)
		return
	case phase == "Failed":
		failedPod(status, metadata, facts)
		return
	case phase == "Succeeded":
		return
	}
	found := false
	put := func(name string, values map[string]string) {
		for key, value := range values {
			if key == "since" && value == "" {
				delete(values, key)
				continue
			}
			values[key] = factText(value)
		}
		facts[name], found = resource.StringMapFact(values), true
	}
	missing := func(name string) bool { _, ok := facts[name]; return !ok }
	var crashed, killed loop
	// Init containers first: what stops a Pod early stops it there.
	for _, field := range [...]string{"initContainerStatuses", "containerStatuses"} {
		statuses, _ := status[field].([]any)
		if len(statuses) > maxContainers {
			continue
		}
		for _, value := range statuses {
			container, _ := value.(map[string]any)
			state, _ := container["state"].(map[string]any)
			waiting, _ := state["waiting"].(map[string]any)
			last, _ := container["lastState"].(map[string]any)
			ended, _ := last["terminated"].(map[string]any)
			stopped, _ := state["terminated"].(map[string]any)
			reason := text(waiting, "reason")
			// A command that cannot be run is one problem, whether the kubelet is trying it or waiting to: it is not a loop besides.
			if state["running"] == nil && (reason == "RunContainerError" || text(ended, "reason") == "StartError" || text(stopped, "reason") == "StartError") {
				if missing(ContainerConfig) {
					put(ContainerConfig, map[string]string{"container": text(container, "name"), "detail": "the runtime cannot run its command.", "since": unreadySince(status)})
				}
				continue
			}
			switch reason {
			case "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull":
				// The kubelet says these two by turns of one image that it cannot get.
				if reason == "ErrImagePull" {
					reason = "ImagePullBackOff"
				}
				if missing(ImagePull) {
					put(ImagePull, map[string]string{"container": text(container, "name"), "image": text(container, "image"), "reason": reason, "since": unreadySince(status)})
				}
			case "CreateContainerConfigError", "CreateContainerError":
				if missing(ContainerConfig) {
					// The words of a missing Secret or ConfigMap are the same each time; the runtime's may name the attempt.
					detail := text(waiting, "message")
					if reason != "CreateContainerConfigError" || detail == "" {
						detail = "the runtime cannot create it."
					}
					values := map[string]string{"container": text(container, "name"), "detail": detail, "since": unreadySince(status)}
					if reason == "CreateContainerConfigError" {
						configCause(object, container, detail, values)
					}
					put(ContainerConfig, values)
				}
			}
			restarts, _ := count(container, "restartCount")
			if restarts < 2 {
				continue
			}
			// A container that ended for good is in no loop, whatever is said of the run before.
			if stopped != nil {
				if exit, _ := count(stopped, "exitCode"); !startsAgain(object, field, text(container, "name"), exit) {
					continue
				}
			}
			// The kubelet removes the run before a container's current one when it likes, and then says nothing of it: the last end is the one that state says, and of a
			// container that runs again, the start of this run is as close to it as is told.
			if ended == nil {
				ended = stopped
			}
			since := text(ended, "finishedAt")
			if running, _ := state["running"].(map[string]any); ended == nil {
				since = text(running, "startedAt")
			}
			switch {
			case since == "":
			case text(ended, "reason") == "OOMKilled":
				killed.add(text(container, "name"), since, currentMemoryLoop)
			case restarts >= 3:
				crashed.add(text(container, "name"), since, currentLoop)
			}
		}
	}
	for _, told := range [...]struct {
		name string
		loop loop
	}{{OOMKilled, killed}, {CrashLoop, crashed}} {
		if told.loop.since != "" {
			put(told.name, map[string]string{"container": told.loop.container, "since": told.loop.since})
		}
	}
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["type"] != "PodScheduled" || condition["status"] != "False" || condition["reason"] != "Unschedulable" {
			continue
		}
		if since := text(condition, "lastTransitionTime"); since != "" {
			detail := text(condition, "message")
			if detail == "" {
				detail = "Unschedulable"
			}
			values := map[string]string{"detail": detail, "since": since}
			claimCause(object, detail, values)
			put(Unschedulable, values)
		}
		break
	}
	if phase == "Pending" && !found {
		if container, since, ok := stuckCreating(object, status); ok {
			values := map[string]string{"container": container}
			if since != "" {
				values["since"] = since
			}
			put(StuckCreating, values)
		}
	}
	if phase == "Running" {
		spec, _ := object["spec"].(map[string]any)
		if detail, since := notReady(status, text(spec, "nodeName")); since != "" {
			put(NotReady, map[string]string{"detail": detail, "since": since})
		}
	}
	if found {
		podOwner(metadata, facts)
	}
}

// How long after its last end a loop is current, as the checks of a crash loop and of a memory loop count it, in milliseconds.
const (
	currentLoop       = int64(10 * time.Minute / time.Millisecond)
	currentMemoryLoop = int64(time.Hour / time.Millisecond)
)

// loop is what one fact says of the containers of a Pod that keep ending: the name of one, and the latest end of any, so that it is current while any of them is.
type loop struct {
	container, since string
	named, latest    int64
}

// add takes one that ended at since. The first is named, unless a later one ended more than a current loop lasts after it: an old loop must not stand for a current one.
func (l *loop) add(container, since string, current int64) {
	at, _ := timestamp(since)
	if l.since == "" || at-l.named > current {
		l.container, l.named = container, at
	}
	if l.since == "" || at > l.latest {
		l.since, l.latest = since, at
	}
}

// startsAgain says that the kubelet starts the container again after it ended with this exit code: a rule of the container matches the code, or its restart policy,
// its own and else the Pod's, says so. An init container takes the Pod's Always as OnFailure. A sidecar is started again only while a regular container is still
// to end.
func startsAgain(object map[string]any, field, name string, exit int64) bool {
	spec, _ := object["spec"].(map[string]any)
	init := field == "initContainerStatuses"
	kind := "containers"
	if init {
		kind = "initContainers"
	}
	declared, _ := spec[kind].([]any)
	var own map[string]any
	for _, value := range declared {
		if container, _ := value.(map[string]any); container["name"] == name {
			own = container
			break
		}
	}
	if init && own["restartPolicy"] == "Always" {
		return stillToEnd(object)
	}
	rules, _ := own["restartPolicyRules"].([]any)
	for _, value := range rules {
		rule, _ := value.(map[string]any)
		codes, _ := rule["exitCodes"].(map[string]any)
		values, _ := codes["values"].([]any)
		listed := slices.ContainsFunc(values, func(value any) bool { code, ok := integer(value); return ok && code == exit })
		if codes["operator"] == "In" && listed || codes["operator"] == "NotIn" && !listed {
			return true
		}
	}
	policy := text(own, "restartPolicy")
	if policy == "" {
		policy = cmp.Or(text(spec, "restartPolicy"), "Always")
		if init && policy == "Always" {
			policy = "OnFailure"
		}
	}
	return policy == "Always" || policy == "OnFailure" && exit != 0
}

// stillToEnd says that a regular container of the Pod runs, waits or is started again: its sidecars run as long as one does.
func stillToEnd(object map[string]any) bool {
	status, _ := object["status"].(map[string]any)
	statuses, _ := status["containerStatuses"].([]any)
	for _, value := range statuses {
		container, _ := value.(map[string]any)
		state, _ := container["state"].(map[string]any)
		stopped, _ := state["terminated"].(map[string]any)
		if stopped == nil {
			return true
		}
		if exit, _ := count(stopped, "exitCode"); startsAgain(object, "containerStatuses", text(container, "name"), exit) {
			return true
		}
	}
	return len(statuses) == 0
}

// notReady is what keeps a running Pod from being ready where nothing else says it, and since when: the latest of the Ready condition's change and of the start of
// a running container, so that the time its init containers took is not counted. It says nothing of a Pod that is starting (a container whose startup probe has
// not passed) or finishing, or of one with a container that is not running, which has causes and checks of its own. Where no container says that it is the one, the
// detail names the Pod's node: it is what such Pods share when a node is lost.
func notReady(status map[string]any, node string) (detail, since string) {
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["type"] == "Ready" && condition["status"] == "False" {
			since = text(condition, "lastTransitionTime")
			break
		}
	}
	if since == "" {
		return "", ""
	}
	seen := false
	// An init container that runs in a running Pod is one that stays beside the others.
	for _, field := range [...]string{"initContainerStatuses", "containerStatuses"} {
		statuses, _ := status[field].([]any)
		if len(statuses) > maxContainers {
			return "", ""
		}
		for _, value := range statuses {
			container, _ := value.(map[string]any)
			state, _ := container["state"].(map[string]any)
			running, ok := state["running"].(map[string]any)
			if !ok {
				// An init container that has run to its end is done with.
				if field == "initContainerStatuses" && container["ready"] == true {
					continue
				}
				return "", ""
			}
			if container["started"] == false {
				return "", ""
			}
			// The API writes every time in one form, so the later one is the greater text.
			since = max(since, text(running, "startedAt"))
			seen = true
			if detail == "" && container["ready"] != true {
				detail = "Container " + text(container, "name") + " is not ready."
			}
		}
	}
	if !seen {
		return "", ""
	}
	if detail == "" {
		detail = "The Pod is not ready."
		if node != "" {
			detail = "The Pod on node " + node + " is not ready."
		}
	}
	return factText(detail), since
}

func text(object map[string]any, key string) string {
	value, _ := object[key].(string)
	return value
}

// factText is value cut to what a fact holds, between two characters.
func factText(value string) string {
	if len(value) <= resource.MaxFactTextBytes {
		return value
	}
	const cut = "…"
	end := resource.MaxFactTextBytes - len(cut)
	for !utf8.RuneStart(value[end]) {
		end--
	}
	return value[:end] + cut
}
