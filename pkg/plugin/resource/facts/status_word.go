package facts

import (
	"regexp"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// One word has one role across all kinds. Unknown words are plain text, not
// guesses at a role. Share the strings across observations, including the
// common words with no role (for example, a Job that is finishing).
type statusWord struct{ word, role *string }

var (
	progressRole = new("progress")
	errorRole    = new("error")
	initProgress = regexp.MustCompile(`^Init:[0-9]+/[0-9]+$`)
	statusWords  = func() map[string]statusWord {
		words := make(map[string]statusWord)
		add := func(role *string, names ...string) {
			for _, name := range names {
				words[name] = statusWord{&name, role}
			}
		}
		add(new("healthy"), "Succeeded", "Completed", "Available", "Complete", "Ready", "Active", "Bound", "Scaling active")
		add(new("running"), "Running")
		add(progressRole, "Pending", "ContainerCreating", "PodInitializing", "Terminating", "Progressing")
		add(new("attention"), "Unknown", "Partially ready", "Released", "Limited")
		add(errorRole, "CrashLoopBackOff", "Error", "Failed", "ImagePullBackOff", "ErrImagePull", "ErrImageNeverPull", "OOMKilled", "Evicted", "NotReady",
			"CreateContainerConfigError", "CreateContainerError", "RunContainerError", "InvalidImageName", "ContainerCannotRun", "DeadlineExceeded", "Unavailable", "Lost", "Unable to scale")
		add(new("stopped"), "Terminated", "Suspended", "Scaled to zero", "Paused", "Scheduling disabled")
		add(nil, "SchedulingGated", "FailureTarget", "SuccessCriteriaMet")
		return words
	}()
)

func statusOf(word string) statusWord {
	if word == "" || len(word) > resource.MaxFactTextBytes {
		return statusWord{}
	}
	if known, ok := statusWords[word]; ok {
		return known
	}
	// Init progress has its own syntax. Other Init: words inherit the
	// enclosed role, with an unknown init failure treated as an error.
	result := statusWord{word: new(word)}
	for strings.HasPrefix(word, "Init:") {
		if initProgress.MatchString(word) {
			result.role = progressRole
			return result
		}
		word = word[len("Init:"):]
		if known := statusWords[word]; known.role != nil {
			result.role = known.role
			return result
		}
		result.role = errorRole
	}
	if strings.HasPrefix(word, "Signal:") || strings.HasPrefix(word, "ExitCode:") {
		result.role = errorRole
	}
	return result
}

func putStatus(facts map[string]resource.FactValue, word string) {
	state := statusOf(word)
	if state.word != nil {
		facts[Status] = resource.FactValue{String: state.word}
	}
	if state.role != nil {
		facts[StatusRole] = resource.FactValue{String: state.role}
	}
}

// Namespaces, volumes and claims show the phase until deletion starts.
func phaseStatus(object map[string]any, facts map[string]resource.FactValue) {
	metadata, _ := object["metadata"].(map[string]any)
	if _, deleting := metadata["deletionTimestamp"].(string); deleting {
		putStatus(facts, "Terminating")
		return
	}
	status, _ := object["status"].(map[string]any)
	phase, _ := status["phase"].(string)
	putStatus(facts, phase)
}

func cronJobStatus(object map[string]any, facts map[string]resource.FactValue) {
	spec, ok := object["spec"].(map[string]any)
	if !ok {
		return
	}
	if suspended, _ := spec["suspend"].(bool); suspended {
		putStatus(facts, "Suspended")
	} else {
		putStatus(facts, "Active")
	}
}

// A Job's terminal conditions win over deletion. A request to suspend is not
// a suspension until the controller acknowledges it.
func jobStatus(object map[string]any, facts map[string]resource.FactValue) {
	_, hasSpec := object["spec"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	if !hasSpec || status == nil || len(conditions) > maxConditions {
		return
	}
	metadata, _ := object["metadata"].(map[string]any)
	_, deleting := metadata["deletionTimestamp"].(string)
	var failed, suspended, failing, succeeding bool
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["status"] != "True" {
			continue
		}
		switch condition["type"] {
		case "Complete":
			putStatus(facts, "Complete")
			return
		case "Failed":
			failed = true
		case "Suspended":
			suspended = true
		case "FailureTarget":
			failing = true
		case "SuccessCriteriaMet":
			succeeding = true
		}
	}
	switch {
	case failed:
		putStatus(facts, "Failed")
	case deleting:
		putStatus(facts, "Terminating")
	case suspended:
		putStatus(facts, "Suspended")
	case failing:
		putStatus(facts, "FailureTarget")
	case succeeding:
		putStatus(facts, "SuccessCriteriaMet")
	default:
		putStatus(facts, "Running")
	}
}

// Each condition's first report wins, independent of the order of the
// different conditions. Without a definite report there is no state word.
func autoscalerStatus(object map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	if len(conditions) > maxConditions {
		return
	}
	var able, active, limited string
	for i := len(conditions) - 1; i >= 0; i-- {
		condition, _ := conditions[i].(map[string]any)
		state, _ := condition["status"].(string)
		switch condition["type"] {
		case "AbleToScale":
			able = state
		case "ScalingActive":
			active = state
		case "ScalingLimited":
			limited = state
		}
	}
	switch {
	case able == "False" || active == "False":
		putStatus(facts, "Unable to scale")
	case limited == "True":
		putStatus(facts, "Limited")
	case active == "True":
		putStatus(facts, "Scaling active")
	}
}
