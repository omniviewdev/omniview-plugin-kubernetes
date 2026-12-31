package clients

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/cache"
)

const DefaultResyncPeriod = 30 * time.Minute

// Borrower holds the selected resource connection's actual client generation
// until the callback returns. Retirement cancels the callback context.
type Borrower func(context.Context, resourcev2.AccessRoute, func(context.Context, *ClientSet) error) error

// RefuseMoved says why nothing that is built anew from the kubeconfig may be opened for the connection, and nil while it may. What is built now leads where
// the file says now, which can be another cluster than the one that the connection's own clients read and a person sees.
func (borrow Borrower) RefuseMoved(ctx context.Context, connection string) error {
	if borrow == nil {
		return resourcev2.NewError("UNAVAILABLE", "The connection is not available.")
	}
	return borrow(ctx, resourcev2.AccessRoute{Connection: connection}, func(_ context.Context, client *ClientSet) error {
		if err := client.RefuseWrite(); err != nil {
			return refusal{err}
		}
		return nil
	})
}

// refusal is the connection's own answer that nothing may be started with it.
type refusal struct{ error }

func (r refusal) Unwrap() error { return r.error }

// Refused says that err is what RefuseMoved answered. Its words are the plugin's own and carry nothing of a server: it goes to the person as it is.
func Refused(err error) bool {
	var refused refusal
	return errors.As(err, &refused)
}

// CredentialHold is what a ClientSet keeps of the credential broker: the generation's hold on its credential, which
// ends with the generation.
type CredentialHold interface {
	io.Closer
	// Bound reports whether the generation authenticates with a credential that the host leases to it, instead of
	// the identity of its kubeconfig.
	Bound() bool
	// Scope returns the context of a long-lived stream that the generation's clients open: it ends with ctx, and when the
	// credential the generation authenticates with is dropped. The caller calls the function it returns when the stream is over.
	Scope(ctx context.Context) (context.Context, context.CancelFunc)
}

// ClientSet owns native sources only while consumers hold leases.
type ClientSet struct {
	Clientset *kubernetes.Clientset
	// StartAgain is kubeauth.KubeClientBundle.StartAgain.
	StartAgain      func(context.Context) error
	KubeClient      kubernetes.Interface
	DiscoveryClient discovery.DiscoveryInterface
	DynamicClient   dynamic.Interface
	MetadataClient  metadata.Interface
	RESTConfig      *rest.Config
	HTTPClient      *http.Client
	// StreamingClientset borrows the same generation without finite resource budgets.
	StreamingClientset  *kubernetes.Clientset
	StreamingHTTPClient *http.Client
	// WriteRefusal says why the clients may no longer write, and nil while they may. It is nil where nothing can take that away.
	// The HTTPClient asks before each write of its own. A change that goes out another way asks RefuseWrite before it starts.
	WriteRefusal func() error
	// Credential is the generation's hold on the credential broker. It is nil while the broker is off. DestroyClient closes it.
	Credential CredentialHold
	// Deletes are those that are under way with these clients.
	Deletes Deletes

	informersMu     sync.Mutex
	informers       map[informerKey]*informerSource
	informersClosed bool
	// widened is closed for a resource when a source of every namespace holds it (InformerLease.Widened).
	widened      map[schema.GroupVersionResource]chan struct{}
	informerStop chan struct{}
	// counts are the count reads of this connection (CountReads); a shutdown drops them with the sources, so that nothing the old clients were answered outlives them.
	counts *CountReads
}

// RefuseWrite says why these clients may not start a change, and nil while they may.
func (c *ClientSet) RefuseWrite() error {
	if c.WriteRefusal == nil {
		return nil
	}
	return c.WriteRefusal()
}

// StreamContext returns the context of a stream that opens an upgraded connection (an exec, attach or shell session) with this
// generation's clients. An upgraded connection belongs to its executor and ends only with the context it was given, so a stream
// that was opened under a credential that the host leases ends when that credential is dropped (CredentialHold.Scope). The
// caller calls the function it returns when the stream is over. For a generation that holds no credential it is
// context.WithCancel.
func (c *ClientSet) StreamContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if c == nil || c.Credential == nil {
		return context.WithCancel(ctx)
	}
	return c.Credential.Scope(ctx)
}

type informerKey struct {
	namespace string
	// name is empty for the objects of the namespace and otherwise the one object the source lists and watches.
	name     string
	resource schema.GroupVersionResource
	// point says the informer reads its object by point (Point): a GET and a WATCH, which recovers by reading again, never a LIST.
	point bool
}

type informerSource struct {
	key      informerKey
	running  sync.WaitGroup
	informer cache.SharedIndexInformer
	stopCh   chan struct{}
	done     chan struct{}
	stopOnce sync.Once
	leases   int
	retiring bool
	// release, when set, frees what the informer's ListerWatcher holds once the informer has stopped.
	release func()
	// starting, while not nil, says that an acquisition reserved the key and is starting its informer; it is closed when it has, or gave up.
	starting chan struct{}
	// failed is closed, with failure, when the informer met a refusal it does not retry (a point informer's); every lease is told.
	failed  chan struct{}
	failure error
	// watched is told how the API server answered each WATCH (held.go).
	watched watchState
	// answered says that the API server answered the last LIST or WATCH of the informer. A refusal or a lost connection clears it until the informer recovers.
	answered atomic.Bool
	// reads is the refusal that the running informer of a list met after it began.
	reads readState
}

// listable says that a new reader needs no probe: these clients listed exactly this selection, and the API server has refused them nothing since. Point sources do not use it.
func (s *informerSource) listable() bool { return s.answered.Load() && s.informer.HasSynced() }

// activeInformerSources counts native sources across every ClientSet in the
// process so the informer.sources gauge never reflects a single connection.
var activeInformerSources atomic.Int64

func informerLog() *zap.SugaredLogger { return zap.S().Named("informers") }

func informerLogFields(key informerKey, extra ...any) []any {
	return append([]any{"resource_type", key.resource.Resource, "api_group", key.resource.Group, "namespace", key.namespace, "narrowed_to_object", key.name != ""}, extra...)
}

// informerWarn writes a shipped Warn line without the namespace, and a local Debug line that keeps it.
func informerWarn(msg string, key informerKey, extra ...any) {
	informerLog().Debugw(msg, "namespace", key.namespace)
	informerLog().Warnw(msg, append([]any{"resource_type", key.resource.Resource, "api_group", key.resource.Group, "narrowed_to_object", key.name != ""}, extra...)...)
}

// retireSpan covers one wait for a native LIST/WATCH to stop. trigger is one of
// last_lease, reacquire_wait or shutdown.
func retireSpan(ctx context.Context, key informerKey, trigger string, leases int) (context.Context, func(error)) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.informer.retire")
	span.SetAttributes(
		diag.KindClass(key.resource.Group),
		attribute.String("trigger", trigger),
		attribute.Int("leases", leases),
	)
	started := time.Now()
	return ctx, func(err error) {
		span.SetAttributes(attribute.Int64("wait_ms", time.Since(started).Milliseconds()))
		c := diag.EndSpan(span, err, false)
		informerLog().Debugw("informer source retire wait finished", informerLogFields(key, append([]any{"trigger", trigger, "wait_ms", time.Since(started).Milliseconds()}, c.LogFields()...)...)...)
	}
}

func (s *informerSource) stop() {
	s.stopOnce.Do(func() {
		// The caller closes stopCh under informersMu before waiting here.
		s.running.Wait()
		if s.release != nil {
			s.release()
		}
		close(s.done)
		diag.InformerSources(int(activeInformerSources.Add(-1)))
		informerLog().Debugw("informer source stopped", informerLogFields(s.key)...)
	})
}

// InformerLease holds one handler's interest in a native namespace/GVR source.
// Close unregisters the handler and waits for the final native source to stop.
type InformerLease struct {
	Informer     cache.SharedIndexInformer
	registration cache.ResourceEventHandlerRegistration
	client       *ClientSet
	key          informerKey
	source       *informerSource
	once         sync.Once
	err          error
}

// HasSynced includes this handler's initial delivery, not just the shared cache.
func (l *InformerLease) HasSynced() bool { return l.registration.HasSynced() }

// WaitForSync waits for this handler's initial adds, including on an already
// running informer. Waiting on the registration avoids client-go's 100 ms poll.
func (l *InformerLease) WaitForSync(ctx context.Context) bool {
	select {
	case <-l.registration.HasSyncedChecker().Done():
		return true
	case <-ctx.Done():
		return false
	case <-l.source.failed:
		return false
	}
}

// Failed is closed when the informer met a refusal that ends a follow; Failure is that refusal. A point informer does not retry it. The informer of a list goes on for who else
// holds it, and a read that succeeds ends the refusal.
func (l *InformerLease) Failed() <-chan struct{} {
	if !l.key.point {
		return l.source.reads.signal()
	}
	return l.source.failed
}

// Failure is the refusal that closed Failed, or nil.
func (l *InformerLease) Failure() error {
	if !l.key.point {
		return l.source.reads.failure()
	}
	l.client.informersMu.Lock()
	defer l.client.informersMu.Unlock()
	return l.source.failure
}

func (l *InformerLease) Close() error {
	l.once.Do(func() {
		// The source retires before it loses its last handler. client-go can report a handler as synced too early
		// when it joins an informer that filled its store without any handler.
		cs := l.client
		cs.informersMu.Lock()
		l.source.leases--
		remaining := l.source.leases
		last := l.source.leases == 0
		if last && !l.source.retiring {
			l.source.retiring = true
			close(l.source.stopCh)
		}
		cs.informersMu.Unlock()
		l.err = l.Informer.RemoveEventHandler(l.registration)
		if l.err != nil {
			informerWarn("informer handler removal failed", l.key, diag.ClassifyError(l.err, false).LogFields()...)
		}
		informerLog().Debugw("informer lease closed", informerLogFields(l.key, "leases", remaining)...)
		if last {
			_, end := retireSpan(context.Background(), l.key, "last_lease", remaining)
			l.source.stop()
			end(nil)
			cs.informersMu.Lock()
			if cs.informers[l.key] == l.source {
				delete(cs.informers, l.key)
			}
			cs.informersMu.Unlock()
		}
	})
	return l.err
}

// InformerShutdown closes when connection teardown starts. Consumers must still
// close their own leases; shutdown also stops sources whose consumers are late.
func (cs *ClientSet) InformerShutdown() <-chan struct{} {
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	if cs.informerStop == nil {
		cs.informerStop = make(chan struct{})
	}
	return cs.informerStop
}

type informerOptions struct {
	informerKey
	probeError func(error) error
	point      bool
	covered    bool
}

// InformerOption configures one acquisition. Only the selection determines sharing.
type InformerOption func(*informerOptions)

// WithListProbe checks list access before attaching to an informer that has not
// shown it: a new one, one that has not synced, or one whose last request failed.
// A failed probe goes to classify rather than the reflector's retry loop.
func WithListProbe(classify func(error) error) InformerOption {
	return func(o *informerOptions) { o.probeError = classify }
}

// Point reads the object of ObjectName as a point read (object_point.go): a GET, then a WATCH of its name from the revision the GET answered, and
// never a LIST. Without a revision to start from (absent, empty, expired, or a watch that lost its place) the state and the stream come from one
// WATCH with the API server's initial events, or, from a server without them, from a WATCH from now and GETs until one comes back with no event in
// between. The probe (WithListProbe, which classifies its failures) is that read when the acquisition starts the informer, and a GET alone, which
// only checks authorization, when it joins one that runs. A refused WATCH ends the acquisition in a WatchRefusedError that holds what the GET read.
func Point() InformerOption {
	return func(o *informerOptions) { o.point = true }
}

// ObjectName narrows the source to the one object of that name, and the API server does the narrowing (NameSelector): it lists and watches that object, not
// the namespace. The empty name does not narrow. Two interests in one object share one native watch; another object is another watch.
func ObjectName(name string) InformerOption {
	return func(o *informerOptions) { o.name = name }
}

// AcquireInformer shares only an exact namespace, object name and GVR source. A retiring source
// cannot be reused: acquisition waits for its native LIST/WATCH to stop first.
func (cs *ClientSet) AcquireInformer(ctx context.Context, namespace string, gvr schema.GroupVersionResource, handler cache.ResourceEventHandler, options ...InformerOption) (*InformerLease, error) {
	opts := informerOptions{informerKey: informerKey{namespace: namespace, resource: gvr}}
	for _, option := range options {
		option(&opts)
	}
	key := opts.informerKey
	var selector string
	var err error
	if key.name != "" {
		if selector, err = NameSelector(key.name); err != nil {
			return nil, err
		}
	}
	if opts.point {
		if key.name == "" || opts.probeError == nil {
			return nil, fmt.Errorf("a point read needs an object name and a probe")
		}
		key.point = true
		return cs.acquirePoint(ctx, key, selector, handler, opts.probeError)
	}
	probe := opts.probeError != nil
	var initial *unstructured.UnstructuredList
	for {
		cs.informersMu.Lock()
		if err := ctx.Err(); err != nil {
			cs.informersMu.Unlock()
			return nil, err
		}
		if cs.informersClosed || cs.DynamicClient == nil {
			closed := cs.informersClosed
			cs.informersMu.Unlock()
			informerWarn("informer acquisition rejected", key, "reason", map[bool]string{true: "shutdown", false: "no_dynamic_client"}[closed])
			return nil, fmt.Errorf("native informer client is unavailable")
		}
		if cs.informers == nil {
			cs.informers = make(map[informerKey]*informerSource)
		}
		if opts.covered && key.namespace != "" && key.name == "" {
			if wide := cs.informers[informerKey{resource: gvr}]; wide != nil && !wide.retiring && wide.listable() {
				key = wide.key
			}
		}
		source := cs.informers[key]
		if source != nil && source.retiring {
			// A replacement must not start with data from before retirement.
			initial = nil
			done := source.done
			cs.informersMu.Unlock()
			_, end := retireSpan(ctx, key, "reacquire_wait", 0)
			select {
			case <-ctx.Done():
				end(ctx.Err())
				return nil, ctx.Err()
			case <-done:
			}
			end(nil)
			cs.informersMu.Lock()
			if cs.informers[key] == source {
				delete(cs.informers, key)
			}
			cs.informersMu.Unlock()
			continue
		}
		if probe && (source == nil || !source.listable()) {
			native := cs.DynamicClient.Resource(gvr).Namespace(namespace)
			cs.informersMu.Unlock()
			if initial, err = native.List(diag.ResourceRead(ctx, gvr, "list"), metav1.ListOptions{Limit: 1, FieldSelector: selector}); err != nil {
				return nil, opts.probeError(err)
			}
			probe = false
			continue
		}
		if source == nil {
			source = &informerSource{key: key, stopCh: make(chan struct{}), done: make(chan struct{}), failed: make(chan struct{})}
			source.watched.heard = func() { cs.tellWidened(source) }
			source.informer = newSourceInformer(cs.DynamicClient, key, selector, initial, &source.answered, &source.watched, &source.reads, trace.SpanContextFromContext(ctx))
			// Setting a handler replaces the default one, which does the logging and the backoff: keep it, and count what it sees.
			if err := source.informer.SetWatchErrorHandlerWithContext(func(ctx context.Context, r *cache.Reflector, err error) {
				diag.WatchError(err)
				cache.DefaultWatchErrorHandler(ctx, r, err)
			}); err != nil {
				informerLog().Debugw("informer watch error handler not set", diag.ClassifyError(err, false).LogFields()...)
			}
			cs.informers[key] = source
			diag.InformerSources(int(activeInformerSources.Add(1)))
			informerLog().Debugw("informer source created", informerLogFields(key)...)
		}
		registration, err := source.informer.AddEventHandler(handler)
		if err != nil {
			unused := source.leases == 0
			if unused {
				source.retiring = true
				close(source.stopCh)
				delete(cs.informers, key)
			}
			cs.informersMu.Unlock()
			if unused {
				source.stop()
			}
			informerWarn("informer handler registration failed", key, diag.ClassifyError(err, false).LogFields()...)
			return nil, err
		}
		source.leases++
		leases := source.leases
		if leases == 1 {
			source.running.Go(func() { source.informer.Run(source.stopCh) })
			if key.namespace == "" && key.name == "" {
				go func() {
					if cache.WaitForCacheSync(source.stopCh, source.informer.HasSynced) {
						cs.tellWidened(source)
					}
				}()
			}
		}
		cs.informersMu.Unlock()
		informerLog().Debugw("informer lease acquired", informerLogFields(key, "leases", leases)...)
		return &InformerLease{Informer: source.informer, registration: registration, client: cs, key: key, source: source}, nil
	}
}

// A complete, versioned probe is already the LIST for this exact selector.
// Start a regular WATCH at the list revision, not a streaming list that sends
// the initial objects again. Relists always go back to Kubernetes.
type probedListWatch struct{ *cache.ListWatch }

func (*probedListWatch) IsWatchListSemanticsUnSupported() bool { return true }

func newSourceInformer(client dynamic.Interface, key informerKey, selector string, initial *unstructured.UnstructuredList, answered *atomic.Bool, watched *watchState, reads *readState, parent trace.SpanContext) cache.SharedIndexInformer {
	indexers := cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc}
	if selector == "" || initial == nil || initial.GetContinue() != "" || initial.GetResourceVersion() == "" || initial.GetResourceVersion() == "0" {
		initial = nil
	}

	// The informer outlives any one lease. Keep only its opener's span context;
	// cancellation and deadlines must still come from the reflector.
	read := func(ctx context.Context, op string) context.Context {
		return diag.ResourceRead(trace.ContextWithSpanContext(ctx, parent), key.resource, op)
	}
	native := client.Resource(key.resource).Namespace(key.namespace)
	callbacks := &cache.ListWatch{
		ListWithContextFunc: func(ctx context.Context, options metav1.ListOptions) (runtime.Object, error) {
			if initial != nil {
				list := initial
				initial = nil
				return list, nil
			}
			options.FieldSelector = selector
			list, err := native.List(read(ctx, "list"), options)
			answered.Store(err == nil)
			reads.set(err)
			return list, err
		},
		WatchFuncWithContext: func(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
			options.FieldSelector = selector
			stream, err := native.Watch(read(ctx, "watch"), options)
			answered.Store(err == nil)
			watched.set(err)
			switch {
			case err == nil:
				reads.set(nil)
			case authorizationFailure(err):
				// One who may list and not watch goes on reading by LIST: it is a refused LIST that ends a follow.
				_, listed := native.List(read(ctx, "list"), metav1.ListOptions{Limit: 1, FieldSelector: selector})
				reads.set(listed)
			}
			return stream, err
		},
	}
	var lw cache.ListerWatcher
	if initial != nil {
		lw = &probedListWatch{callbacks}
	} else {
		lw = cache.ToListWatcherWithWatchListSemantics(callbacks, client)
	}
	return cache.NewSharedIndexInformerWithOptions(lw, &unstructured.Unstructured{}, cache.SharedIndexInformerOptions{
		ResyncPeriod: DefaultResyncPeriod, Indexers: indexers, ObjectDescription: key.resource.String(),
	})
}

// ShutdownInformers rejects new leases and waits for every native source,
// including sources already retiring after their final lease was closed.
func (cs *ClientSet) ShutdownInformers() {
	cs.informersMu.Lock()
	cs.counts = nil
	if !cs.informersClosed {
		cs.informersClosed = true
		if cs.informerStop == nil {
			cs.informerStop = make(chan struct{})
		}
		close(cs.informerStop)
	}
	type stoppedSource struct {
		key    informerKey
		source *informerSource
		leases int
	}
	sources := make([]stoppedSource, 0, len(cs.informers))
	for key, source := range cs.informers {
		if !source.retiring {
			source.retiring = true
			close(source.stopCh)
		}
		sources = append(sources, stoppedSource{key: key, source: source, leases: source.leases})
	}
	cs.informersMu.Unlock()
	informerLog().Debugw("informer shutdown started", "sources", len(sources))
	for _, stopped := range sources {
		_, end := retireSpan(context.Background(), stopped.key, "shutdown", stopped.leases)
		stopped.source.stop()
		end(nil)
	}
	cs.informersMu.Lock()
	for _, stopped := range sources {
		if cs.informers[stopped.key] == stopped.source {
			delete(cs.informers, stopped.key)
		}
	}
	cs.informersMu.Unlock()
}

// ResetInformerLifecycle permits acquisition after RefreshClient has replaced
// native clients. The controller must retire old consumers before refreshing.
func (cs *ClientSet) ResetInformerLifecycle() {
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	cs.informersClosed = false
	cs.informerStop = nil
	// A count read that began while the clients were being replaced used the old ones, and the coordinator it made then must not outlive the replacement.
	cs.counts = nil
	informerLog().Debugw("informer lifecycle reset")
}
