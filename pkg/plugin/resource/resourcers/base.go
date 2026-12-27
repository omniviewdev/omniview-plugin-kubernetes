package resourcers

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/cache"
)

// MetaAccessor describes native metadata used by specialized Kubernetes helpers.
type MetaAccessor interface {
	GetName() string
	GetNamespace() string
	GetLabels() map[string]string
}

// KubernetesResourcerBase holds optional native update behavior.
// Finite operations belong to the provider's shared native dispatch.
type KubernetesResourcerBase[T MetaAccessor] struct {
	sync.RWMutex
	log          *zap.SugaredLogger
	resourceType schema.GroupVersionResource
	facts        *facts.Native
}
type Option func(*baseOptions)
type baseOptions struct {
	facts *facts.Native
}

// WithFacts derives the kind's facts into every observation a source upserts.
func WithFacts(native *facts.Native) Option {
	return func(o *baseOptions) { o.facts = native }
}
func NewKubernetesResourcerBase[T MetaAccessor](logger *zap.SugaredLogger, nativeType schema.GroupVersionResource, opts ...Option) *KubernetesResourcerBase[T] {
	o := baseOptions{}
	for _, apply := range opts {
		apply(&o)
	}
	return &KubernetesResourcerBase[T]{log: logger.With("service", nativeType.Resource+"Service"), resourceType: nativeType, facts: o.facts}
}
func (s *KubernetesResourcerBase[T]) GroupVersionResource() schema.GroupVersionResource {
	return s.resourceType
}

// nativeRequestNamespace accepts only the exact native namespace dimension.
// An empty scope denotes a cluster-scoped object; an explicit namespace is nonempty.
func nativeRequestNamespace(scope []resource.ScopeEntry) (string, error) {
	if len(scope) == 0 {
		return "", nil
	}
	if len(scope) != 1 || scope[0].Dimension != "namespace" || scope[0].Value == "" {
		return "", resource.NewError("INVALID_REQUEST", "Kubernetes scope must contain only one nonempty namespace dimension")
	}
	return scope[0].Value, nil
}

func extractMetadata(u *unstructured.Unstructured) resource.ResourceMetadata {
	m := resource.ResourceMetadata{Labels: u.GetLabels()}
	if t := u.GetCreationTimestamp(); !t.IsZero() {
		m.CreatedAt = &t.Time
	}
	return m
}

type watchErrorClassification struct {
	code    string
	message string
}

func watchErrorCode(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return "TIMEOUT"
	}
	var classified *resource.ResourceOperationError
	if errors.As(err, &classified) && classified != nil && resource.IsErrorCode(classified.Code) {
		return classified.Code
	}
	return "PROVIDER_ERROR"
}

func classifyWatchError(err error) watchErrorClassification {
	var status *k8serrors.StatusError
	if errors.As(err, &status) {
		switch code := diag.ClassifyError(status, false).ResourceCode(); {
		case diag.Unserved(status):
			return watchErrorClassification{code: "UNSUPPORTED", message: diag.UnservedKind}
		case status.ErrStatus.Code == 403:
			return watchErrorClassification{code: "FORBIDDEN", message: "Access denied"}
		case code == "FORBIDDEN":
			return watchErrorClassification{code: code, message: "The cluster takes the login and refuses this resource"}
		case code == "UNAUTHORIZED":
			return watchErrorClassification{code: code, message: "Authentication failed"}
		case code == "NOT_FOUND":
			return watchErrorClassification{code: code, message: "Resource type not found"}
		case code == "UNSUPPORTED":
			return watchErrorClassification{code: code, message: "Resource does not support this method"}
		case code == "TIMEOUT":
			return watchErrorClassification{code: code, message: "Kubernetes API server did not respond in time"}
		case status.ErrStatus.Code == http.StatusTooManyRequests || status.ErrStatus.Code >= http.StatusInternalServerError:
			return watchErrorClassification{code: "UNAVAILABLE", message: "Kubernetes API server is temporarily unavailable"}
		}
	}
	if errors.Is(err, kubeauth.ErrLoggingIn) {
		return watchErrorClassification{code: "UNAVAILABLE", message: "Logging in"}
	}
	code := watchErrorCode(err)
	if code == "PROVIDER_ERROR" && status == nil { // A server that answered was reached.
		if transient, ok := classifyTransientWatchError(err); ok {
			return transient
		}
	}
	return watchErrorClassification{code: code, message: err.Error()}
}

// classifyTransientWatchError maps the transport failures that clear
// without user action to the codes the host reopens a source on: UNAVAILABLE,
// CONNECTION_ERROR and TIMEOUT. Any other code is terminal for the host.
// Certificate failures do not clear by retrying and keep their own code.
func classifyTransientWatchError(err error) (watchErrorClassification, bool) {
	var (
		unknownAuthority x509.UnknownAuthorityError
		invalid          x509.CertificateInvalidError
		hostname         x509.HostnameError
		verification     *tls.CertificateVerificationError
	)
	if errors.As(err, &unknownAuthority) || errors.As(err, &invalid) || errors.As(err, &hostname) || errors.As(err, &verification) {
		return watchErrorClassification{code: "CERTIFICATE_ERROR", message: "Kubernetes API server certificate could not be verified"}, true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return watchErrorClassification{code: "UNAVAILABLE", message: "Kubernetes API server is temporarily unavailable"}, true
	}
	// net.Error covers dial, reset and DNS failures, the TLS handshake timeout
	// and url.Error around any of them.
	var network net.Error
	if errors.As(err, &network) {
		if network.Timeout() {
			return watchErrorClassification{code: "TIMEOUT", message: "Kubernetes API server did not respond in time"}, true
		}
		return watchErrorClassification{code: "CONNECTION_ERROR", message: "Unable to connect to the Kubernetes API server"}, true
	}
	return watchErrorClassification{}, false
}

func watchIdentity(target resource.ReadTarget, u *unstructured.Unstructured) (resource.ResourceReference, *string) {
	address := resource.ResourceAddress{Provider: target.Provider, Authority: target.Authority, Type: target.Type, ID: u.GetName(), Scope: []resource.ScopeEntry{}}
	if namespace := u.GetNamespace(); namespace != "" {
		address.Scope = []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	}
	ref := resource.ResourceReference{Address: address}
	if uid := string(u.GetUID()); uid != "" {
		ref.Incarnation = &uid
	}
	if revision := u.GetResourceVersion(); revision != "" {
		return ref, &revision
	}
	return ref, nil
}

// watchRecord is the record of one object of a source. It is made from the object the kind's projection sends (ProjectObject), never from the object itself, and its coverage says what that leaves out.
func watchRecord(gvr schema.GroupVersionResource, target resource.ReadTarget, representation resource.Representation, u *unstructured.Unstructured) (resource.Record, error) {
	body, err := resource.ValueFromNative(ProjectObject(gvr, u.Object))
	if err != nil {
		return resource.Record{}, err
	}
	ref, revision := watchIdentity(target, u)
	coverage := resource.Coverage{Kind: "complete", Paths: []string{}}
	if limited, reason := ProjectionLimits(gvr); len(limited) != 0 {
		coverage = resource.Coverage{Kind: "partial", Paths: limited, Reason: reason}
	}
	record := resource.Record{Reference: ref, SourceRevision: revision, Body: body, Representation: representation, Coverage: coverage}
	if err := resource.ValidateRecord(record); err != nil {
		return resource.Record{}, err
	}
	return record, nil
}

var errSourceBindingChanged = errors.New("source binding changed")

func compactWatchRecord(record resource.Record, binding resource.Representation) (resource.SourceRecord, error) {
	if !reflect.DeepEqual(record.Representation, binding) {
		return resource.SourceRecord{}, errSourceBindingChanged
	}
	return resource.CompactSourceRecord(record), nil
}

// sourceQueueCapacity bounds the events that wait for the host. An entry is a pointer to an object the informer mostly holds as well.
const sourceQueueCapacity = 1 << 14

// sourceChangeWindow is the least time between two messages of changes: what arrives meanwhile goes together.
const sourceChangeWindow = 50 * time.Millisecond

type sourceEvent struct {
	kind   string
	object *unstructured.Unstructured
}

// sourceQueue holds the events of one source until they are sent, in order of arrival. Changes of one object that follow each other become its last
// state. A creation, a deletion and another incarnation always stay events of their own.
type sourceQueue struct {
	capacity int
	// ready holds a signal while there are events to take, or the queue overflowed.
	ready chan struct{}

	mu         sync.Mutex
	events     []sourceEvent
	last       map[string]int // the index in events of each object's last event
	overflowed bool
}

func newSourceQueue(capacity int) *sourceQueue {
	return &sourceQueue{capacity: capacity, ready: make(chan struct{}, 1), last: make(map[string]int)}
}

// put adds an event. After an overflow the source is resetting, and further events are dropped.
func (q *sourceQueue) put(event sourceEvent) {
	key := event.object.GetNamespace() + "/" + event.object.GetName()
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.overflowed {
		return
	}
	diag.WatchEvent(event.kind)
	i, waiting := q.last[key]
	switch {
	case waiting && event.kind == "update" && q.events[i].kind != "delete" && q.events[i].object.GetUID() == event.object.GetUID():
		q.events[i].object = event.object
	case len(q.events) == q.capacity:
		q.overflowed = true
		diag.SourceEventDropped(diag.DropQueueOverflow)
	default:
		q.last[key] = len(q.events)
		q.events = append(q.events, event)
	}
	select {
	case q.ready <- struct{}{}:
	default:
	}
}

// take removes and returns every waiting event.
func (q *sourceQueue) take() []sourceEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	events := q.events
	q.events, q.last = nil, make(map[string]int)
	diag.SourceQueueDepth(len(events))
	return events
}

func (q *sourceQueue) overflow() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.overflowed
}

func sourceChange(gvr schema.GroupVersionResource, target resource.ReadTarget, representation resource.Representation, extractor *facts.Extractor, event sourceEvent) (resource.SourceChange, error) {
	if event.kind == "delete" {
		// The SDK emitter validates the removal's reference, scope and revision. No body crosses this boundary.
		ref, revision := watchIdentity(target, event.object)
		return resource.SourceChange{Kind: resource.SourceChangeRemove, Reference: &ref, SourceRevision: revision}, nil
	}
	item, err := sourceObservation(gvr, target, representation, extractor, event.object)
	if err != nil {
		return resource.SourceChange{}, err
	}
	return resource.SourceChange{Kind: resource.SourceChangeUpsert, Observation: &item}, nil
}

func sourceObservation(gvr schema.GroupVersionResource, target resource.ReadTarget, representation resource.Representation, extractor *facts.Extractor, object *unstructured.Unstructured) (resource.SourceObservation, error) {
	record, err := watchRecord(gvr, target, representation, object)
	if err != nil {
		return resource.SourceObservation{}, err
	}
	compact, err := compactWatchRecord(record, representation)
	if err != nil {
		return resource.SourceObservation{}, err
	}
	result := resource.SourceObservation{Record: compact}
	metadata := extractMetadata(object)
	if len(metadata.Labels) != 0 || metadata.CreatedAt != nil {
		result.Metadata = &metadata
	}
	if extractor != nil {
		result.Derived = resource.Derive(extractor, object)
	}
	return result, nil
}

// initialAdds holds the initial objects of a source until its snapshot takes them. They can exceed the capacity of the live queue.
type initialAdds struct {
	mu      sync.Mutex
	objects map[string]*unstructured.Unstructured // nil once taken
}

// handler sends every other event to live, and also an initial add that comes after the snapshot took the objects: the reader
// gets it as a change.
func (a *initialAdds) handler(ctx context.Context, live cache.ResourceEventHandlerFuncs) cache.ResourceEventHandlerDetailedFuncs {
	return cache.ResourceEventHandlerDetailedFuncs{
		AddFunc: func(obj any, isInitial bool) {
			if !isInitial || !a.keep(ctx, obj) {
				live.AddFunc(obj)
			}
		},
		UpdateFunc: live.UpdateFunc,
		DeleteFunc: live.DeleteFunc,
	}
}

// keep reports whether the initial add needs nothing more.
func (a *initialAdds) keep(ctx context.Context, obj any) bool {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok || u == nil || ctx.Err() != nil {
		return true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.objects == nil {
		return false
	}
	a.objects[u.GetNamespace()+"/"+u.GetName()] = u
	return true
}

func (a *initialAdds) take() map[string]*unstructured.Unstructured {
	a.mu.Lock()
	defer a.mu.Unlock()
	objects := a.objects
	a.objects = nil
	return objects
}

func leavingLong(u *unstructured.Unstructured) bool {
	asked, _, _ := unstructured.NestedString(u.Object, "metadata", "deletionTimestamp")
	return facts.LeavingLong(asked)
}

func makeSourceHandler(ctx context.Context, queue *sourceQueue) cache.ResourceEventHandlerFuncs {
	enqueue := func(obj interface{}, kind string) {
		// Events after cancellation are intentionally dropped: the session is ending.
		if ctx.Err() != nil {
			return
		}
		u, ok := obj.(*unstructured.Unstructured)
		if !ok || u == nil {
			tombstone, found := obj.(cache.DeletedFinalStateUnknown)
			if !found {
				diag.SourceEventDropped(diag.DropUnexpectedType)
				return
			}
			u, ok = tombstone.Obj.(*unstructured.Unstructured)
			if !ok || u == nil {
				diag.SourceEventDropped(diag.DropUnexpectedTomb)
				return
			}
		}
		queue.put(sourceEvent{kind: kind, object: u})
	}
	return cache.ResourceEventHandlerFuncs{
		AddFunc: func(obj interface{}) { enqueue(obj, "add") },
		UpdateFunc: func(oldObj, newObj interface{}) {
			u, ok := newObj.(*unstructured.Unstructured)
			if !ok || u == nil {
				diag.SourceEventDropped(diag.DropUnexpectedType)
				return
			}
			// Informer resyncs can replay the same version without changing the object.
			// Keep empty versions and replacement objects: neither proves a no-op.
			if old, ok := oldObj.(*unstructured.Unstructured); ok && old != nil {
				if version := u.GetResourceVersion(); version != "" &&
					version == old.GetResourceVersion() &&
					u.GetUID() == old.GetUID() &&
					u.GetName() == old.GetName() &&
					u.GetNamespace() == old.GetNamespace() &&
					u.GetAPIVersion() == old.GetAPIVersion() &&
					u.GetKind() == old.GetKind() &&
					// Nothing in an object changes when its deletion has taken long: the resync has it read again, and its role turns into a warning.
					!leavingLong(u) {
					return
				}
			}
			enqueue(u, "update")
		},
		DeleteFunc: func(obj interface{}) { enqueue(obj, "delete") },
	}
}

// watchSelection is what the scope of a source selects, one list per dimension; nil selects every value. A name narrows within the namespaces and never widens them.
type watchSelection struct {
	namespaces []string
	names      []string
}

// watchSelectionOf reads the namespace and name constraints of a source's scope. An omitted dimension, and any, select every value. oneOf must name at least one
// value, none empty or repeated, and a name must be one an object can have (clients.NameSelector). Nothing else is a dimension of a Kubernetes kind.
func watchSelectionOf(scope resource.QueryScope) (watchSelection, error) {
	var selection watchSelection
	seen := make(map[string]struct{}, len(scope))
	for _, constraint := range scope {
		if _, exists := seen[constraint.Dimension]; exists {
			return watchSelection{}, resource.NewError("INVALID_REQUEST", "Kubernetes watch scope repeats a dimension")
		}
		seen[constraint.Dimension] = struct{}{}
		var err error
		switch constraint.Dimension {
		case "namespace":
			selection.namespaces, err = watchValues(constraint, "namespace", nil)
		case "name":
			selection.names, err = watchValues(constraint, "name", func(name string) error {
				_, err := clients.NameSelector(name)
				return err
			})
		default:
			err = resource.NewError("INVALID_REQUEST", "unsupported Kubernetes watch scope")
		}
		if err != nil {
			return watchSelection{}, err
		}
	}
	return selection, nil
}

// watchValues is the selection of one dimension: nil for any, else the values of a oneOf, which valid (when not nil) admits one by one.
func watchValues(constraint resource.ScopeConstraint, dimension string, valid func(string) error) ([]string, error) {
	switch constraint.Match {
	case resource.ScopeAny:
		if constraint.Values != nil {
			return nil, resource.NewError("INVALID_REQUEST", "any "+dimension+" scope must not contain values")
		}
		return nil, nil
	case resource.ScopeOneOf:
		if constraint.Values == nil || len(*constraint.Values) == 0 {
			return nil, resource.NewError("INVALID_REQUEST", dimension+" scope requires values")
		}
		seen := make(map[string]struct{}, len(*constraint.Values))
		for _, value := range *constraint.Values {
			if value == "" {
				return nil, resource.NewError("INVALID_REQUEST", dimension+" must not be empty")
			}
			if _, exists := seen[value]; exists {
				return nil, resource.NewError("INVALID_REQUEST", dimension+" scope contains duplicates")
			}
			seen[value] = struct{}{}
			if valid != nil {
				if err := valid(value); err != nil {
					return nil, err
				}
			}
		}
		return *constraint.Values, nil
	default:
		return nil, resource.NewError("INVALID_REQUEST", "unsupported Kubernetes scope match")
	}
}

// hasName keeps the objects of the selected names. The API server's own selection is the first line, one narrowed watch per name; this is the second: a server that
// ignores the field selector sends the whole namespace, and the source must still hold only its scope. Other objects and tombstones of other types pass to the handler's checks.
func hasName(names []string) func(any) bool {
	return func(obj any) bool {
		if tombstone, ok := obj.(cache.DeletedFinalStateUnknown); ok {
			obj = tombstone.Obj
		}
		u, ok := obj.(*unstructured.Unstructured)
		return !ok || u == nil || slices.Contains(names, u.GetName())
	}
}

// sourceLivenessInterval is the nominal gap between two API server probes; each
// wait is jittered to 80-120% so connections do not probe in step.
var sourceLivenessInterval = 10 * time.Second

const (
	// sourceLivenessTimeout bounds one probe. client-go allows the TLS handshake
	// alone 10 s and an overloaded control plane takes seconds to answer, so a
	// tighter bound would report a slow server as unreachable.
	sourceLivenessTimeout = 15 * time.Second
	// sourceLivenessFailures is how many probes in a row must get no HTTP
	// response, with no informer progress in between, before the sources of a
	// connection are reset. One failed probe is routine on a loaded control
	// plane and two in a row happen on one that keeps serving; three span at
	// least two probe intervals with no answer and no watch event.
	sourceLivenessFailures = 3
)

// watchProgress is the part of an informer the liveness monitor reads. The
// resource version moves whenever the reflector receives a watch event or
// bookmark, or completes a list. On a cluster with no changes it only moves
// with a bookmark, which the server sends about once a minute.
type watchProgress interface {
	LastSyncResourceVersion() string
}

// sourceHealthMonitor decides when the API server of one connection is
// unreachable. A reset closes every informer of the connection and the reopen
// relists everything against a server that may already be struggling, so it is
// the last resort: a probe that gets any HTTP response (429, 5xx, 401...) shows
// a live server and clears the failure count, and so does a failed probe while
// an informer still receives watch events.
type sourceHealthMonitor struct {
	cancel    context.CancelFunc
	unhealthy chan struct{}
	done      chan struct{}
	refs      int
	// watched counts the sessions observing each informer.
	// Guarded by sourceHealthMonitors.
	watched map[watchProgress]int
}

var sourceHealthMonitors = struct {
	sync.Mutex
	clients map[*clients.ClientSet]*sourceHealthMonitor
}{clients: make(map[*clients.ClientSet]*sourceHealthMonitor)}

// AcquireInformerHealth subscribes a holder of one informer, which is not a Source, to the probe of its connection: the channel closes when the sources of the connection are reset
// for an unreachable API server, and the holder must then release the informer so that the reset can stop it. release ends the subscription.
func AcquireInformerHealth(ctx context.Context, client *clients.ClientSet, informer interface{ LastSyncResourceVersion() string }) (<-chan struct{}, func(), error) {
	return acquireSourceHealth(ctx, client, []watchProgress{informer})
}

// acquireSourceHealth shares a cancellable probe across all following sessions.
// watched lists the informers backing the session; their watch progress is
// evidence that the API server is reachable even when a probe fails.
func acquireSourceHealth(ctx context.Context, client *clients.ClientSet, watched []watchProgress) (<-chan struct{}, func(), error) {
	for {
		sourceHealthMonitors.Lock()
		monitor := sourceHealthMonitors.clients[client]
		if monitor != nil && monitor.refs == 0 {
			done := monitor.done
			sourceHealthMonitors.Unlock()
			select {
			case <-done:
				continue
			case <-ctx.Done():
				return nil, nil, ctx.Err()
			}
		}
		if monitor == nil {
			monitorCtx, cancel := context.WithCancel(context.Background())
			monitor = &sourceHealthMonitor{cancel: cancel, unhealthy: make(chan struct{}), done: make(chan struct{}), watched: make(map[watchProgress]int)}
			sourceHealthMonitors.clients[client] = monitor
			interval := sourceLivenessInterval
			go runSourceHealth(monitorCtx, client, monitor, interval)
		}
		monitor.refs++
		for _, informer := range watched {
			monitor.watched[informer]++
		}
		sourceHealthMonitors.Unlock()
		return monitor.unhealthy, func() {
			sourceHealthMonitors.Lock()
			monitor.refs--
			for _, informer := range watched {
				if monitor.watched[informer] <= 1 {
					delete(monitor.watched, informer)
				} else {
					monitor.watched[informer]--
				}
			}
			if monitor.refs == 0 {
				monitor.cancel()
			}
			sourceHealthMonitors.Unlock()
		}, nil
	}
}

// observeWatches returns the current resource version of every watched informer
// and whether any informer already present in previous has moved since.
// Informers seen for the first time only establish a baseline, and so does the
// first version of one that had none: an informer can report itself synced a
// moment before it publishes the version of its first list.
func (m *sourceHealthMonitor) observeWatches(previous map[watchProgress]string) (map[watchProgress]string, bool) {
	sourceHealthMonitors.Lock()
	informers := make([]watchProgress, 0, len(m.watched))
	for informer := range m.watched {
		informers = append(informers, informer)
	}
	sourceHealthMonitors.Unlock()
	current := make(map[watchProgress]string, len(informers))
	progressed := false
	for _, informer := range informers {
		version := informer.LastSyncResourceVersion()
		current[informer] = version
		if before := previous[informer]; before != "" && before != version {
			progressed = true
		}
	}
	return current, progressed
}

// firstRefusal answers the refusal that one of leases meets first, until stop is called.
func firstRefusal(leases []*clients.InformerLease) (<-chan error, func()) {
	refused, done := make(chan error, 1), make(chan struct{})
	for _, lease := range leases {
		failed := lease.Failed()
		go func() {
			select {
			case <-failed:
				// A read that succeeded since ended the refusal, and there is none to tell.
				if failure := lease.Failure(); failure != nil {
					select {
					case refused <- failure:
					default:
					}
				}
			case <-done:
			}
		}()
	}
	return refused, func() { close(done) }
}

func runSourceHealth(ctx context.Context, client *clients.ClientSet, monitor *sourceHealthMonitor, interval time.Duration) {
	defer func() {
		sourceHealthMonitors.Lock()
		if sourceHealthMonitors.clients[client] == monitor {
			delete(sourceHealthMonitors.clients, client)
		}
		close(monitor.done)
		sourceHealthMonitors.Unlock()
	}()
	log := zap.S().Named("source_health")
	probe, setupErr := newSourceHealthProbe(client)
	if setupErr != nil {
		// Without a probe there is no evidence the API server is down, so the
		// sources keep running; only their own watches can end them.
		log.Warnw("source health probe unavailable; liveness resets are disabled for this connection", diag.ClassifyError(setupErr, false).LogFields()...)
		<-ctx.Done()
		return
	}
	watched, _ := monitor.observeWatches(nil)
	failures := 0
	for {
		// Spread connection probes over 80–120% of the nominal interval.
		delay := time.Duration(float64(interval) * (0.8 + rand.Float64()*0.4))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		probeCtx, cancel := context.WithTimeout(ctx, sourceLivenessTimeout)
		err := probe(probeCtx)
		cancel()
		if ctx.Err() != nil {
			return
		}
		var progressed bool
		watched, progressed = monitor.observeWatches(watched)
		if err == nil || progressed {
			if err != nil {
				log.Debugw("source health probe failed while informers still receive events", append([]any{"consecutive_failures", failures}, diag.ClassifyError(err, false).LogFields()...)...)
			}
			failures = 0
			continue
		}
		failures++
		c := diag.ClassifyError(err, false)
		log.Debugw("source health probe failed", append([]any{"consecutive_failures", failures}, c.LogFields()...)...)
		if failures >= sourceLivenessFailures {
			close(monitor.unhealthy)
			// Keep the monitor until all subscribers have released it.
			<-ctx.Done()
			return
		}
	}
}

// newSourceHealthProbe returns a GET of the API server's /version. The returned
// function reports an error only when no HTTP response arrived: throttling,
// authentication and server errors all prove the server is reachable.
func newSourceHealthProbe(client *clients.ClientSet) (func(context.Context) error, error) {
	if client.RESTConfig == nil {
		return nil, fmt.Errorf("Kubernetes REST configuration is unavailable")
	}
	// Resolve the host exactly as client-go does, so host:port forms work.
	endpoint, _, err := rest.DefaultServerUrlFor(client.RESTConfig)
	if err != nil {
		return nil, err
	}
	endpoint.Path = strings.TrimSuffix(endpoint.Path, "/") + "/version"
	request, err := http.NewRequest(http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return nil, err
	}
	httpClient := client.HTTPClient
	if httpClient == nil {
		httpClient, err = rest.HTTPClientFor(client.RESTConfig)
		if err != nil {
			return nil, err
		}
	}
	return func(ctx context.Context) error {
		response, err := httpClient.Do(request.Clone(ctx))
		if err != nil {
			return err
		}
		// The status is ignored on purpose: any HTTP response proves the server is reachable.
		_ = response.Body.Close()
		return nil
	}, nil
}

// refusedPoint ends the follow of a point whose object could be read and whose watch the API server refused: the object the GET read (or none) is the
// complete snapshot, which the reader may have, and the refusal ends the source, which cannot follow it. Nothing is opened again: the host is told
// the denial once.
func (s *KubernetesResourcerBase[T]) refusedPoint(ctx context.Context, request resource.SourceRequest, emit resource.SourceEmitter, refused *clients.WatchRefusedError) error {
	if refused.Object != nil {
		var extractor *facts.Extractor
		if s.facts != nil {
			extractor = s.facts.For(request.Target.Provider, request.Target.Authority)
		}
		item, err := sourceObservation(s.resourceType, request.Target, request.Representation, extractor, refused.Object)
		if errors.Is(err, errSourceBindingChanged) {
			return emit.Reset(ctx, resource.SourceResetBindingChanged, "Source binding changed.")
		}
		if err != nil {
			return err
		}
		if err := emit.Snapshot(ctx, []resource.SourceObservation{item}); err != nil {
			return err
		}
	}
	coverage := resource.SourceCoverage{Enumeration: resource.EnumerationExhausted, Consistency: resource.ConsistencyPointInTime, Limitations: []string{}}
	if err := emit.EndSnapshot(ctx, coverage, resource.ContinuityBestEffort); err != nil {
		return err
	}
	return refused.Err
}

// Source leases informer handlers for one source session. The namespace and name constraints of its scope select what it follows: a name is narrowed by the API server
// (one native LIST and WATCH of that object, shared by every session of it), not read from the namespace and filtered here. A point read (SourceRequest.Point) is
// read by GET and followed by a WATCH of its name (clients.Point), so it needs get and watch on that one object and never list.
func (s *KubernetesResourcerBase[T]) Source(ctx context.Context, client *clients.ClientSet, request resource.SourceRequest, emit resource.SourceEmitter) (retErr error) {
	ctx, snapshotSpan := diag.Tracer().Start(ctx, "kubernetes.source.snapshot")
	snapshotSpan.SetAttributes(diag.KindClass(s.resourceType.Group))
	sourceLog := s.log.With("resource_type", s.resourceType.Resource)
	snapshotStart := time.Now()
	snapshotEnded, snapshotCompleted := false, false
	// failureCause keeps the native error whose class the resource.NewError returned to the host hides.
	var failureCause error
	finishSnapshot := func(err error) {
		if snapshotEnded {
			return
		}
		snapshotEnded = true
		if failureCause != nil {
			err = failureCause
		}
		elapsed := time.Since(snapshotStart)
		snapshotSpan.SetAttributes(attribute.Int64("sync_ms", elapsed.Milliseconds()))
		c := diag.EndSpan(snapshotSpan, err, false)
		diag.SourceSync(elapsed, c.Outcome)
		switch c.Outcome {
		case "failure":
			sourceLog.Warnw("source snapshot failed", append([]any{"sync_ms", elapsed.Milliseconds()}, c.LogFields()...)...)
		case "canceled", "timeout":
			sourceLog.Debugw("source snapshot canceled", append([]any{"sync_ms", elapsed.Milliseconds()}, c.LogFields()...)...)
		}
	}
	defer func() {
		finishSnapshot(retErr)
		if snapshotCompleted {
			// Session ended after a delivered snapshot: cancellation is the normal close.
			c := diag.ClassifyError(retErr, false)
			if c.Outcome == "failure" {
				sourceLog.Warnw("source session ended with error", c.LogFields()...)
			} else {
				sourceLog.Debugw("source session ended", c.LogFields()...)
			}
		}
	}()
	if client == nil || client.DynamicClient == nil || emit == nil {
		return fmt.Errorf("client and source emitter are required")
	}
	lifetime := client.InformerShutdown()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		select {
		case <-ctx.Done():
		case <-lifetime:
			cancel()
		}
	}()
	selection, err := watchSelectionOf(request.Target.Scope)
	if err != nil {
		return err
	}
	namespaces, names := selection.namespaces, selection.names
	if len(namespaces) == 0 {
		namespaces = []string{""}
	}
	if len(names) == 0 {
		names = []string{""}
	}
	queue := newSourceQueue(sourceQueueCapacity)
	initial := &initialAdds{objects: make(map[string]*unstructured.Unstructured)}
	initialHandler := initial.handler(ctx, makeSourceHandler(ctx, queue))
	var registered cache.ResourceEventHandler = initialHandler
	if selection.names != nil {
		registered = cache.FilteringResourceEventHandler{FilterFunc: hasName(selection.names), Handler: initialHandler}
	}
	leases := make([]*clients.InformerLease, 0, len(namespaces)*len(names))
	defer func() {
		for _, lease := range leases {
			if err := lease.Close(); err != nil {
				s.log.Warnw("failed to retire watch source", diag.ClassifyError(err, false).LogFields()...)
			}
		}
	}()
	classify := func(err error) error {
		failureCause = err
		if errors.Is(err, context.Canceled) {
			return err
		}
		classified := classifyWatchError(err)
		c := diag.ClassifyError(err, false)
		snapshotSpan.AddEvent("probe_failed", trace.WithAttributes(attribute.String("error.class", c.Class), attribute.String("k8s.reason", c.Reason), attribute.String("watch.code", classified.code)))
		sourceLog.Warnw("source probe failed", append([]any{"watch_code", classified.code}, c.LogFields()...)...)
		return resource.NewError(classified.code, classified.message)
	}
	options := []clients.InformerOption{clients.WithListProbe(classify)}
	if request.Point != nil {
		// The scope names the point (the SDK checks it): one namespace, or none, and its name. It is read by GET and followed by a WATCH of its name, never listed.
		options = append(options, clients.Point())
	}
	for _, namespace := range namespaces {
		for _, name := range names {
			lease, err := client.AcquireInformer(ctx, namespace, s.resourceType, registered, append(options, clients.ObjectName(name))...)
			var refused *clients.WatchRefusedError
			if errors.As(err, &refused) {
				return s.refusedPoint(ctx, request, emit, refused)
			}
			if err != nil {
				if failureCause == nil {
					failureCause = err
					sourceLog.Warnw("source informer acquisition failed", diag.ClassifyError(err, false).LogFields()...)
				}
				return err
			}
			leases = append(leases, lease)
		}
	}
	syncCtx, stopSync := context.WithTimeout(ctx, 30*time.Second)
	defer stopSync()
	// A read that is refused after the follow began ends it with the refusal: a point informer stops, and a list's informer would ask for ever and tell nobody.
	refused, stopWaiting := firstRefusal(leases)
	defer stopWaiting()
	for _, lease := range leases {
		if !lease.WaitForSync(syncCtx) {
			if failure := lease.Failure(); failure != nil {
				return classify(failure)
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			snapshotSpan.AddEvent("sync_timeout", trace.WithAttributes(attribute.Int64("timeout_ms", 30000)))
			sourceLog.Warnw("informer cache sync timed out", "reason", "sync_timeout", "timeout_ms", 30000)
			return resource.NewError("UNAVAILABLE", "informer cache sync timed out")
		}
	}
	reset := func() error {
		snapshotSpan.AddEvent("overflow")
		sourceLog.Warnw("source event queue overflowed; requesting reset", "reason", "queue_overflow", "capacity", sourceQueueCapacity)
		return emit.Reset(ctx, resource.SourceResetOverflow, fmt.Sprintf("informer event queue exceeded %d items", sourceQueueCapacity))
	}
	if queue.overflow() {
		return reset()
	}
	staging := initial.take()
	for _, event := range queue.take() {
		key := event.object.GetNamespace() + "/" + event.object.GetName()
		if event.kind == "delete" {
			delete(staging, key)
		} else {
			staging[key] = event.object
		}
	}
	var extractor *facts.Extractor
	if s.facts != nil {
		extractor = s.facts.For(request.Target.Provider, request.Target.Authority)
	}
	batch := make([]resource.SourceObservation, 0, resource.MaxSourceBatchItems)
	for _, u := range staging {
		item, err := sourceObservation(s.resourceType, request.Target, request.Representation, extractor, u)
		if err != nil {
			if errors.Is(err, errSourceBindingChanged) {
				return emit.Reset(ctx, resource.SourceResetBindingChanged, "Source binding changed.")
			}
			return err
		}
		batch = append(batch, item)
		if len(batch) == resource.MaxSourceBatchItems {
			if queue.overflow() {
				return reset()
			}
			if err := emit.Snapshot(ctx, batch); err != nil {
				return err
			}
			batch = make([]resource.SourceObservation, 0, resource.MaxSourceBatchItems)
		}
	}
	if queue.overflow() {
		return reset()
	}
	if len(batch) != 0 {
		if err := emit.Snapshot(ctx, batch); err != nil {
			return err
		}
	}
	if queue.overflow() {
		return reset()
	}
	coverage := resource.SourceCoverage{
		Enumeration: resource.EnumerationExhausted,
		Consistency: resource.ConsistencyBestEffort,
		Limitations: []string{"informer cache readiness is not a point-in-time snapshot", "startup events are reconciled by key, not by native revision handoff"},
	}
	if err := emit.EndSnapshot(ctx, coverage, resource.ContinuityBestEffort); err != nil {
		return err
	}
	finishSnapshot(nil)
	snapshotCompleted = true
	sourceLog.Debugw("source snapshot delivered", "sync_ms", time.Since(snapshotStart).Milliseconds(), "namespaces", len(namespaces), "names", len(selection.names))
	watched := make([]watchProgress, len(leases))
	for i, lease := range leases {
		watched[i] = lease.Informer
	}
	unhealthy, releaseHealth, err := acquireSourceHealth(ctx, client, watched)
	if err != nil {
		return err
	}
	defer releaseHealth()
	ready := (<-chan struct{})(queue.ready)
	var window <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case failure := <-refused:
			return classify(failure)
		case <-unhealthy:
			snapshotSpan.AddEvent("source.continuity_lost")
			sourceLog.Warnw("source continuity lost; Kubernetes API health probes failed repeatedly", "reason", "health_probe_failed")
			return emit.Reset(ctx, resource.SourceResetContinuityLost, "Kubernetes API is unreachable; informer events are not being delivered")
		case <-window:
			ready, window = queue.ready, nil
		case <-ready:
			for events := range slices.Chunk(queue.take(), resource.MaxSourceBatchItems) {
				changes := make([]resource.SourceChange, len(events))
				for i, event := range events {
					changes[i], err = sourceChange(s.resourceType, request.Target, request.Representation, extractor, event)
					if errors.Is(err, errSourceBindingChanged) {
						return emit.Reset(ctx, resource.SourceResetBindingChanged, "Source binding changed.")
					}
					if err != nil {
						return err
					}
				}
				if queue.overflow() {
					return reset()
				}
				if err := emit.Changes(ctx, changes, nil); err != nil {
					return err
				}
			}
			if queue.overflow() {
				return reset()
			}
			ready, window = nil, time.After(sourceChangeWindow)
		}
	}
}
