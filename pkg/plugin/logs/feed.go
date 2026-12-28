package logs

import (
	"context"
	"fmt"
	"math/rand/v2"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"

	"github.com/omniview/kubernetes/pkg/diag"
)

const (
	// minBackoff and maxBackoff bound the wait before a watch is replaced after it failed: it starts
	// at the first and doubles up to the second.
	minBackoff = 500 * time.Millisecond
	maxBackoff = 30 * time.Second
)

// defaultJitter spreads a delay by up to a fifth either way, at random, as the SDK spreads the backoff
// of a source that reconnects. The sessions that an API server restart cuts off would otherwise list
// again in the same instant, and again at each doubling.
func defaultJitter(d time.Duration) time.Duration {
	spread := int64(d / 5)
	if spread <= 0 {
		return d
	}
	return d - time.Duration(spread) + time.Duration(rand.Int64N(2*spread+1))
}

// spread is the delay d as the engine's jitter spreads it.
func (e *engine) spread(d time.Duration) time.Duration {
	if e.jitter == nil {
		return defaultJitter(d)
	}
	return e.jitter(d)
}

// applyFunc puts what a feed has seen in the catalog, and returns the events that tell the SDK what
// the catalog has become.
type applyFunc func(*catalog) []siglogs.SourceEvent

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
	// denied is what the catalog does without the feed when the API server refuses it (403): the feed
	// is given up, for good, and the catalog is told. A feed with none is needed.
	denied applyFunc
}

// listing is what a list of a feed found: the resource version to watch from, how many objects
// there are, and what the list does to the catalog.
type listing struct {
	version string
	items   int
	reset   applyFunc
}

// fromCache is opts for a list that the API server may answer from its watch cache, at any version no
// older than the cache holds. A list at no version is a read of etcd (a quorum read, and on a server
// before 1.31 a scan of every pod of the namespace, whatever the selector); the watch that follows the
// list starts at the version the list says, so what the cache was behind on arrives on the watch.
func fromCache(opts metav1.ListOptions) metav1.ListOptions {
	opts.ResourceVersion = "0"
	return opts
}

// podFeed follows the pods that opts select.
func podFeed(client kubernetes.Interface, namespace string, opts metav1.ListOptions) *feed {
	return &feed{
		name: "pods",
		list: func(ctx context.Context) (listing, error) {
			pods, err := client.CoreV1().Pods(namespace).List(ctx, fromCache(opts))
			if err != nil {
				return listing{}, err
			}
			return listing{version: pods.ResourceVersion, items: len(pods.Items), reset: func(c *catalog) []siglogs.SourceEvent {
				return c.podsListed(pods.Items)
			}}, nil
		},
		watch: func(ctx context.Context, version string) (watch.Interface, error) {
			watching := opts
			watching.ResourceVersion = version
			watching.AllowWatchBookmarks = true
			return client.CoreV1().Pods(namespace).Watch(ctx, watching)
		},
		decode: func(event watch.Event) (applyFunc, string, bool) {
			pod, ok := event.Object.(*corev1.Pod)
			if !ok {
				return nil, "", false
			}
			return func(c *catalog) []siglogs.SourceEvent { return c.podChanged(event.Type, pod) }, pod.ResourceVersion, true
		},
	}
}

// replicaSetFeed follows the ReplicaSets that opts select, which are the ones a Deployment may control.
func replicaSetFeed(client kubernetes.Interface, namespace string, opts metav1.ListOptions) *feed {
	return &feed{
		name:   "replicasets",
		denied: func(c *catalog) []siglogs.SourceEvent { return c.replicaSetsDenied() },
		list: func(ctx context.Context) (listing, error) {
			sets, err := client.AppsV1().ReplicaSets(namespace).List(ctx, fromCache(opts))
			if err != nil {
				return listing{}, err
			}
			return listing{version: sets.ResourceVersion, items: len(sets.Items), reset: func(c *catalog) []siglogs.SourceEvent {
				return c.replicaSetsListed(objectsOf(sets.Items))
			}}, nil
		},
		watch: func(ctx context.Context, version string) (watch.Interface, error) {
			watching := opts
			watching.ResourceVersion = version
			watching.AllowWatchBookmarks = true
			return client.AppsV1().ReplicaSets(namespace).Watch(ctx, watching)
		},
		decode: func(event watch.Event) (applyFunc, string, bool) {
			set, ok := event.Object.(*appsv1.ReplicaSet)
			if !ok {
				return nil, "", false
			}
			return func(c *catalog) []siglogs.SourceEvent { return c.replicaSetChanged(event.Type, set) }, set.ResourceVersion, true
		},
	}
}

// jobFeed follows the Jobs of a namespace, of which a CronJob controls some. Its pods are told by them alone: a
// refused list fails the session.
func jobFeed(client kubernetes.Interface, namespace string) *feed {
	return &feed{
		name: "jobs",
		list: func(ctx context.Context) (listing, error) {
			jobs, err := client.BatchV1().Jobs(namespace).List(ctx, fromCache(metav1.ListOptions{}))
			if err != nil {
				return listing{}, err
			}
			return listing{version: jobs.ResourceVersion, items: len(jobs.Items), reset: func(c *catalog) []siglogs.SourceEvent {
				return c.replicaSetsListed(objectsOf(jobs.Items))
			}}, nil
		},
		watch: func(ctx context.Context, version string) (watch.Interface, error) {
			return client.BatchV1().Jobs(namespace).Watch(ctx, metav1.ListOptions{ResourceVersion: version, AllowWatchBookmarks: true})
		},
		decode: func(event watch.Event) (applyFunc, string, bool) {
			job, ok := event.Object.(*batchv1.Job)
			if !ok {
				return nil, "", false
			}
			return func(c *catalog) []siglogs.SourceEvent { return c.replicaSetChanged(event.Type, job) }, job.ResourceVersion, true
		},
	}
}

// objectsOf is the items of a typed list as objects, which is what an owner is read of.
func objectsOf[T any, P interface {
	*T
	metav1.Object
}](items []T) []metav1.Object {
	out := make([]metav1.Object, len(items))
	for i := range items {
		out[i] = P(&items[i])
	}
	return out
}

// follow keeps the catalog up to date with the feeds until ctx ends, and sends the events that tell
// the SDK what changed to out, which it closes. The feeds start from the versions their lists had.
// One goroutine owns the catalog and sends the events, so they come in the order the changes were
// made; a feed does not wait for the SDK, only for that goroutine.
//
// It also ends, before ctx does, when the workload of the catalog is no longer the one it follows
// (replaced, which is nil for a catalog that has no workload to be replaced): the events close, which
// is how the SDK is told that the catalog stopped.
func (e *engine) follow(ctx context.Context, cat *catalog, feeds []*feed, versions []string, namespace string, replaced func(context.Context) bool, out chan<- siglogs.SourceEvent) {
	defer close(out)
	changes := make(chan applyFunc)
	var running sync.WaitGroup
	defer running.Wait()
	ctx, stop := context.WithCancel(ctx)
	defer stop()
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
			// The workload is asked about only when its catalog has just become empty, which is what a
			// workload made again under its name leaves: there is no watch of the workload to say so.
			if replaced != nil && cat.drained() && replaced(ctx) {
				return
			}
		}
	}
}

// keep follows one feed until ctx ends: it watches from version and hands what the watch says to
// changes.
//
// A watch that ends on its own, with events or with none (the API server ends a quiet one after half an
// hour or so, and a proxy may end it sooner), is no failure: it is started again at once from the last
// version it saw, or from the one it started from. A server that ends the watches it is asked for at once,
// again and again, is not asked in a tight loop: from the second such watch the engine waits the backoff.
//
// A watch that cannot be started, or that ends with an error event (the version it started from is
// probably gone: 410), is replaced after a new list, which also tells what changed while it was away; so
// is one that has no version to start from. The wait before the list starts at half a second, doubles at
// each failure up to half a minute, is spread by the jitter, and starts over once a watch has started
// and has not failed. An error event after events is taken in at once: the watch worked until then.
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
		case <-e.clock.After(e.spread(backoff)):
			backoff = min(2*backoff, maxBackoff)
			return true
		case <-ctx.Done():
			return false
		}
	}
	relist := version == ""
	quick := 0       // how many watches in a row ended with nothing, soon after they started
	refused := false // the API server refused a watch, which is said once
	for ctx.Err() == nil {
		if relist {
			l, err := e.relist(ctx, f, namespace)
			if err != nil {
				if e.leave(ctx, f, namespace, err, changes) {
					return
				}
				if !backOff() {
					return
				}
				continue
			}
			if !send(ctx, changes, l.reset) {
				return
			}
			version, relist = l.version, false
			if version == "" {
				// The list gave no version to watch from: there is nothing to start from but a list.
				if !backOff() {
					return
				}
				relist = true
				continue
			}
		}

		attempts++
		started := e.clock.Now()
		w, err := e.watch(ctx, f, version, attempts)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			diag.LogsWatchRestart("watch_create_failed")
			if e.leave(ctx, f, namespace, err, changes) {
				return
			}
			fields := []any{"feed", f.name, "backoff_ms", backoff.Milliseconds(), "attempt", attempts}
			e.log.Debugw(ctx, "log source watch creation failed", "feed", f.name, "resource_namespace", namespace)
			switch {
			case apierrors.IsForbidden(err) && !refused:
				// The role may list the pods and not watch them: they are listed again after each backoff.
				refused = true
				e.log.Warnw(ctx, "log source watch denied; the catalog is listed again after each backoff",
					append(fields, diag.ClassifyError(err, false).LogFields()...)...)
			case apierrors.IsForbidden(err):
				e.log.Debugw(ctx, "log source watch denied again", fields...)
			default:
				e.log.Warnw(ctx, "log source watch creation failed", append(fields, diag.ClassifyError(err, false).LogFields()...)...)
			}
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
		if last != "" || !failed {
			// The watch was there and did not fail: what failed before it is behind.
			backoff = minBackoff
		}
		switch {
		case failed:
			// The watch gave an error event: the version it started from is probably gone.
			quick = 0
			if last == "" && !backOff() {
				return
			}
			relist = true
		case last != "":
			diag.LogsWatchRestart("watch_closed")
			e.log.Debugw(ctx, "log source watch closed; watching again", "feed", f.name, "resource_namespace", namespace)
			quick = 0
			version = last
		default:
			diag.LogsWatchRestart("watch_closed_empty")
			e.log.Debugw(ctx, "log source watch closed without events; watching again", "feed", f.name, "resource_namespace", namespace)
			if e.clock.Now().Sub(started) >= minBackoff {
				quick = 0
			} else {
				quick++
			}
			if quick > 1 && !backOff() {
				return
			}
		}
	}
}

// watch starts a watch of the feed, and traces it.
func (e *engine) watch(ctx context.Context, f *feed, version string, attempt int) (watch.Interface, error) {
	_, span := diag.Tracer().Start(ctx, "kubernetes.logs.watch", trace.WithAttributes(
		attribute.String("phase", "watch"),
		attribute.String("resource.kind", f.name),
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
	))
	l, err := f.list(listCtx)
	if err == nil {
		span.SetAttributes(attribute.Int("items", l.items))
	}
	class := diag.EndSpan(span, err, false)
	if err != nil {
		if ctx.Err() == nil && (f.denied == nil || !apierrors.IsForbidden(err)) {
			e.log.Debugw(ctx, "log source relist failed", "feed", f.name, "resource_namespace", namespace)
			e.log.Warnw(ctx, "log source relist failed", append([]any{"feed", f.name}, class.LogFields()...)...)
		}
		return listing{}, err
	}
	e.log.Debugw(ctx, "log source relist completed", "feed", f.name, "resource_namespace", namespace, "items", l.items)
	return l, nil
}

// leave gives a feed up when the API server refuses it and the catalog can do without it: it says so
// and tells the catalog, and reports whether it did. The feed is not tried again.
func (e *engine) leave(ctx context.Context, f *feed, namespace string, err error, changes chan<- applyFunc) bool {
	if f.denied == nil || !apierrors.IsForbidden(err) {
		return false
	}
	e.giveUp(ctx, f, namespace, err)
	send(ctx, changes, f.denied)
	return true
}

// giveUp says that a feed is denied by the API server and done without.
func (e *engine) giveUp(ctx context.Context, f *feed, namespace string, err error) {
	e.log.Debugw(ctx, "log source feed denied and given up", "feed", f.name, "resource_namespace", namespace)
	e.log.Warnw(ctx, "log source feed denied and given up; the pods of the Deployment are told by the name of their ReplicaSet",
		append([]any{"feed", f.name}, diag.ClassifyError(err, false).LogFields()...)...)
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
			if event.Type != watch.Bookmark && !send(ctx, changes, change) {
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
