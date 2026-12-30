package resourcers

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
)

// scaleStateAction is the read that fills the form of scale (`Descriptor.FormState`).
const scaleStateAction = "scale-state"

// autoscalerWait is how much of the time of a preview the read of the autoscalers may take.
const autoscalerWait = 3 * time.Second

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
	scaler, several, err := autoscalerOf(ctx, client.KubeClient, namespace, kind, name)
	switch {
	case err != nil:
		if ctx.Err() != nil {
			return resource.Value{}, ctx.Err()
		}
	case several:
		field.SetBy = "several autoscalers"
	case scaler != nil:
		field.Minimum, field.Maximum, field.SetBy = whole(leastReplicas(scaler)), whole(scaler.Spec.MaxReplicas), scaler.Name
	}
	return resource.FormState{Fields: map[string]resource.FieldState{"replicas": field}}.Value()
}

// autoscalerOf is the one autoscaler that targets the workload of kind, nil where there is none, or that there are several.
func autoscalerOf(ctx context.Context, client kubernetes.Interface, namespace, kind, name string) (scaler *autoscalingv2.HorizontalPodAutoscaler, several bool, err error) {
	list, err := client.AutoscalingV2().HorizontalPodAutoscalers(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, false, err
	}
	for i := range list.Items {
		target := list.Items[i].Spec.ScaleTargetRef
		group, groupErr := schema.ParseGroupVersion(target.APIVersion)
		if groupErr != nil || group.Group != "apps" || target.Kind != kind || target.Name != name {
			continue
		}
		if scaler != nil {
			return nil, true, nil
		}
		scaler = &list.Items[i]
	}
	return scaler, false, nil
}

// leastReplicas is the lower bound of an autoscaler: one, where it names none.
func leastReplicas(scaler *autoscalingv2.HorizontalPodAutoscaler) int32 {
	if scaler.Spec.MinReplicas == nil {
		return 1
	}
	return *scaler.Spec.MinReplicas
}

// scaleWarnings are what a dry run of a scale says beyond its patch: who else sets the replicas, and what becomes of the number asked for.
// Nothing is said where the autoscalers cannot be read, or not in autoscalerWait.
func scaleWarnings(ctx context.Context, client kubernetes.Interface, namespace, kind, name string, replicas int32) []string {
	ctx, cancel := context.WithTimeout(ctx, autoscalerWait)
	defer cancel()
	scaler, several, err := autoscalerOf(ctx, client, namespace, kind, name)
	switch {
	case err != nil:
		return nil
	case several:
		return []string{"Several autoscalers target this workload"}
	case scaler == nil:
		return nil
	}
	least, most := leastReplicas(scaler), scaler.Spec.MaxReplicas
	keeps := fmt.Sprintf(" keeps %d to %d replicas", least, most)
	switch {
	case replicas == 0 && least > 0:
		keeps += ", but does nothing at 0" // Kubernetes turns it off there.
	case replicas < least:
		keeps += fmt.Sprintf(" and will change %d to %d", replicas, least)
	case replicas > most:
		keeps += fmt.Sprintf(" and will change %d to %d", replicas, most)
	default:
		keeps += " and can change this again"
	}
	who := "Autoscaler " + scaler.Name
	if len(who)+len(keeps) > sdkaction.MaxPreviewTextBytes {
		who = "An autoscaler"
	}
	return []string{who + keeps}
}
