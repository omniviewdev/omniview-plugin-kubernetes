package credentials

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

var (
	errBound = resourcev2.NewError("UNSUPPORTED", "This connection signs in with a stored credential, which this operation does not support yet.")
	// errNoTarget is what the start of a bound connection fails with when the server that its clients send their requests to cannot be
	// told to the host as an origin: a socket, or an address with a path (a proxy that routes by it), a user name, a query or a
	// fragment. The host holds a credential to the server that it was approved for, which it cannot do for an address it is not told,
	// so the credential is not leased and nothing is sent. The reason is fixed: it names neither the address nor the kubeconfig.
	errNoTarget = resourcev2.NewError("UNSUPPORTED", "This connection signs in with a stored credential, and its server cannot be told to Omniview as an origin (a socket, or an address with a path), so it did not start.")
	// errNotStarted is what an operation that would run as the kubeconfig's identity gets while the registry does not hold the
	// connection as started in its current generation: it is not started, it is being stopped, it is between two
	// generations, or the start that is running was replaced by a newer one. Whether it is bound is not known then.
	errNotStarted = resourcev2.NewError("UNSUPPORTED", "This operation needs the connection to be started first, so that how it signs in is known.")
	// errSuperseded is what a start of a connection gets when a newer start of it has begun since: the SDK abandons a start
	// that does not end in time, and destroys the client that such a start returns late.
	errSuperseded = resourcev2.NewError("UNAVAILABLE", "This start of the connection was replaced by a newer one.")
	// errIdentityEnded is why a session that was opened with the identity of the kubeconfig ended: the connection signs in another way now.
	errIdentityEnded = resourcev2.NewError("UNAVAILABLE", "This session was opened with the identity of the connection's kubeconfig, and the connection now signs in with a stored credential, so it ended.")
)

// IdentityEnded reports whether err, which a session's context was cancelled with (context.Cause), says that the session ended because
// the connection stopped signing in as the identity of its kubeconfig.
func IdentityEnded(err error) bool { return errors.Is(err, errIdentityEnded) }

// Registry is what the process knows of the credential broker: whether it is on, and how each connection that is started
// in the process signs in. The provider fills it as it starts and stops client generations, and the operations that build
// a client of their own from the kubeconfig ask it (AdmitFileIdentity).
//
// The rule, stated once. With the broker on, an operation may run as the identity of the kubeconfig file only for a
// connection that the registry holds as started, bound to no credential, and in its current generation, at the moment it
// asks; and an operation that keeps what it built from the file (a cache of clients, a tunnel, a loop that reconnects) asks
// again every time it uses it. It decides at use, not when it builds. A connection that the registry does not hold that way
// is refused, whatever the reason: the identity of the file is never the default. The generations of one connection are
// numbered as they are opened, and the numbers only grow: a generation that is older than one that has been opened since can
// neither enter the registry nor take the entry of another out of it, so the order in which starts finish and generations
// are destroyed does not matter. What an operation builds from the file carries the number of the generation it was admitted
// under (its epoch), and is not used under another. With the broker off nothing is asked and every operation may, as it
// always could.
//
// A session that runs as the file's identity and goes on after the operation that opened it (a terminal, a port forward, a
// tunnel) belongs to the connection's identity and not to a generation (FileIdentitySession). When the identity changes, which
// is when a start of the connection finds that a credential is bound to it, every such session ends, before the start goes on.
// A restart that signs in as the file again is no change of identity, and the session goes on, as it did before the broker. A
// rotation of a credential's material is no change either, and it is no restart.
type Registry struct {
	enabled bool

	mu sync.RWMutex
	// last is the number of the generation that was opened last, of any connection.
	last uint64
	// newest is, for each connection, the number of the generation that was opened last.
	newest map[string]uint64
	// started is, for each connection, the generation that has committed and has not closed.
	started map[string]*Generation
	// eras is, for each connection that signs in as the kubeconfig's identity, the sessions that were opened as that identity.
	eras map[string]*streams
	// ending are, by connection, the eras that have ended and whose sessions are not all over.
	ending map[string][]*streams
	// identities is, for each connection, whether it may run as the kubeconfig's identity right now and in which era of its identity.
	identities map[string]*identity
}

// identity is what a request asks about its connection: one atomic read, and no lock.
type identity struct {
	// file is the number of the era that the connection may run as the kubeconfig's identity in right now, and 0 when it may not: it
	// is not started, is being stopped, is between two generations, or is bound. It is written under Registry.mu (refreshLocked).
	file atomic.Uint64
	// era is the number of the current era of the connection's identity. An era ends when a start finds a credential bound to the
	// connection, and only then: a restart that signs in as the file again, and a rotation of a credential, are not changes. It is
	// guarded by Registry.mu.
	era uint64
}

// NewRegistry returns the registry of a process whose broker is on or off (see EnvEnabled).
func NewRegistry(enabled bool) *Registry {
	return &Registry{
		enabled: enabled,
		newest:  make(map[string]uint64),
		started: make(map[string]*Generation),
		eras:    make(map[string]*streams),
		ending:  make(map[string][]*streams),

		identities: make(map[string]*identity),
	}
}

// Enabled reports whether the broker is on: whether the plugin declares its slot.
func (r *Registry) Enabled() bool { return r != nil && r.enabled }

// Open acquires what the connection's client generation authenticates with, under ctx, which must be the context of
// CreateClient or OnStart. It returns a generation that is bound to a credential, or one that is not, when no
// source is attached to the slot (the host binds none to the connection, or does not know the broker), and an error
// when the connection is bound and its credential cannot be had: the start must fail then, and never go on with
// the identity of the kubeconfig. The generation is numbered when Open begins, so that it is older than any that
// begins after it however long it takes, and it is not visible to AdmitFileIdentity until Commit.
//
// A bound connection tells the host where it sends the credential: the origin of the server that its clients send their requests
// to. server says what that server is, as the clients take it, and is asked only when a source is attached to the slot, so that a
// connection that is bound to nothing starts as it always did whatever its server is. A bound connection whose server cannot be an
// origin does not start (errNoTarget), and neither does one that server refuses with a reason of its own: an error of the SDK's class
// of resource errors (resourcev2.NewError) is the reason that the start fails with, as it is, and must name nothing of what it refuses.
//
// When a source is attached to the slot the connection signs in with a credential from then on, whether or not this start can
// follow it, and the sessions that were opened as the file's identity end before Open returns.
func (r *Registry) Open(ctx context.Context, connectionID string, server func() (string, error)) (*Generation, error) {
	return r.open(ctx, connectionID, func(ctx context.Context, slot string, log logging.Logger) (*Bearer, bool, error) {
		return acquire(ctx, slot, server, log)
	})
}

// acquirer is how a start finds what the connection signs in with: acquire, in the plugin.
type acquirer func(ctx context.Context, slot string, log logging.Logger) (bearer *Bearer, bound bool, err error)

func (r *Registry) open(ctx context.Context, connectionID string, find acquirer) (*Generation, error) {
	seq := r.begin(connectionID)
	bearer, bound, err := find(ctx, SlotAccess, logging.Default().Named("credentials").With(logging.String("connection", connectionID)))
	if bound {
		r.endEra(connectionID)
	}
	if err != nil {
		return nil, err
	}
	return &Generation{registry: r, id: connectionID, seq: seq, bearer: bearer}, nil
}

// begin numbers the generation that is being opened for the connection, which is now its newest.
func (r *Registry) begin(connectionID string) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.last++
	r.newest[connectionID] = r.last
	r.refreshLocked(connectionID)
	return r.last
}

// refreshLocked brings what a request reads of the connection up to date with the generations that are started and the newest. Whoever
// changes either calls it before it lets go of the lock.
func (r *Registry) refreshLocked(connectionID string) {
	id := r.identities[connectionID]
	if id == nil {
		id = &identity{era: 1}
		r.identities[connectionID] = id
	}
	g := r.started[connectionID]
	if g != nil && g.seq == r.newest[connectionID] && !g.Bound() {
		id.file.Store(id.era)
		return
	}
	id.file.Store(0)
}

// endEra ends the sessions that were opened as the kubeconfig's identity for the connection: it signs in another way now.
func (r *Registry) endEra(connectionID string) {
	r.mu.Lock()
	if era := r.eras[connectionID]; era != nil {
		r.ending[connectionID] = append(r.ending[connectionID], era)
		delete(r.eras, connectionID)
	}
	r.identities[connectionID].era++ // the identity changed: what was built in the era that ended is not of the next one
	r.refreshLocked(connectionID)
	eras := slices.Clone(r.ending[connectionID])
	r.mu.Unlock()
	// Also the eras that another start is ending: none of this one goes on before they are over.
	endAll(eras)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.ending[connectionID] = unfinished(r.ending[connectionID]); len(r.ending[connectionID]) == 0 {
		delete(r.ending, connectionID)
	}
}

// acquire is the start of a generation, for the slot. It decides, from the source lookup:
//
//   - no source context (the context is not one of a credential-enabled start), or a slot that is declared and
//     has no source attached: the connection is not bound, and acquire returns no holder and no error;
//   - any other failure of the lookup, an undeclared slot (a mistyped name) among them: an error;
//   - a source: the connection is bound, whatever follows; the source that is followed tells the host where the
//     credential is sent (reporting), the holder follows it (follow), and the start fails if either fails, for any reason.
func acquire(ctx context.Context, slot string, server func() (string, error), log logging.Logger) (*Bearer, bool, error) {
	_, err := credential.SourceFor(ctx, slot)
	switch {
	case err == nil:
	case errors.Is(err, credential.ErrCredentialRequired), errors.Is(err, credential.ErrNoSourceContext):
		return nil, false, nil
	default:
		return nil, false, err
	}
	source, err := reporting(ctx, slot, server)
	if err != nil {
		return nil, true, err
	}
	bearer, err := follow(ctx, source, slot, log)
	return bearer, true, err
}

// reporting is the source of the slot that tells the host, with every Get and Watch, the origin of the server that the credential is
// sent to (credential.WithTarget), so that the host can compare it with the server that the credential was approved for. A server that
// cannot be had, or that is not an origin (a socket, or an address with a path, a user name, a query or a fragment), is errNoTarget:
// the credential is not leased, and nothing is sent. So is a server that refuses to be told with a reason of its own: the start fails
// with that reason (reasonOf).
func reporting(ctx context.Context, slot string, server func() (string, error)) (credential.Source, error) {
	address, err := server()
	if err != nil {
		return nil, reasonOf(err)
	}
	origin, err := credential.Origin(address)
	if err != nil {
		return nil, errNoTarget
	}
	return credential.SourceFor(ctx, slot, credential.WithTarget(origin))
}

// reasonOf is what a start fails with when the server of its connection cannot be had: the reason of the server's own when it is a
// classified resource error, which is a sentence that the server fixed and that names nothing of what it refused, and errNoTarget for
// any other failure, whose text may name the address or the file.
func reasonOf(err error) error {
	var classified *resourcev2.ResourceOperationError
	if errors.As(err, &classified) {
		return err
	}
	return errNoTarget
}

// follow is the start of a bound generation: one Get of the host, and a watch that runs on the lifetime of the
// generation (ctx), not on the start's deadline. If the credential cannot be had, for any reason (it has to be
// entered again, is deleted, needs a grant, the host is unreachable), the error is returned and the start fails: it
// never goes on with the identity of the kubeconfig.
func follow(ctx context.Context, source credential.Source, slot string, log logging.Logger) (*Bearer, error) {
	b := newBearer(ctx, source, log)
	if err := b.start(slot); err != nil {
		b.Close()
		return nil, err
	}
	return b, nil
}

// start gets the first token, opens the watch, applies the notification that tells the current revision and runs the
// watch. A holder that has no token after that cannot serve the connection: the start fails as one whose credential
// has to be entered again does.
func (b *Bearer) start(slot string) error {
	if err := b.fetch(b.ctx); err != nil {
		return err
	}
	stream, err := b.source.Watch(b.ctx)
	if err != nil {
		return err
	}
	current, err := stream.Recv()
	if err == nil {
		err = b.apply(b.ctx, current)
	}
	if err == nil && !b.holding() {
		err = &credential.FailureError{Kind: credential.ErrInteractionRequired, Slot: slot}
	}
	if err != nil {
		_ = stream.Close()
		return err
	}
	b.stopped = make(chan struct{})
	go b.watch(stream)
	return nil
}

// Generation is what one client generation of a connection holds of the broker: the token that authenticates it, when
// the connection is bound, and its entry in the registry. The ClientSet keeps it, and its destroy closes it.
type Generation struct {
	registry *Registry
	id       string
	// seq is the place of the generation in the numbering of its connection's generations (Registry.begin).
	seq    uint64
	bearer *Bearer
	once   sync.Once
}

// Bound reports whether the generation authenticates with a leased token. A generation that is not bound is the
// generation of a connection that no credential is bound to: it runs on the kubeconfig's own identity, as it always did.
func (g *Generation) Bound() bool { return g != nil && g.bearer != nil }

// Wrap is the rest.Config.Wrap function of a bound generation's clients.
func (g *Generation) Wrap(base http.RoundTripper) http.RoundTripper { return g.bearer.Wrap(base) }

// Scope returns the context of a long-lived stream that the generation's clients open, and marks it as tied to the identity of the
// connection (tie.Session). For a generation that is bound it ends with the credential (see Bearer.Scope), and what accepts it asks that
// it is this credential's. For one that is bound to no credential the identity is the kubeconfig's, and the context is a session of the
// connection (FileIdentitySession): it ends with its era whatever its parent is.
func (g *Generation) Scope(parent context.Context) (context.Context, context.CancelFunc) {
	if !g.Bound() {
		// The identity is the file's: the stream ends with its era, whatever its parent is, and is refused at once where the connection
		// does not run as the file's identity (it is not started in this generation, or is bound).
		ctx, cancel, err := g.registry.FileIdentitySession(parent, g.id)
		if err != nil {
			ctx, cancel = context.WithCancel(parent)
			cancel()
			return tie.Mark(ctx, tie.Session{Connection: g.id}), cancel
		}
		return ctx, cancel
	}
	ctx, ends, cancel := g.bearer.scope(parent)
	return tie.Mark(ctx, tie.Session{Connection: g.id, Holder: g.bearer, Ends: ends}), cancel
}

// Commit makes the generation the started one of its connection, unless a newer generation of the connection has been opened
// since this one was: then it returns errSuperseded and registers nothing, so that a start that ends late never takes the
// place of what a newer one registered.
func (g *Generation) Commit() error {
	r := g.registry
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.newest[g.id] != g.seq {
		return errSuperseded
	}
	r.started[g.id] = g
	r.refreshLocked(g.id)
	return nil
}

// Close ends the generation: its entry leaves the registry (never the entry of another generation), and its token is wiped
// and what was opened under it ends. The sessions that were opened as the file's identity are not the generation's: they
// belong to the connection's identity, and go on across a restart that signs in as the file again. It is safe to call more
// than once, and on a nil generation.
func (g *Generation) Close() error {
	if g == nil {
		return nil
	}
	g.once.Do(func() {
		g.registry.mu.Lock()
		if g.registry.started[g.id] == g {
			delete(g.registry.started, g.id)
			g.registry.refreshLocked(g.id)
		}
		g.registry.mu.Unlock()
		if g.bearer != nil {
			g.bearer.Close()
		}
	})
	return nil
}

// String and GoString keep a generation out of anything that prints it.
func (*Generation) String() string   { return "[REDACTED]" }
func (*Generation) GoString() string { return "[REDACTED]" }

// AdmitFileIdentity is the question of an operation that would run as the identity of the kubeconfig file, for the connection:
// may it, now? It follows the rule of the Registry. It returns the epoch the operation is admitted under: the number of the
// generation that is started and bound to no credential. With the broker off it returns 0 and no error, as it did before the
// broker. The refusal is of the class UNSUPPORTED and carries a fixed sentence, which says whether the connection is bound or
// is not known to be started.
func (r *Registry) AdmitFileIdentity(connectionID string) (uint64, error) {
	if !r.Enabled() {
		return 0, nil
	}
	r.mu.RLock()
	g := r.started[connectionID]
	current := g != nil && g.seq == r.newest[connectionID]
	r.mu.RUnlock()
	switch {
	case !current:
		return 0, errNotStarted
	case g.Bound():
		return 0, errBound
	default:
		return g.seq, nil
	}
}

// FileIdentityEra is AdmitFileIdentity for what is built from the kubeconfig file and used for as long as the identity stays the same
// (the clients of a side path): it returns the era of the connection's identity that the clients are built in, which a request asks about
// with one atomic read, and refuses once the identity has changed. A restart that signs in as the file again is no change, so the clients
// of an operation that spans one go on, as the sessions of the file's identity do. With the broker off it returns no era and no error.
func (r *Registry) FileIdentityEra(connectionID string) (tie.Era, error) {
	if !r.Enabled() {
		return tie.Era{}, nil
	}
	r.mu.RLock()
	g := r.started[connectionID]
	current := g != nil && g.seq == r.newest[connectionID]
	var id *identity
	var era uint64
	if current {
		id = r.identities[connectionID]
		era = id.era
	}
	r.mu.RUnlock()
	switch {
	case !current:
		return tie.Era{}, errNotStarted
	case g.Bound():
		return tie.Era{}, errBound
	}
	return tie.NewEra(era, &id.file), nil
}

// RequireFileIdentity is AdmitFileIdentity for an operation that does not keep what it builds.
func (r *Registry) RequireFileIdentity(connectionID string) error {
	_, err := r.AdmitFileIdentity(connectionID)
	return err
}

// FileIdentitySession is AdmitFileIdentity for an operation that opens a session that goes on after the operation returns (a
// terminal, a port forward, a tunnel). It returns the context of the session: it ends with parent, with the function that it
// returns, and when the connection stops signing in as the kubeconfig's identity, before the start that finds a credential
// bound to the connection goes on. What is registered with the Ends of the session (tie.Session) is over by then too. A
// refused operation gets the error and no context. With the broker off the context is parent, and the function does
// nothing.
func (r *Registry) FileIdentitySession(parent context.Context, connectionID string) (context.Context, context.CancelFunc, error) {
	if !r.Enabled() {
		return parent, func() {}, nil
	}
	era, number, err := r.sessions(connectionID)
	if err != nil {
		return nil, nil, err
	}

	ctx, cancel := context.WithCancelCause(parent)
	ends := &tie.Ends{}
	ctx = tie.Mark(ctx, tie.Session{Connection: connectionID, Era: number, Ends: ends})
	session := era.add(func() {
		cancel(errIdentityEnded)
		ends.Run() // what the session holds open is closed when the start that ended it goes on
	})
	if session == nil {
		// The identity changed between the admission and now.
		cancel(errBound)
		return nil, nil, errBound
	}
	// A session that ends of itself is registered until what it holds is closed: a start that comes meanwhile waits.
	context.AfterFunc(ctx, func() { ends.Drain(func() { era.remove(session) }) })
	return ctx, func() { cancel(nil) }, nil
}

// sessions returns the sessions of the connection that run as the file's identity, and the number of the era they are of, for a
// connection that may open another: the lock that the registry is read under is enough unless the connection has none yet.
func (r *Registry) sessions(connectionID string) (*streams, uint64, error) {
	r.mu.RLock()
	admitted := r.admitLocked(connectionID)
	r.mu.RUnlock()
	if admitted.err != nil || admitted.streams != nil {
		return admitted.streams, admitted.era, admitted.err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if admitted = r.admitLocked(connectionID); admitted.err != nil {
		return nil, 0, admitted.err
	}
	if r.eras[connectionID] == nil {
		r.eras[connectionID] = newStreams()
	}
	return r.eras[connectionID], admitted.era, nil
}

type admission struct {
	streams *streams
	era     uint64
	err     error
}

// admitLocked is AdmitFileIdentity under the lock, with the sessions that the connection has and the era they are of.
func (r *Registry) admitLocked(connectionID string) admission {
	g := r.started[connectionID]
	switch {
	case g == nil || g.seq != r.newest[connectionID]:
		return admission{err: errNotStarted}
	case g.Bound():
		return admission{err: errBound}
	}
	return admission{streams: r.eras[connectionID], era: r.identities[connectionID].era}
}
