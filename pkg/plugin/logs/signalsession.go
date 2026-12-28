package logs

// A live session of signals is of one generation of its connection. It holds the client of that generation from its
// opening to its end, and everything that it reads, it reads with it: a session that is open while the connection is
// started again ends, and never reads with the client of the next generation.

import (
	"context"
	"sync"
	"sync/atomic"

	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// Signals is the logs of signals.
type Signals struct {
	*siglogs.Service
	lend lender
	// opened, where a test sets it, runs as the session is open and before Open looks at its generation. over is closed
	// once the client is given back.
	opened func(over <-chan struct{})
}

// NewSignals serves the logs of signals, which read the cluster with the clients that borrow lends.
func NewSignals(borrow ClientBorrower) (*Signals, error) {
	lend := lend(borrow)
	service, err := siglogs.NewService(SignalsOptions(borrow))
	if err != nil {
		return nil, err
	}
	return &Signals{Service: service, lend: lend}, nil
}

// reading is what a session, or a read of rows, of signals keeps in the contexts of what it runs.
type reading struct {
	mu sync.Mutex
	// pods is the Pod of each source that a catalog has: a log is read by the name of its Pod, and is of the source
	// only where the name is still of that Pod.
	pods map[podSourceKey]types.UID
	// refused is set once a log has been refused.
	refused atomic.Bool
}

// podSourceKey names a source of one subject of a read. Two subjects may have a source of one id, each as its own list
// has it, which is not one Pod where one of the lists is behind.
type podSourceKey struct {
	resource, namespace, name, incarnation, source string
}

func podSourceOf(s subject, source string) podSourceKey {
	return podSourceKey{resource: s.resource, namespace: s.namespace, name: s.name, incarnation: s.incarnation, source: source}
}

// readingKey is the key of the reading in the contexts.
type readingKey struct{}

func readingOf(ctx context.Context) *reading {
	r, _ := ctx.Value(readingKey{}).(*reading)
	return r
}

// note says which Pod a source is of; an empty UID forgets a source that the catalog no longer has.
func (r *reading) note(source podSourceKey, pod types.UID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if pod == "" {
		delete(r.pods, source)
		return
	}
	if r.pods == nil {
		r.pods = map[podSourceKey]types.UID{}
	}
	r.pods[source] = pod
}

func (r *reading) pod(source podSourceKey) (types.UID, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	pod, ok := r.pods[source]
	return pod, ok
}

// errRefused is what a read of rows answers that was refused every log that it asked for.
var errRefused = resourcev2.NewError("FORBIDDEN", reasonDenied)

// Query answers a read of the rows of logs. One that has no line because a log was refused is a refusal, and not a
// resource that has said nothing.
func (s *Signals) Query(ctx context.Context, request signals.QueryRequest) (signals.QueryResponse, error) {
	read := &reading{}
	response, err := s.Service.Query(context.WithValue(ctx, readingKey{}, read), request)
	if err != nil || !read.refused.Load() {
		return response, err
	}
	for i := range response.Frames {
		if response.Frames[i].Rows != 0 {
			return response, nil
		}
	}
	return signals.QueryResponse{}, errRefused
}

// errGenerationOver is why nothing is read for a session whose generation was retired.
var errGenerationOver = resourcev2.NewError("UNAVAILABLE", "The connection was started again.")

// heldKey is the key of the client that a session holds, in the contexts of what it runs.
type heldKey struct{}

// held is the client of the generation that a session is of.
type held struct {
	connection string
	client     kubernetes.Interface
	// generation ends when the generation is retired.
	generation context.Context
}

// ofSession lends the client that the session of ctx holds, and no other; and what lend lends where ctx is of no
// session, as a read of rows is.
func ofSession(lend lender) lender {
	return func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		session, ok := ctx.Value(heldKey{}).(*held)
		if !ok {
			return lend(ctx, route, use)
		}
		if route.Connection != session.connection || session.generation.Err() != nil {
			return errGenerationOver
		}
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(session.generation, cancel)()
		return use(ctx, session.client)
	}
}

// lease is a client that is held until it is let go of, or its generation is retired.
type lease struct {
	held held
	// release lets the client go. It can be called more than once.
	release func()
	// released is closed by release, and over once the lease is given back.
	released, over chan struct{}
	// opened gives the session once it is open.
	opened chan signals.Session
	// reporting is the context of the report of a retirement, which silence ends.
	reporting context.Context
	silence   context.CancelFunc
}

// retired reports whether the generation was retired under the lease. Its context ends too when the lease is let go of,
// as a session that is over does at once, maybe before Open has returned: that session has opened.
func (l *lease) retired() bool {
	if l.held.generation.Err() == nil {
		return false
	}
	select {
	case <-l.released:
		return false // released before the context ended, which it did for that
	default:
		return true
	}
}

// hold borrows the client of the connection of route, and keeps it until the lease is released. A generation that is
// retired first ends the session that was opened on it, and tells sink.
func (s *Signals) hold(ctx context.Context, route resourcev2.AccessRoute, sink signals.Sink) (*lease, error) {
	l := &lease{released: make(chan struct{}), over: make(chan struct{}), opened: make(chan signals.Session, 1)}
	l.release = sync.OnceFunc(func() { close(l.released) })
	l.reporting, l.silence = context.WithCancel(ctx)
	ready := make(chan error, 1)
	go func() {
		defer close(l.over)
		defer l.silence()
		lent, retired := false, false
		var session signals.Session
		err := s.lend(ctx, route, func(generation context.Context, client kubernetes.Interface) error {
			l.held = held{connection: route.Connection, client: client, generation: generation}
			lent = true
			ready <- nil
			select {
			case session = <-l.opened:
			case <-l.released:
				return nil
			}
			select {
			case <-l.released:
			case <-generation.Done():
				// A generation that ends with ctx is the host's doing, which has no session left to be told.
				if ctx.Err() == nil {
					// What reads is stopped while the client is still held; the host is told once it is given back.
					_ = session.Close(ctx)
					retired = true
				}
			}
			return nil
		})
		if !lent {
			ready <- err
			return
		}
		if retired {
			// A host that takes no report holds neither the client nor a Close, which ends this.
			_ = sink.Report(l.reporting, signals.SessionEvent{
				Kind: signals.SessionEnded, Cause: signals.EndConnectionLost, Message: "The connection was started again.",
			})
		}
	}()
	if err := <-ready; err != nil {
		l.silence()
		return nil, err
	}
	return l, nil
}

// Open opens a live session, of the generation that the connection is of now.
func (s *Signals) Open(ctx context.Context, request signals.OpenRequest, sink signals.Sink) (signals.Session, error) {
	_, route, err := named(request.Origin)
	if err != nil {
		return nil, providerError(err)
	}
	lease, err := s.hold(ctx, route, sink)
	if err != nil {
		return nil, providerError(err)
	}
	session, err := s.Service.Open(
		context.WithValue(context.WithValue(ctx, heldKey{}, &lease.held), readingKey{}, &reading{}),
		request, &endingSink{Sink: sink, ended: lease.release})
	if s.opened != nil {
		s.opened(lease.over)
	}
	if err == nil && lease.retired() {
		_ = session.Close(ctx)
		err = providerError(errGenerationOver)
	}
	if err != nil {
		lease.release()
		<-lease.over
		return nil, err
	}
	lease.opened <- session
	return &heldSession{Session: session, lease: lease}, nil
}

// endingSink lets go of what the session holds once it has reported its end.
type endingSink struct {
	signals.Sink
	ended func()
}

func (s *endingSink) Report(ctx context.Context, event signals.SessionEvent) error {
	if event.Kind == signals.SessionEnded {
		s.ended()
	}
	return s.Sink.Report(ctx, event)
}

// heldSession is a session with the client that it holds, which closing it gives back.
type heldSession struct {
	signals.Session
	lease *lease
}

func (s *heldSession) Close(ctx context.Context) error {
	err := s.Session.Close(ctx)
	s.lease.silence()
	s.lease.release()
	select {
	case <-s.lease.over:
		return err
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}
