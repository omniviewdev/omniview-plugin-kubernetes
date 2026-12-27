package networker

import (
	"context"
	"errors"
	"fmt"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	live "github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/utils"
)

// forwardEnd is why a forward of a workload ends, as the person reads it. No further try follows one.
type forwardEnd string

func (e forwardEnd) Error() string { return string(e) }

const (
	errWorkloadDeleted  = forwardEnd("Workload deleted")
	errJobFinished      = forwardEnd("Job finished")
	errPortNotInService = forwardEnd("Port not in Service")
	// errPortNotOnPod ends a forward only when no pod of its tries has the port.
	errPortNotOnPod = forwardEnd("Port not on Pod")
	errNoPodForLong = forwardEnd("No running Pod")
	errScaledToZero = forwardEnd("Scaled to 0")
	errLoginFailed  = forwardEnd("Login failed")
	errUnreachable  = forwardEnd("Cluster not reachable")
)

// workload is what a forward finds its pods by.
type workload struct {
	objects  dynamic.ResourceInterface
	resource schema.GroupResource
	key      string
	name     string
	// selector finds its pods. One that was made anew may have another, as a Job always has.
	selector string
	// remote is the port that was asked for, and target what it is on a pod: a Service may lead to another now.
	remote int32
	target containerPort
	// served says that the Service has had the port, and portName what it calls it, if anything.
	served   bool
	portName string
	// zero says that it was scaled to 0 when it was read last.
	zero bool
}

// workloadOf is the workload of a resource key such as "k8s:apps/deployments". Every kind that is forwarded is served as v1.
func workloadOf(client dynamic.Interface, resourceKey, namespace, name, selector string, remote int32, data *resourcev2.Value) *workload {
	group, resource, _ := strings.Cut(strings.TrimPrefix(resourceKey, "k8s:"), "/")
	kind := schema.GroupVersionResource{Group: group, Version: "v1", Resource: resource}
	w := &workload{
		objects: client.Resource(kind).Namespace(namespace), resource: kind.GroupResource(), key: resourceKey, name: name,
		selector: selector, remote: remote, target: containerPort{number: remote},
	}
	w.takePort(data)
	return w
}

// takePort takes where the port leads that is in data now. It is false for a Service that had the port and has it no more: another one is never taken in its
// place. A port that has a name is followed by it when its number changes.
func (w *workload) takePort(data *resourcev2.Value) bool {
	if w.key != "k8s:/services" {
		return true
	}
	ports, _ := utils.TaggedField(data, "spec", "ports")
	target, name, ok := servicePort(ports.List, w.portName, w.remote)
	if !ok {
		return !w.served
	}
	w.target, w.portName, w.served = target, name, true
	return true
}

// pod is the pod to forward to now. The workload is read first, because it may select others than when the forward started: another version of it may be
// switched to while pods of the old one run, and one that was made anew under the name is gone on with. One that is over ends the forward once none of its
// pods runs.
func (w *workload) pod(ctx context.Context, clientset kubernetes.Interface, namespace string) (string, error) {
	over, err := w.read(ctx)
	if apierrors.IsUnauthorized(err) {
		// client-go gets a new login after it hands out the refusal of the old one.
		over, err = w.read(ctx)
	}
	if errors.Is(over, errPortNotInService) {
		return "", over
	}
	if loginFailed(err) {
		// The list would run the login command once more.
		return "", err
	}
	if w.selector == "" {
		if over == nil {
			over = errNoRunningPod
		}
		return "", over
	}
	known := err == nil
	name, err := resolveBackingPod(ctx, clientset, namespace, w.selector)
	if !errors.Is(err, errNoRunningPod) {
		return name, err
	}
	if over != nil {
		return "", over
	}
	if known && !errors.Is(err, errPodStarting) && (w.zero || w.key == "k8s:/services" && noneBehind(ctx, clientset, namespace, w.selector)) {
		err = fmt.Errorf("%w: %w", errNoneWanted, err)
	}
	return "", err
}

// read takes the selector and the port that the workload has now, and says why the forward ends, or nil while it may go on. A workload that could not be read
// keeps those it had.
func (w *workload) read(ctx context.Context) (over, failed error) {
	w.zero = false
	object, err := w.objects.Get(ctx, w.name, metav1.GetOptions{})
	switch {
	case live.Missing(err, w.resource, w.name):
		return errWorkloadDeleted, nil
	case err != nil:
		return nil, err
	}
	if data, err := resourcev2.ValueFromNative(object.Object); err == nil {
		if selector, err := extractPodSelector(w.key, &data); err == nil || object.GetUID() != "" {
			// A Service whose selector was taken away selects nothing, and a list without one would find every pod.
			w.selector = selector
			if !w.takePort(&data) {
				return errPortNotInService, nil
			}
		}
	}
	if w.resource.Resource == "jobs" && finished(object) {
		return errJobFinished, nil
	}
	w.zero = atZero(object)
	return nil, nil
}

func finished(job *unstructured.Unstructured) bool {
	conditions, _, _ := unstructured.NestedSlice(job.Object, "status", "conditions")
	for _, each := range conditions {
		condition, _ := each.(map[string]any)
		if (condition["type"] == "Complete" || condition["type"] == "Failed") && condition["status"] == "True" {
			return true
		}
	}
	return false
}
