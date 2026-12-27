package resource

import (
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// nativeHealth is the health of an object of a kind, told from the state word that the list shows for it and the role of that word, with the object's conditions.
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
	case "progress":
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
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		text := func(key string) string {
			said, _ := condition[key].(string)
			return said
		}
		each := resourcev2.HealthCondition{Type: text("type"), Status: text("status"), Reason: text("reason"), Message: text("message")}
		if since, err := time.Parse(time.RFC3339, text("lastTransitionTime")); err == nil {
			each.LastTransitionTime = &since
		}
		health.Conditions = append(health.Conditions, each)
	}
	return health, nil
}
