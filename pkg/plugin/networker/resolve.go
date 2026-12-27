package networker

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/remoteerr"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"slices"
	"strconv"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// extractPodSelector is the label selector by which the workload in resourceData finds its pods, as the API server reads it. Service and
// ReplicationController have labels alone (spec.selector), and every other workload a whole selector, with its expressions. One that is
// empty is refused: it would find every pod of the namespace.
func extractPodSelector(resourceKey string, resourceData *resourcev2.Value) (string, error) {
	invalid := func(format string) (string, error) {
		return "", resourcev2.NewError("INVALID_REQUEST", fmt.Sprintf(format, resourceKey))
	}
	spec, ok := utils.TaggedField(resourceData, "spec")
	if !ok || spec.Kind != "map" {
		return invalid("resource %q has no spec")
	}
	var wanted metav1.LabelSelector
	raw := spec.Map["selector"]
	switch resourceKey {
	case "k8s:/services", "k8s:/replicationcontrollers":
		wanted.MatchLabels = toStringMap(raw.Map)
	case "k8s:apps/deployments", "k8s:apps/replicasets", "k8s:apps/statefulsets", "k8s:apps/daemonsets", "k8s:batch/jobs":
		wanted.MatchLabels = toStringMap(raw.Map["matchLabels"].Map)
		for _, each := range raw.Map["matchExpressions"].List {
			expression := metav1.LabelSelectorRequirement{Key: each.Map["key"].String, Operator: metav1.LabelSelectorOperator(each.Map["operator"].String)}
			for _, value := range each.Map["values"].List {
				expression.Values = append(expression.Values, value.String)
			}
			wanted.MatchExpressions = append(wanted.MatchExpressions, expression)
		}
	default:
		return invalid("unsupported resource type for pod resolution: %q")
	}
	selector, err := metav1.LabelSelectorAsSelector(&wanted)
	if err != nil {
		return invalid("resource %q has a selector that is not valid")
	}
	if selector.Empty() {
		return invalid("resource %q has no selector for its pods")
	}
	return selector.String(), nil
}

// errNoRunningPod is a workload that has no pod to forward to now.
var errNoRunningPod = errors.New("no running pod")

// errPodStarting is an errNoRunningPod where a pod is there and does not run yet.
var errPodStarting = errors.New("a pod is starting")

// errNoneWanted is an errNoRunningPod where none is meant to run: what makes the pods is scaled to 0.
var errNoneWanted = errors.New("no pod is wanted")

// resolveBackingPod lists pods matching the label selector and returns the name
// of the first Running pod. Pods are sorted by readiness (ready first), then by
// creation time (newest first) to prefer fresh pods during rollouts.
func resolveBackingPod(ctx context.Context, clientset kubernetes.Interface, namespace, labelSelector string) (string, error) {
	pods, err := clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: labelSelector,
	})
	if err != nil {
		return "", remoteerr.Sanitize(fmt.Sprintf("list pods with selector %q", labelSelector), err)
	}

	type candidate struct {
		name    string
		created metav1.Time
		ready   bool
	}

	var candidates []candidate
	none := errNoRunningPod
	for _, p := range pods.Items {
		if p.Status.Phase == corev1.PodPending {
			none = fmt.Errorf("%w: %w", errNoRunningPod, errPodStarting)
		}
		if p.Status.Phase != "Running" {
			continue // expected: only Running pods can back a tunnel
		}
		var ready bool
		for _, c := range p.Status.Conditions {
			if c.Type == corev1.PodReady && c.Status == corev1.ConditionTrue {
				ready = true
				break
			}
		}
		candidates = append(candidates, candidate{
			name:    p.Name,
			created: p.CreationTimestamp,
			ready:   ready,
		})
	}

	if len(candidates) == 0 {
		trace.SpanFromContext(ctx).AddEvent("backing_pod_none_running", trace.WithAttributes(
			attribute.Int("pods_listed", len(pods.Items)),
		))
		return "", fmt.Errorf("%w: %w", resourcev2.NewError("UNAVAILABLE", fmt.Sprintf("no running pods found matching selector %q", labelSelector)), none)
	}

	slices.SortFunc(candidates, func(a, b candidate) int {
		// Ready pods first.
		if a.ready != b.ready {
			if a.ready {
				return -1
			}
			return 1
		}
		// Newest first.
		return cmp.Compare(b.created.UnixNano(), a.created.UnixNano())
	})

	trace.SpanFromContext(ctx).AddEvent("backing_pod_resolved", trace.WithAttributes(
		attribute.Int("pods_listed", len(pods.Items)),
		attribute.Int("candidates", len(candidates)),
		attribute.Bool("selected_ready", candidates[0].ready),
	))
	return candidates[0].name, nil
}

// containerPort is the container port a workload forward reaches: a number, or the name of a containerPort that only the pod that backs
// the forward can turn into a number.
type containerPort struct {
	number int32
	name   string
}

// targetOf is where a forward of the workload in data goes on a pod: for a Service what spec.ports says of the port, and the port itself for all others.
func targetOf(resourceKey string, data *resourcev2.Value, remotePort int32) containerPort {
	ports, ok := utils.TaggedField(data, "spec", "ports")
	if resourceKey != "k8s:/services" || !ok || ports.Kind != "list" {
		return containerPort{number: remotePort}
	}
	return resolveServiceTargetPort(ports.List, remotePort)
}

// resolveServiceTargetPort maps a service port to the container port it
// reaches using the service's spec.ports array. A named targetPort is returned
// by name, as kubectl looks it up in the pod. If no matching port is found or
// targetPort is absent, the service port is the container port, as kubectl does.
func resolveServiceTargetPort(servicePorts []resourcev2.Value, remotePort int32) containerPort {
	if target, _, ok := servicePort(servicePorts, "", remotePort); ok {
		return target
	}
	return containerPort{number: remotePort}
}

// servicePort finds the port called name in a Service, or else the one of that number, and says where it leads and what it is called now.
func servicePort(ports []resourcev2.Value, name string, number int32) (target containerPort, called string, ok bool) {
	for _, entry := range ports {
		if entry.Kind != "map" {
			continue
		}
		port, isPort := nativePort(entry.Map["port"])
		if !isPort {
			continue
		}
		named := name != "" && entry.Map["name"].String == name
		if !named && (ok || port != number) {
			continue
		}
		called, ok, target = entry.Map["name"].String, true, containerPort{number: port}
		if to := entry.Map["targetPort"]; to.Kind == "string" && to.String != "" {
			target = containerPort{name: to.String}
		} else if to, isNumber := nativePort(to); isNumber {
			target = containerPort{number: to}
		}
		if named {
			break
		}
	}
	return target, called, ok
}

// portOnPod returns the number of the container port on pod. A numbered port is its own number; a named one is the TCP containerPort of
// that name in the pod's containers, and a pod without it is an error, not the service port, which would reach whatever else listens on it.
func portOnPod(pod *corev1.Pod, target containerPort) (int32, error) {
	if target.name == "" {
		return target.number, nil
	}
	for _, container := range pod.Spec.Containers {
		for _, port := range container.Ports {
			if port.Name == target.name && (port.Protocol == "" || port.Protocol == corev1.ProtocolTCP) {
				return port.ContainerPort, nil
			}
		}
	}
	return 0, resourcev2.NewError("NOT_FOUND", fmt.Sprintf("pod %q has no TCP container port named %q", pod.Name, target.name))
}

// resolvePodPort is portOnPod for the pod that is named podName, which it reads only when the port is named.
func resolvePodPort(ctx context.Context, clientset kubernetes.Interface, namespace, podName string, target containerPort) (int32, error) {
	if target.name == "" {
		return target.number, nil
	}
	pod, err := clientset.CoreV1().Pods(namespace).Get(ctx, podName, metav1.GetOptions{})
	if err != nil {
		return 0, err
	}
	return portOnPod(pod, target)
}

func nativePort(value resourcev2.Value) (int32, bool) {
	var text string
	switch value.Kind {
	case "int64":
		text = value.Int
	case "uint64":
		text = value.Uint
	default:
		return 0, false
	}
	port, err := strconv.ParseInt(text, 10, 32)
	return int32(port), err == nil && port > 0 && port <= 65535
}

// toStringMap extracts only tagged strings from a label selector.
func toStringMap(m map[string]resourcev2.Value) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		if v.Kind == "string" {
			out[k] = v.String
		}
	}
	return out
}
