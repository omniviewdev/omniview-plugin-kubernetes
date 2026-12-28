package resourcers

import (
	"context"
	"strconv"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// scaleStateAction is the read that fills the form of scale (`Descriptor.FormState`).
const scaleStateAction = "scale-state"

func scaleStateDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:           scaleStateAction,
		Label:        "Scale state",
		Description:  "The replicas a workload has and the bounds its autoscaler keeps",
		Icon:         "scaling",
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectRead,
		Group:        "scheduling",
		Order:        20,
		Hidden:       true,
		Follows:      &sdkaction.Follows{Self: true, Types: []string{"k8s:autoscaling/horizontalpodautoscalers"}, Where: sdkaction.FollowTarget},
		ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
	}
}

// scaleState says the replicas the workload of kind asks for, and the bounds of the one autoscaler that targets it. What cannot
// be read is left out: a person who may not list autoscalers is told of none, and of two it is said only that there are several.
func scaleState(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest, kind string) (resource.Value, error) {
	namespace, err := nativeRequestNamespace(input.Reference.Address.Scope)
	if err != nil {
		return resource.Value{}, err
	}
	name := input.Reference.Address.ID
	var replicas *int32
	switch kind {
	case "Deployment":
		workload, getErr := client.KubeClient.AppsV1().Deployments(namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return resource.Value{}, getErr
		}
		replicas = workload.Spec.Replicas
	case "StatefulSet":
		workload, getErr := client.KubeClient.AppsV1().StatefulSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return resource.Value{}, getErr
		}
		replicas = workload.Spec.Replicas
	}
	whole := func(n int32) *resource.Value {
		return &resource.Value{Kind: "int64", Int: strconv.FormatInt(int64(n), 10)}
	}
	field := resource.FieldState{Unit: "replicas"}
	if replicas != nil {
		field.Current = whole(*replicas)
		// The window says the number and the unit together.
		if *replicas == 1 {
			field.Unit = "replica"
		}
	}
	list, err := client.KubeClient.AutoscalingV2().HorizontalPodAutoscalers(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		if ctx.Err() != nil {
			return resource.Value{}, ctx.Err()
		}
	} else {
		found, several := -1, false
		for i, item := range list.Items {
			target := item.Spec.ScaleTargetRef
			group, groupErr := schema.ParseGroupVersion(target.APIVersion)
			if groupErr != nil || group.Group != "apps" || target.Kind != kind || target.Name != name {
				continue
			}
			if found >= 0 {
				several = true
				break
			}
			found = i
		}
		switch {
		case several:
			field.SetBy = "several autoscalers"
		case found >= 0:
			scaler := list.Items[found]
			minimum := int32(1)
			if scaler.Spec.MinReplicas != nil {
				minimum = *scaler.Spec.MinReplicas
			}
			field.Minimum, field.Maximum, field.SetBy = whole(minimum), whole(scaler.Spec.MaxReplicas), scaler.Name
		}
	}
	return resource.FormState{Fields: map[string]resource.FieldState{"replicas": field}}.Value()
}
