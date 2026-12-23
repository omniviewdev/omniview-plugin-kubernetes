package logs

// A live session of signals is of one generation of its connection. It holds the client of that generation from its
// opening to its end, and everything that it reads, it reads with it: a session that is open while the connection is
// started again ends, and never reads with the client of the next generation.

import (
	"context"
	"sync"

	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// Signals is the logs of signals.
type Signals struct {
	*siglogs.Service
	lend lender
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
}

// hold borrows the client of the connection of route, and keeps it until the lease is released. A generation that is
// retired first ends the session that was opened on it, and tells sink.
func (s *Signals) hold(ctx context.Context, route resourcev2.AccessRoute, sink signals.Sink) (*lease, error) {
	l := &lease{released: make(chan struct{}), over: make(chan struct{}), opened: make(chan signals.Session, 1)}
	l.release = sync.OnceFunc(func() { close(l.released) })
	ready := make(chan error, 1)
	go func() {
		defer close(l.over)
		lent := false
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
					_ = session.Close(ctx)
					_ = sink.Report(ctx, signals.SessionEvent{
						Kind: signals.SessionEnded, Cause: signals.EndConnectionLost,
						Message: "The connection was started again.",
					})
				}
			}
			return nil
		})
		if !lent {
			ready <- err
		}
	}()
	if err := <-ready; err != nil {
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
		context.WithValue(ctx, heldKey{}, &lease.held), request, &endingSink{Sink: sink, ended: lease.release})
	if err == nil && lease.held.generation.Err() != nil {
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
	err := s.Sink.Report(ctx, event)
	if event.Kind == signals.SessionEnded {
		s.ended()
	}
	return err
}

// heldSession is a session with the client that it holds, which closing it gives back.
type heldSession struct {
	signals.Session
	lease *lease
}

func (s *heldSession) Close(ctx context.Context) error {
	err := s.Session.Close(ctx)
	s.lease.release()
	select {
	case <-s.lease.over:
		return err
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}
