package networker

import (
	"context"
	"slices"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
)

// maxWorkloadsRead bounds each list of what may be behind a Service. Where there are more, it is not known what is wanted.
const maxWorkloadsRead = 500

// atZero reports whether a workload is scaled to 0. One that does not say how many it wants has one, and a kind without the field is never at 0.
func atZero(workload *unstructured.Unstructured) bool {
	replicas, found, err := unstructured.NestedInt64(workload.Object, "spec", "replicas")
	return err == nil && found && replicas == 0
}

// behind is what a workload of the namespace makes pods with, and whether it wants none.
type behind struct {
	template map[string]string
	none     bool
}

// noneBehind reports whether every workload whose pods the selector of a Service finds is scaled to 0. It is false where there is none, or where one kind
// could not be read whole: then it is not known. A Job that is over is none of them.
func noneBehind(ctx context.Context, clientset kubernetes.Interface, namespace, selector string) bool {
	wanted, err := labels.Parse(selector)
	if err != nil {
		return false
	}
	all := metav1.ListOptions{Limit: maxWorkloadsRead}
	// There are many old ReplicaSets, and their controllers give them the labels of their pods.
	selected := metav1.ListOptions{Limit: maxWorkloadsRead, LabelSelector: selector}
	apps := clientset.AppsV1()
	found := false
	for _, read := range []func() ([]behind, bool){
		func() ([]behind, bool) {
			list, err := apps.Deployments(namespace).List(ctx, all)
			return workloadsOf(list, err, func(l *appsv1.DeploymentList) []appsv1.Deployment { return l.Items }, func(d *appsv1.Deployment) behind {
				return behind{d.Spec.Template.Labels, isZero(d.Spec.Replicas)}
			})
		},
		func() ([]behind, bool) {
			list, err := apps.StatefulSets(namespace).List(ctx, all)
			return workloadsOf(list, err, func(l *appsv1.StatefulSetList) []appsv1.StatefulSet { return l.Items }, func(s *appsv1.StatefulSet) behind {
				return behind{s.Spec.Template.Labels, isZero(s.Spec.Replicas)}
			})
		},
		func() ([]behind, bool) {
			list, err := apps.DaemonSets(namespace).List(ctx, all)
			return workloadsOf(list, err, func(l *appsv1.DaemonSetList) []appsv1.DaemonSet { return l.Items }, func(d *appsv1.DaemonSet) behind {
				return behind{d.Spec.Template.Labels, false}
			})
		},
		func() ([]behind, bool) {
			list, err := apps.ReplicaSets(namespace).List(ctx, selected)
			return workloadsOf(list, err, func(l *appsv1.ReplicaSetList) []appsv1.ReplicaSet { return l.Items }, func(r *appsv1.ReplicaSet) behind {
				return behind{r.Spec.Template.Labels, isZero(r.Spec.Replicas)}
			})
		},
		func() ([]behind, bool) {
			list, err := clientset.CoreV1().ReplicationControllers(namespace).List(ctx, all)
			return workloadsOf(list, err, func(l *corev1.ReplicationControllerList) []corev1.ReplicationController { return l.Items }, func(r *corev1.ReplicationController) behind {
				if r.Spec.Template == nil {
					return behind{nil, true}
				}
				return behind{r.Spec.Template.Labels, isZero(r.Spec.Replicas)}
			})
		},
		func() ([]behind, bool) {
			list, err := clientset.BatchV1().Jobs(namespace).List(ctx, all)
			return workloadsOf(list, err, func(l *batchv1.JobList) []batchv1.Job { return slices.DeleteFunc(l.Items, jobOver) }, func(j *batchv1.Job) behind {
				return behind{j.Spec.Template.Labels, false}
			})
		},
	} {
		workloads, whole := read()
		if !whole {
			return false
		}
		for _, each := range workloads {
			if !wanted.Matches(labels.Set(each.template)) {
				continue
			}
			if !each.none {
				return false
			}
			found = true
		}
	}
	return found
}

// workloadsOf is what the list holds, and whether that is all there is.
func workloadsOf[L metav1.ListInterface, T any](list L, err error, items func(L) []T, of func(*T) behind) ([]behind, bool) {
	if err != nil || list.GetContinue() != "" {
		return nil, false
	}
	held := items(list)
	workloads := make([]behind, len(held))
	for i := range held {
		workloads[i] = of(&held[i])
	}
	return workloads, true
}

func isZero(replicas *int32) bool { return replicas != nil && *replicas == 0 }

func jobOver(job batchv1.Job) bool {
	return slices.ContainsFunc(job.Status.Conditions, func(c batchv1.JobCondition) bool {
		return (c.Type == batchv1.JobComplete || c.Type == batchv1.JobFailed) && c.Status == corev1.ConditionTrue
	})
}
