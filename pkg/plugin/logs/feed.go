package logs

import (
	"context"
	"fmt"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"

	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"

	"github.com/omniview/kubernetes/pkg/diag"
)

const (
	// minBackoff and maxBackoff bound the wait before a watch is replaced after it failed: it starts
	// at the first and doubles up to the second.
	minBackoff = 500 * time.Millisecond
	maxBackoff = 30 * time.Second
)

// defaultJitter is the spread of a backoff when the engine has no source of its own.
func defaultJitter(d time.Duration) time.Duration { return d }

// applyFunc puts what a feed has seen in the catalog, and returns the events that tell the SDK what
// the catalog has become.
type applyFunc func(*catalog) []logsv2.SourceEvent

// feed keeps the catalog up to date with one kind of object of the cluster: it lists them, watches
// from the version of the list and, when the watch cannot go on, lists them again.
type feed struct {
	// name is the kind of object, for the log and the trace: "pods" or "replicasets".
	name string
	// list takes a list of the objects the feed follows.
	list func(ctx context.Context) (listing, error)
	// watch starts a watch from a resource version.
	watch func(ctx context.Context, version string) (watch.Interface, error)
	// decode turns an event of the watch into what it does to the catalog and the resource version of
	// the object, and reports false for an object that is not of the feed's kind.
	decode func(watch.Event) (apply applyFunc, version string, ok bool)
}

// listing is what a list of a feed found: the resource version to watch from, how many objects
// there are, and what the list does to the catalog.
type listing struct {
	version string
	items   int
	reset   applyFunc
}

// podFeed follows the pods that opts select.
func podFeed(client kubernetes.Interface, namespace string, opts metav1.ListOptions) *feed {
	return &feed{
		name: "pods",
		list: func(ctx context.Context) (listing, error) {
			pods, err := client.CoreV1().Pods(namespace).List(ctx, opts)
			if err != nil {
				return listing{}, err
			}
			return listing{version: pods.ResourceVersion, items: len(pods.Items), reset: func(c *catalog) []logsv2.SourceEvent {
				return c.podsListed(pods.Items)
			}}, nil
		},
		watch: func(ctx context.Context, version string) (watch.Interface, error) {
			watching := opts
			watching.ResourceVersion = version
			return client.CoreV1().Pods(namespace).Watch(ctx, watching)
		},
		decode: func(event watch.Event) (applyFunc, string, bool) {
			pod, ok := event.Object.(*corev1.Pod)
			if !ok {
				return nil, "", false
			}
			return func(c *catalog) []logsv2.SourceEvent { return c.podChanged(event.Type, pod) }, pod.ResourceVersion, true
		},
	}
}

// replicaSetFeed follows the ReplicaSets that opts select, which are the ones a Deployment may control.
func replicaSetFeed(client kubernetes.Interface, namespace string, opts metav1.ListOptions) *feed {
	return &feed{
		name: "replicasets",
		list: func(ctx context.Context) (listing, error) {
			sets, err := client.AppsV1().ReplicaSets(namespace).List(ctx, opts)
			if err != nil {
				return listing{}, err
			}
			return listing{version: sets.ResourceVersion, items: len(sets.Items), reset: func(c *catalog) []logsv2.SourceEvent {
				return c.replicaSetsListed(sets.Items)
			}}, nil
		},
		watch: func(ctx context.Context, version string) (watch.Interface, error) {
			watching := opts
			watching.ResourceVersion = version
			return client.AppsV1().ReplicaSets(namespace).Watch(ctx, watching)
		},
		decode: func(event watch.Event) (applyFunc, string, bool) {
			set, ok := event.Object.(*appsv1.ReplicaSet)
			if !ok {
				return nil, "", false
			}
			return func(c *catalog) []logsv2.SourceEvent { return c.replicaSetChanged(event.Type, set) }, set.ResourceVersion, true
		},
	}
}

// follow keeps the catalog up to date with the feeds until ctx ends, and sends the events that tell
// the SDK what changed to out, which it closes. The feeds start from the versions their lists had.
// One goroutine owns the catalog and sends the events, so they come in the order the changes were
// made; a feed does not wait for the SDK, only for that goroutine.
func (e *engine) follow(ctx context.Context, cat *catalog, feeds []*feed, versions []string, namespace string, out chan<- logsv2.SourceEvent) {
	defer close(out)
	changes := make(chan applyFunc)
	var running sync.WaitGroup
	defer running.Wait()
	for i, f := range feeds {
		running.Add(1)
		go func() {
			defer running.Done()
			e.keep(ctx, f, versions[i], namespace, changes)
		}()
	}
	for {
		select {
		case <-ctx.Done():
			return
		case change := <-changes:
			for _, event := range change(cat) {
				select {
				case out <- event:
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

// keep follows one feed until ctx ends: it watches from version and hands what the watch says to
// changes. A watch that cannot be started, one that ends with nothing and one that ends with an error
// are replaced after a backoff and a new list, which also tells what changed while it was away; a
// watch that ends after events goes on from the last version it saw. The backoff starts at half a
// second, doubles at each failure up to half a minute, and starts over once a watch has worked.
func (e *engine) keep(ctx context.Context, f *feed, version, namespace string, changes chan<- applyFunc) {
	attempts := 0
	e.log.Debugw(ctx, "log source watch started", "feed", f.name, "resource_namespace", namespace)
	defer func() {
		e.log.Debugw(ctx, "log source watch stopped", "feed", f.name, "resource_namespace", namespace, "attempts", attempts)
	}()

	backoff := minBackoff
	// backOff waits out the backoff, which then doubles; it reports false when ctx ended first.
	backOff := func() bool {
		select {
		case <-e.clock.After(backoff):
			backoff = min(2*backoff, maxBackoff)
			return true
		case <-ctx.Done():
			return false
		}
	}
	relist := false
	for ctx.Err() == nil {
		if relist {
			l, err := e.relist(ctx, f, namespace)
			if err != nil {
				if !backOff() {
					return
				}
				continue
			}
			if !send(ctx, changes, l.reset) {
				return
			}
			version, relist = l.version, false
		}

		attempts++
		w, err := e.watch(ctx, f, namespace, version, attempts)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			diag.LogsWatchRestart("watch_create_failed")
			e.log.Warnw(ctx, "log source watch creation failed",
				append([]any{"feed", f.name, "resource_namespace", namespace, "backoff_ms", backoff.Milliseconds(), "attempt", attempts},
					diag.ClassifyError(err, false).LogFields()...)...)
			if !backOff() {
				return
			}
			relist = true
			continue
		}
		last, failed := e.consume(ctx, f, w, changes)
		w.Stop()
		if ctx.Err() != nil {
			return
		}
		if last != "" {
			backoff = minBackoff
		}
		switch {
		case failed:
			// The watch gave an error event: the version it started from is probably gone.
			if last == "" && !backOff() {
				return
			}
			relist = true
		case last != "":
			diag.LogsWatchRestart("watch_closed")
			e.log.Debugw(ctx, "log source watch closed; watching again", "feed", f.name, "resource_namespace", namespace)
			version = last
		default:
			diag.LogsWatchRestart("watch_closed_empty")
			e.log.Debugw(ctx, "log source watch closed without events; listing again", "feed", f.name, "resource_namespace", namespace)
			if !backOff() {
				return
			}
			relist = true
		}
	}
}

// watch starts a watch of the feed, and traces it.
func (e *engine) watch(ctx context.Context, f *feed, namespace, version string, attempt int) (watch.Interface, error) {
	_, span := diag.Tracer().Start(ctx, "kubernetes.logs.watch", trace.WithAttributes(
		attribute.String("phase", "watch"),
		attribute.String("resource.kind", f.name),
		attribute.String("resource.namespace", namespace),
		attribute.Int("attempt", attempt),
	))
	w, err := f.watch(ctx, version)
	diag.EndSpan(span, err, false)
	return w, err
}

// relist takes a list of the feed again, and traces it.
func (e *engine) relist(ctx context.Context, f *feed, namespace string) (listing, error) {
	listCtx, span := diag.Tracer().Start(ctx, "kubernetes.logs.watch", trace.WithAttributes(
		attribute.String("phase", "relist"),
		attribute.String("resource.kind", f.name),
		attribute.String("resource.namespace", namespace),
	))
	l, err := f.list(listCtx)
	if err == nil {
		span.SetAttributes(attribute.Int("items", l.items))
	}
	class := diag.EndSpan(span, err, false)
	if err != nil {
		if ctx.Err() == nil {
			e.log.Warnw(ctx, "log source relist failed", append([]any{"feed", f.name, "resource_namespace", namespace}, class.LogFields()...)...)
		}
		return listing{}, err
	}
	e.log.Debugw(ctx, "log source relist completed", "feed", f.name, "resource_namespace", namespace, "items", l.items)
	return l, nil
}

// consume hands what a watch says to changes until the watch ends or ctx does. It returns the
// resource version of the last object it saw, empty if it saw none, and whether the watch ended with
// an error event.
func (e *engine) consume(ctx context.Context, f *feed, w watch.Interface, changes chan<- applyFunc) (last string, failed bool) {
	for {
		select {
		case <-ctx.Done():
			return last, false
		case event, open := <-w.ResultChan():
			if !open {
				return last, false
			}
			if event.Type == watch.Error {
				diag.LogsWatchRestart("watch_error_event")
				e.log.Warnw(ctx, "log source watch error event received",
					append([]any{"feed", f.name, "last_resource_version_seen", last != ""},
						diag.ClassifyError(apierrors.FromObject(event.Object), false).LogFields()...)...)
				return last, true
			}
			change, version, ok := f.decode(event)
			if !ok {
				e.log.Debugw(ctx, "log source watch event ignored", "feed", f.name, "event_type", string(event.Type), "object_type", fmt.Sprintf("%T", event.Object))
				continue
			}
			if !send(ctx, changes, change) {
				return last, false
			}
			if version != "" {
				last = version
			}
		}
	}
}

// send hands a change to the goroutine that owns the catalog, and reports false when ctx ended first.
func send(ctx context.Context, changes chan<- applyFunc, change applyFunc) bool {
	select {
	case changes <- change:
		return true
	case <-ctx.Done():
		return false
	}
}
