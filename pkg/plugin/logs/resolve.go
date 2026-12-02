package logs

import (
	"context"
	"fmt"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// subject is what a session reads the logs of: a resource of the cluster.
type subject struct {
	resource  string
	name      string
	namespace string
	// data is what the session was opened with of the resource, as the host holds it: when the workload
	// cannot be read, its UID and its selector are taken from it.
	data *resourcev2.Value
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
	sources []logsv2.LogSource
	// catalog is the catalog that run keeps up to date.
	catalog *catalog
	// run follows the cluster, and sends what changes to out, until ctx ends. It closes out.
	run func(ctx context.Context, out chan<- logsv2.SourceEvent)
}

// open lists the sources of the subject. It does not follow them: run does.
//
// A workload is read for its UID and its selector, and its pods are listed by the selector; the
// catalog keeps the ones it controls. A Deployment's pods belong to its ReplicaSets, so those are
// listed first, by the same selector. A Pod is listed by its name, which is one request and no read of
// the Pod itself.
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
		parsed, err := metav1.LabelSelectorAsSelector(selector)
		if err != nil {
			return nil, fmt.Errorf("failed to parse selector: %w", err)
		}
		opts := metav1.ListOptions{LabelSelector: parsed.String()}
		if s.resource == resourceDeployments {
			feeds = append(feeds, replicaSetFeed(client, s.namespace, opts))
		}
		feeds = append(feeds, podFeed(client, s.namespace, opts))
	}

	cat := newCatalog(s.resource, s.name, uid)
	versions := make([]string, len(feeds))
	for i, f := range feeds {
		l, err := f.list(ctx)
		if err != nil {
			return nil, fmt.Errorf("failed to list %s: %w", f.name, err)
		}
		l.reset(cat)
		versions[i] = l.version
	}
	return &following{
		sources: cat.sources(),
		catalog: cat,
		run: func(ctx context.Context, out chan<- logsv2.SourceEvent) {
			e.follow(ctx, cat, feeds, versions, s.namespace, out)
		},
	}, nil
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
	}
	return "", nil, resourcev2.NewError("UNSUPPORTED", "unsupported log resource")
}
