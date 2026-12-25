package logs

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"

	"github.com/omniview/kubernetes/pkg/utils"
)

// errAnotherIncarnation refuses a resource that is another object by now than the one that was named.
var errAnotherIncarnation = resourcev2.NewError("NOT_FOUND", "The resource is another object by now.")

// errAnotherContainer refuses, for now, the log of a container that has been replaced under its name (see stillNamed).
var errAnotherContainer = resourcev2.NewError("UNAVAILABLE", "")

// subject is what a session reads the logs of: a resource of the cluster.
type subject struct {
	resource  string
	name      string
	namespace string
	// data is what the session was opened with of the resource, as the host holds it: when the workload
	// cannot be read, its UID and its selector are taken from it.
	data *resourcev2.Value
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
		if uid, selector, err = e.workload(ctx, client, s); err != nil {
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

// workload reads the workload of the subject for its UID and its selector. When the user may not read
// it (403), they are taken from the data the session was opened with, as far as it has them.
func (e *engine) workload(ctx context.Context, client kubernetes.Interface, s subject) (types.UID, *metav1.LabelSelector, error) {
	uid, selector, err := workloadOf(ctx, client, s)
	if err == nil || !apierrors.IsForbidden(err) {
		return uid, selector, err
	}
	uid, selector, ok := workloadFromData(s.data)
	if !ok {
		return "", nil, err
	}
	e.log.Infow(ctx, "log source workload cannot be read; its UID and selector are taken from the resource data",
		"resource_type", s.resource, "resource_namespace", s.namespace)
	return uid, selector, nil
}

// workloadFromData is the UID and the selector of a workload as the data of a session holds them, and
// whether it holds both. A selector that selects everything is not one: it is what a malformed one is read as.
func workloadFromData(data *resourcev2.Value) (types.UID, *metav1.LabelSelector, bool) {
	uid, ok := utils.TaggedField(data, "metadata", "uid")
	if !ok || uid.Kind != "string" || uid.String == "" {
		return "", nil, false
	}
	raw, ok := utils.TaggedField(data, "spec", "selector")
	if !ok || raw.Kind != "map" {
		return "", nil, false
	}
	native, err := resourcev2.NativeFromValue(raw)
	if err != nil {
		return "", nil, false
	}
	encoded, err := json.Marshal(native)
	if err != nil {
		return "", nil, false
	}
	var selector metav1.LabelSelector
	if err := json.Unmarshal(encoded, &selector); err != nil || len(selector.MatchLabels)+len(selector.MatchExpressions) == 0 {
		return "", nil, false
	}
	return types.UID(uid.String), &selector, true
}

// workloadOf reads the workload of a subject: its UID and the selector of its pods.
func workloadOf(ctx context.Context, client kubernetes.Interface, s subject) (types.UID, *metav1.LabelSelector, error) {
	failed := func(err error) (types.UID, *metav1.LabelSelector, error) {
		return "", nil, fmt.Errorf("failed to get %s %s/%s: %w", s.resource, s.namespace, s.name, err)
	}
	switch s.resource {
	case resourceDeployments:
		w, err := client.AppsV1().Deployments(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceStatefulSets:
		w, err := client.AppsV1().StatefulSets(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceDaemonSets:
		w, err := client.AppsV1().DaemonSets(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceReplicaSets:
		w, err := client.AppsV1().ReplicaSets(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceJobs:
		w, err := client.BatchV1().Jobs(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		return w.UID, w.Spec.Selector, nil
	case resourceCronJobs:
		w, err := client.BatchV1().CronJobs(s.namespace).Get(ctx, s.name, metav1.GetOptions{})
		if err != nil {
			return failed(err)
		}
		// A CronJob selects nothing. Every pod of a Job carries the name of its Job: those are listed, and its Jobs say which are its own.
		return w.UID, &metav1.LabelSelector{MatchExpressions: []metav1.LabelSelectorRequirement{{Key: "job-name", Operator: metav1.LabelSelectorOpExists}}}, nil
	}
	return "", nil, resourcev2.NewError("UNSUPPORTED", "unsupported log resource")
}
