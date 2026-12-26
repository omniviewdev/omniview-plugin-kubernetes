package networker

import (
	"context"
	"errors"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The ends of a workload that no pod comes from any more.
var (
	errWorkloadDeleted = errors.New("Workload deleted") //nolint:staticcheck // A sentence that a person reads, as those of a pod.
	errJobFinished     = errors.New("Job finished")     //nolint:staticcheck // As above.
)

// workload is what a forward finds its pods by.
type workload struct {
	objects  dynamic.ResourceInterface
	resource schema.GroupResource
	key      string
	name     string
	// selector finds its pods. One that was made anew may have another, as a Job always has.
	selector string
}

// workloadOf is the workload of a resource key such as "k8s:apps/deployments". Every kind that is forwarded is served as v1.
func workloadOf(client dynamic.Interface, resourceKey, namespace, name, selector string) *workload {
	group, resource, _ := strings.Cut(strings.TrimPrefix(resourceKey, "k8s:"), "/")
	kind := schema.GroupVersionResource{Group: group, Version: "v1", Resource: resource}
	return &workload{objects: client.Resource(kind).Namespace(namespace), resource: kind.GroupResource(), key: resourceKey, name: name, selector: selector}
}

// pod is the pod to forward to now. The workload is read first, because it may select others than when the forward started: another version of it may be
// switched to while pods of the old one run, and one that was made anew under the name is gone on with. One that is over ends the forward once none of its
// pods runs.
func (w *workload) pod(ctx context.Context, clientset kubernetes.Interface, namespace string) (string, error) {
	over, err := w.read(ctx)
	if loginFailed(err) {
		// The list would run the login command once more.
		return "", err
	}
	name, err := resolveBackingPod(ctx, clientset, namespace, w.selector)
	if over != nil && errors.Is(err, errNoRunningPod) {
		return "", over
	}
	return name, err
}

// read takes the selector that the workload has now, and says why no pod comes from it any more, or nil while one may. A workload that could not be read
// keeps the selector it had.
func (w *workload) read(ctx context.Context) (over, failed error) {
	object, err := w.objects.Get(ctx, w.name, metav1.GetOptions{})
	switch {
	case missing(err, w.resource, w.name):
		return errWorkloadDeleted, nil
	case err != nil:
		return nil, err
	}
	if data, err := resourcev2.ValueFromNative(object.Object); err == nil {
		if selector, err := extractPodSelector(w.key, &data); err == nil {
			w.selector = selector
		}
	}
	if w.resource.Resource == "jobs" && finished(object) {
		return errJobFinished, nil
	}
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
