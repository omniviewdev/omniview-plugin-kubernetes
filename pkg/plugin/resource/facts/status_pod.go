package facts

import (
	"strconv"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The phase and the word are different facts. Phase follows deletion even for
// a finished Pod. The word follows kubectl's STATUS (printPod, v1.35), which
// keeps a terminal reason. Read the regular containers once for all three of
// the word, readiness and restarts.
func podStatus(object map[string]any, facts map[string]resource.FactValue) {
	metadata, _ := object["metadata"].(map[string]any)
	spec, _ := object["spec"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	deleted, _ := metadata["deletionTimestamp"].(string)
	phase, _ := status["phase"].(string)
	if deleted != "" {
		facts[Phase] = resource.FactValue{String: statusWords["Terminating"].word}
	} else if word := statusOf(phase).word; word != nil {
		facts[Phase] = resource.FactValue{String: word}
	}
	if ms, ok := timestamp(status["startTime"]); ok {
		facts[StartedAt] = numberFact(ms)
	}
	// The Ready CONDITION, which readiness gates can hold false while every container is ready. A Pod that reports none has no fact: unknown, never false.
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["type"] == "Ready" {
			facts[PodReady] = resource.BoolFact(condition["status"] == "True")
			break
		}
	}
	state := podStateOf(spec, status, phase, deleted != "")
	containers, _ := status["containerStatuses"].([]any)
	countContainers := len(containers) <= maxContainers
	if len(containers) > 0 && (countContainers || state.readContainers) {
		wanted, _ := spec["containers"].([]any)
		allReady := len(containers) >= len(wanted)
		// A sum of some containers' restarts is not the Pod's. A container that is made again keeps its status, and its count with it.
		reported := allReady
		var restarts int64
		// kubectl reads in reverse: the first container has the last word.
		for i := len(containers) - 1; i >= 0; i-- {
			container, _ := containers[i].(map[string]any)
			ready, _ := container["ready"].(bool)
			if countContainers {
				allReady = allReady && ready
				n, ok := count(container, "restartCount")
				_, said := container["restartCount"]
				reported = reported && said && ok
				restarts += n
			}
			if state.readContainers {
				state.observe(container, ready)
			}
		}
		if countContainers {
			if reported {
				facts[Restarts] = numberFact(restarts)
			}
			if allReady {
				facts[Ready] = readyFact
			} else {
				facts[Ready] = notReadyFact
			}
		}
	}
	putStatus(facts, state.word())
}

type podState struct {
	reason, failure                string
	readContainers, ready, running bool
}

func podStateOf(spec, status map[string]any, phase string, deleting bool) podState {
	reason, _ := status["reason"].(string)
	switch {
	case deleting && reason == "NodeLost":
		return podState{reason: "Unknown"}
	case deleting && phase != "Succeeded" && phase != "Failed":
		return podState{reason: "Terminating"}
	case reason == "":
		reason = phase
	}
	conditions, _ := status["conditions"].([]any)
	var ready, initialized bool
	for i := len(conditions) - 1; i >= 0; i-- {
		condition, _ := conditions[i].(map[string]any)
		switch condition["type"] {
		case "PodScheduled":
			if condition["reason"] == "SchedulingGated" {
				reason = "SchedulingGated"
			}
		case "Ready":
			ready = ready || condition["status"] == "True"
		case "Initialized":
			initialized = condition["status"] == "True"
		}
	}
	if init := initReason(spec, status); init != "" {
		return podState{reason: init, ready: ready, readContainers: initialized}
	}
	return podState{reason: reason, ready: ready, readContainers: true}
}

// A started native sidecar does not delay the app containers. Match it by
// name, not by the relative positions of the spec and the status.
func initReason(spec, status map[string]any) string {
	statuses, _ := status["initContainerStatuses"].([]any)
	if len(statuses) == 0 {
		return ""
	}
	containers, _ := spec["initContainers"].([]any)
	var restartable map[string]bool
	for i, value := range statuses {
		container, _ := value.(map[string]any)
		state, _ := container["state"].(map[string]any)
		terminated, _ := state["terminated"].(map[string]any)
		exit, _ := integer(terminated["exitCode"])
		if terminated != nil && exit == 0 {
			continue
		}
		if name, ok := container["name"].(string); ok && container["started"] == true {
			// Only a started init container needs a lookup in the spec.
			if restartable == nil {
				restartable = restartableNames(containers)
			}
			if restartable[name] {
				continue
			}
		}
		if terminated != nil {
			return "Init:" + stoppedReason(terminated, exit)
		}
		waiting, _ := state["waiting"].(map[string]any)
		if reason, _ := waiting["reason"].(string); reason != "" && reason != "PodInitializing" {
			return "Init:" + reason
		}
		return "Init:" + strconv.Itoa(i) + "/" + strconv.Itoa(len(containers))
	}
	return ""
}

func restartableNames(containers []any) map[string]bool {
	names := make(map[string]bool)
	for _, value := range containers {
		container, _ := value.(map[string]any)
		if name, ok := container["name"].(string); ok && container["restartPolicy"] == "Always" {
			names[name] = true
		}
	}
	return names
}

func stoppedReason(terminated map[string]any, exit int64) string {
	if reason, _ := terminated["reason"].(string); reason != "" {
		return reason
	}
	if signal, _ := integer(terminated["signal"]); signal != 0 {
		return "Signal:" + strconv.FormatInt(signal, 10)
	}
	return "ExitCode:" + strconv.FormatInt(exit, 10)
}

func (p *podState) observe(container map[string]any, ready bool) {
	state, _ := container["state"].(map[string]any)
	if state == nil {
		return
	}
	waiting, _ := state["waiting"].(map[string]any)
	if reason, _ := waiting["reason"].(string); reason != "" {
		p.reason = reason
	} else if terminated, ok := state["terminated"].(map[string]any); ok {
		exit, _ := integer(terminated["exitCode"])
		p.reason = stoppedReason(terminated, exit)
		if exit != 0 {
			p.failure = p.reason
		}
	} else if _, running := state["running"].(map[string]any); ready && running {
		p.running = true
	}
}

// One completed container must not hide a running or failed sibling.
func (p *podState) word() string {
	if p.reason == "Completed" {
		switch {
		case p.running && p.ready:
			return "Running"
		case p.failure != "":
			return p.failure
		case p.running:
			return "NotReady"
		}
	}
	return p.reason
}
