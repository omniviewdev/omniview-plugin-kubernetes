package resource

import (
	"fmt"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// nativeHealth is the health of an object of a kind, told from the state word that the list shows for it and the role of that word, with the object's conditions.
// An agent reads it, so where the word says less than the object of what is wrong the object wins: nothing at fault is told healthy.
func nativeHealth(group, resourceName string, body resourcev2.Value) (*resourcev2.ResourceHealth, error) {
	native, err := resourcev2.NativeFromValue(body)
	if err != nil {
		return nil, err
	}
	object, ok := native.(map[string]any)
	if !ok {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Kubernetes health body must be an object")
	}
	word, role, ok := facts.StatusOf(group, resourceName, object)
	if !ok {
		return nil, resourcev2.NewError("UNSUPPORTED", "Resource type does not assess native health")
	}
	health := &resourcev2.ResourceHealth{Status: resourcev2.HealthUnknown, Reason: word}
	switch role {
	case "healthy", "running", "stopped":
		health.Status = resourcev2.HealthHealthy
	case "progress", "info":
		// "info" is the word of one that is being deleted and has not been so for long.
		health.Status = resourcev2.HealthDegraded
	case "attention":
		// "Unknown" needs a look, and is not known to be degraded.
		if word != "Unknown" {
			health.Status = resourcev2.HealthDegraded
		}
	case "error":
		health.Status = resourcev2.HealthUnhealthy
	}
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	switch {
	case group == "" && resourceName == "pods":
		podHealth(health, status)
	case group == "" && resourceName == "nodes":
		nodeHealth(health, conditions)
	case group == "apps":
		replicaHealth(health, resourceName, object)
	}
	for _, value := range conditions {
		each, _ := value.(map[string]any)
		text := func(key string) string {
			said, _ := each[key].(string)
			return said
		}
		one := resourcev2.HealthCondition{Type: text("type"), Status: text("status"), Reason: text("reason"), Message: text("message")}
		if since, err := time.Parse(time.RFC3339, text("lastTransitionTime")); err == nil {
			one.LastTransitionTime = &since
		}
		health.Conditions = append(health.Conditions, one)
	}
	return health, nil
}

// podHealth holds a Pod to its phase, its readiness and its gates: a failed one is unhealthy whatever word it has, a running one that is not ready is degraded,
// and one that a scheduling gate holds is pending.
func podHealth(health *resourcev2.ResourceHealth, status map[string]any) {
	switch status["phase"] {
	case "Failed":
		health.Status = resourcev2.HealthUnhealthy
	case "Running":
		// Anything but True: Unknown is a kubelet that has stopped answering.
		if ready := condition(status, "Ready"); ready != nil && ready["status"] != "True" {
			degrade(health)
		}
	case "Pending":
		if condition(status, "PodScheduled")["reason"] == "SchedulingGated" {
			health.Status = resourcev2.HealthPending
		}
	}
}

// nodeHealth degrades a Node that is short of memory, disk or process ids, which its word does not say, and names what it is short of.
func nodeHealth(health *resourcev2.ResourceHealth, conditions []any) {
	var short []string
	for _, value := range conditions {
		each, _ := value.(map[string]any)
		switch each["type"] {
		case "MemoryPressure", "DiskPressure", "PIDPressure":
			if each["status"] == "True" {
				kind, _ := each["type"].(string)
				short = append(short, kind)
			}
		}
	}
	if len(short) != 0 {
		degrade(health)
		health.Message = strings.Join(short, ", ")
	}
}

// replicaHealth says the counts of a workload, and tells one whose update is held on purpose healthy once all its replicas are there and all that are not held are updated.
func replicaHealth(health *resourcev2.ResourceHealth, resourceName string, object map[string]any) {
	spec, _ := object["spec"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	desired := number(spec, "replicas", 1)
	switch resourceName {
	case "deployments":
		health.Message = fmt.Sprintf("%d/%d replicas available", number(status, "availableReplicas", 0), desired)
	case "statefulsets":
		health.Message = fmt.Sprintf("%d/%d replicas ready", number(status, "readyReplicas", 0), desired)
	case "daemonsets":
		health.Message = fmt.Sprintf("%d/%d nodes ready", number(status, "numberReady", 0), number(status, "desiredNumberScheduled", 0))
	}
	// "Progressing" is all replicas there and not all of the new revision: what a partition or OnDelete holds so until a person moves it.
	strategy, _ := spec["updateStrategy"].(map[string]any)
	rolling, _ := strategy["rollingUpdate"].(map[string]any)
	// A partition holds the replicas below it: those above it are to be updated, and while they are not the rollout is under way.
	partition := number(rolling, "partition", 0)
	held := strategy["type"] == "OnDelete" || partition > 0 && number(status, "updatedReplicas", 0) >= desired-partition
	if health.Reason == "Progressing" && resourceName != "deployments" && held {
		health.Status = resourcev2.HealthHealthy
	}
}

// degrade makes a healthy answer degraded, and leaves a worse one.
func degrade(health *resourcev2.ResourceHealth) {
	if health.Status == resourcev2.HealthHealthy {
		health.Status = resourcev2.HealthDegraded
	}
}

// condition is the condition of a status of one type, or nil.
func condition(status map[string]any, kind string) map[string]any {
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		if each, _ := value.(map[string]any); each["type"] == kind {
			return each
		}
	}
	return nil
}

// number is a count of an object, or otherwise where it says none. JSON's numbers are floats here.
func number(object map[string]any, key string, otherwise int64) int64 {
	switch value := object[key].(type) {
	case int64:
		return value
	case float64:
		return int64(value)
	}
	return otherwise
}
