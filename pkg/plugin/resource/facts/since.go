package facts

// A check counts from when the fault began: the time of the condition that says it, the time the field that makes it was last written, or the end of what had to
// end first (checks/README.md). Where an object states none of these the fact has no time and the check is unknown. The time an object was made is such a time only
// where the fault is as old as the object.

// readableTime is value where it is a time, and empty where it is not.
func readableTime(value any) string {
	if _, ok := timestamp(value); !ok {
		return ""
	}
	since, _ := value.(string)
	return since
}

// fieldSince is when the field at path was last written, by the object's managedFields: the latest time of the managers that hold it, or empty. A manager's time is
// that of its last write of any field it holds, so it can be later than the field's own, never earlier: a check then waits longer.
func fieldSince(metadata map[string]any, path ...string) string {
	managers, _ := metadata["managedFields"].([]any)
	latest := ""
	for _, value := range managers {
		manager, _ := value.(map[string]any)
		fields, _ := manager["fieldsV1"].(map[string]any)
		for _, step := range path {
			fields, _ = fields["f:"+step].(map[string]any)
		}
		if fields != nil {
			// The API writes every time in one form, so the later one is the greater text.
			latest = max(latest, readableTime(manager["time"]))
		}
	}
	return latest
}

// unreadySince is when a Pod's containers stopped being ready, or were first not: the change of ContainersReady to False, or of Ready where there is none.
func unreadySince(status map[string]any) string {
	conditions, _ := status["conditions"].([]any)
	since := ""
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["status"] != "False" {
			continue
		}
		switch condition["type"] {
		case "ContainersReady":
			return readableTime(condition["lastTransitionTime"])
		case "Ready":
			since = readableTime(condition["lastTransitionTime"])
		}
	}
	return since
}
