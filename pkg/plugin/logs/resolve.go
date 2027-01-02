package logs

import (
	"context"
	"fmt"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
)

// errAnotherIncarnation refuses a resource that is another object by now than the one that was named.
var errAnotherIncarnation = resourcev2.NewError("NOT_FOUND", "The resource is another object by now.")

// subject is what a session reads the logs of: a resource of the cluster.
type subject struct {
	resource  string
	name      string
	namespace string
	// incarnation is the UID that the resource was named with, and empty where it was named with none. Another object of
	// the name is not the resource.
	incarnation string
}

// engine lists, and follows, the sources of a subject.
type engine struct {
	log   logging.Logger
	clock timeutil.Clock
	// jitter spreads the delay of a backoff; nil: by up to a fifth either way, at random (defaultJitter).
	jitter func(time.Duration) time.Duration
}

// following is the sources of a subject as they are now, and the means to follow them.
type following struct {
	// sources is the catalog at the time of the list.
	sources []siglogs.LogSource
	// catalog is the catalog that run keeps up to date.
	catalog *catalog
	// run follows the cluster, and sends what changes to out, until ctx ends. It closes out.
	run func(ctx context.Context, out chan<- siglogs.SourceEvent)
}

// open lists the sources of the subject. It does not follow them: run does.
//
// A workload is read for its UID and its selector, and its pods are listed by the selector; the
// catalog keeps the ones it controls. A Deployment's pods belong to its ReplicaSets, so those are
// listed first, by the same selector. A Pod is listed by its name, which is one request and no read of
// the Pod itself.
//
// What the session needs of the user's role is to list and watch pods. A workload that cannot be read
// is taken from the data the session was opened with, and the ReplicaSets of a Deployment, when they
// cannot be listed or watched, are done without (a feed that is given up).
func (e *engine) open(ctx context.Context, client kubernetes.Interface, s subject) (*following, error) {
	var (
		uid   types.UID
		feeds []*feed
	)
	if s.resource == resourcePods {
		opts := metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector("metadata.name", s.name).String()}
		feeds = []*feed{podFeed(client, s.namespace, opts)}
	} else {
		var selector *metav1.LabelSelector
		var err error
		if uid, selector, err = workloadOf(ctx, client, s); err != nil {
			return nil, err
		}
		if s.incarnation != "" && string(uid) != s.incarnation {
			return nil, errAnotherIncarnation
		}
		parsed, err := metav1.LabelSelectorAsSelector(selector)
		if err != nil {
			return nil, fmt.Errorf("failed to parse selector: %w", err)
		}
		opts := metav1.ListOptions{LabelSelector: parsed.String()}
		if s.resource == resourceDeployments {
			feeds = append(feeds, replicaSetFeed(client, s.namespace, opts))
		}
		if s.resource == resourceCronJobs {
			feeds = append(feeds, jobFeed(client, s.namespace))
		}
		feeds = append(feeds, podFeed(client, s.namespace, opts))
	}

	cat := newCatalog(s.resource, s.name, uid)
	if read := readingOf(ctx); read != nil {
		cat.note = func(source string, pod types.UID) { read.note(podSourceOf(s, source), pod) }
	}
	if s.resource == resourcePods {
		cat.uid = types.UID(s.incarnation)
	}
	followed := make([]*feed, 0, len(feeds))
	versions := make([]string, 0, len(feeds))
	for _, f := range feeds {
		l, err := f.list(ctx)
		if err != nil {
			if f.denied != nil && apierrors.IsForbidden(err) {
				e.giveUp(ctx, f, s.namespace, err)
				f.denied(cat)
				continue
			}
			return nil, fmt.Errorf("failed to list %s: %w", f.name, err)
		}
		l.reset(cat)
		followed = append(followed, f)
		versions = append(versions, l.version)
	}
	// A Pod resource lists by name: the one that has it may not be the one that was named.
	if pod := cat.pods[s.name]; s.resource == resourcePods && s.incarnation != "" && pod != nil && string(pod.uid) != s.incarnation {
		return nil, errAnotherIncarnation
	}
	var replaced func(context.Context) bool
	if s.resource != resourcePods {
		replaced = func(ctx context.Context) bool { return e.replaced(ctx, client, s, uid) }
	}
	return &following{
		sources: cat.sources(),
		catalog: cat,
		run: func(ctx context.Context, out chan<- siglogs.SourceEvent) {
			e.follow(ctx, cat, followed, versions, s.namespace, replaced, out)
		},
	}, nil
}

// replaced says whether the workload of the subject is no longer the one with this UID: it was deleted,
// or deleted and made again under its name, which gives it another UID and leaves nothing that the
// catalog follows. It is a fresh read of the workload, and a workload that cannot be read (the user may
// not, or the API server fails) is not known to be replaced: the catalog goes on, and is asked again the
// next time it becomes empty. A Pod is never asked about: a Pod made again under its name is the same
// source again.
func (e *engine) replaced(ctx context.Context, client kubernetes.Interface, s subject, uid types.UID) bool {
	current, _, err := workloadOf(ctx, client, s)
	switch {
	case apierrors.IsNotFound(err):
		e.log.Infow(ctx, "log source workload is gone; its catalog is over", "resource_type", s.resource, "resource_namespace", s.namespace)
		return true
	case err != nil:
		if ctx.Err() == nil {
			e.log.Debugw(ctx, "log source workload could not be read to tell if it was made again", "resource_type", s.resource, "resource_namespace", s.namespace)
		}
		return false
	case current != uid:
		e.log.Infow(ctx, "log source workload was made again under its name; its catalog is over", "resource_type", s.resource, "resource_namespace", s.namespace)
		return true
	}
	return false
}

// readByName reads one object. A role that may list objects and not get one (403) still shows them, so it is then looked
// for in a list of its name.
func readByName[T, L any, P interface {
	*T
	GetName() string
}](
	ctx context.Context, name string, get func(context.Context, string, metav1.GetOptions) (P, error),
	list func(context.Context, metav1.ListOptions) (*L, error), items func(*L) []T,
) (P, error) {
	object, err := get(ctx, name, metav1.GetOptions{})
	if !apierrors.IsForbidden(err) {
		return object, err
	}
	listed, listErr := list(ctx, metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector(metav1.ObjectNameField, name).String()})
	if listErr != nil {
		return nil, listErr // A cluster that is away for a moment refused nothing.
	}
	found := items(listed)
	for i := range found {
		if object = P(&found[i]); object.GetName() == name {
			return object, nil
		}
	}
	return nil, err
}

// podNamed reads the Pod of this name, as it is now.
func podNamed(ctx context.Context, client kubernetes.Interface, namespace, name string) (*corev1.Pod, error) {
	api := client.CoreV1().Pods(namespace)
	return readByName(ctx, name, api.Get, api.List, func(l *corev1.PodList) []corev1.Pod { return l.Items })
}

// workloadOf reads the workload of a subject: its UID and the selector of its pods.
func workloadOf(ctx context.Context, client kubernetes.Interface, s subject) (types.UID, *metav1.LabelSelector, error) {
	failed := func(err error) (types.UID, *metav1.LabelSelector, error) {
		return "", nil, fmt.Errorf("failed to get %s %s/%s: %w", s.resource, s.namespace, s.name, err)
	}
	switch s.resource {
	case resourceDeployments:
		api := client.AppsV1().Deployments(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *appsv1.DeploymentList) []appsv1.Deployment { return l.Items })
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceStatefulSets:
		api := client.AppsV1().StatefulSets(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *appsv1.StatefulSetList) []appsv1.StatefulSet { return l.Items })
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceDaemonSets:
		api := client.AppsV1().DaemonSets(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *appsv1.DaemonSetList) []appsv1.DaemonSet { return l.Items })
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceReplicaSets:
		api := client.AppsV1().ReplicaSets(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *appsv1.ReplicaSetList) []appsv1.ReplicaSet { return l.Items })
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceJobs:
		api := client.BatchV1().Jobs(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *batchv1.JobList) []batchv1.Job { return l.Items })
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceCronJobs:
		api := client.BatchV1().CronJobs(s.namespace)
		w, err := readByName(ctx, s.name, api.Get, api.List, func(l *batchv1.CronJobList) []batchv1.CronJob { return l.Items })
		if err != nil {
			return failed(err)
		}
		// A CronJob selects nothing. Every pod of a Job carries the name of its Job: those are listed, and its Jobs say which are its own.
		return w.UID, &metav1.LabelSelector{MatchExpressions: []metav1.LabelSelectorRequirement{{Key: "job-name", Operator: metav1.LabelSelectorOpExists}}}, nil
	}
	return "", nil, resourcev2.NewError("UNSUPPORTED", "unsupported log resource")
}
