package credentials

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	utilnet "k8s.io/apimachinery/pkg/util/net"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

const (
	// hostCallTimeout bounds every call of the holder that waits for the host to answer: the Get of the lease, at
	// the start and for each new revision, and the report of a rejection. The watch has no bound of its own: it
	// lasts as long as the generation.
	hostCallTimeout = 10 * time.Second

	// rejectionStrikes is how many 401 answers to as many requests of one revision it takes to report the
	// revision as rejected. One report parks the credential until the user replaces it, and a single 401 can
	// be transient.
	rejectionStrikes = 2

	// resubscribeLimit is how many times in a row the holder opens its watch again after the host ended it
	// with ResourceExhausted before it gives the credential up.
	resubscribeLimit = 3
)

var (
	// errUnavailable is returned when the credential cannot serve this request or its response.
	errUnavailable = resourcev2.NewError("UNAUTHORIZED", "The credential of this connection is not available.")
	// errInsecure is what a request gets that is not made over TLS: client-go does not read a kubeconfig's
	// authentication for a server that is not secure either, and nothing was sent.
	errInsecure = resourcev2.NewError("UNSUPPORTED", "The credential of this connection is only sent over TLS.")
	// errUntied is what a request for an upgraded connection gets that does not run in the scope of the credential (Bearer.Scope): such a
	// connection belongs to its executor and ends only with the context it was given, so it is not opened under a context that the drop of
	// the credential does not end.
	errUntied = resourcev2.NewError("UNAVAILABLE", "This stream is not tied to the credential its connection signs in with, so it was not opened.")
)

// token is the one revision of a credential that a holder serves. Its secret is the only copy of the token
// that the holder keeps, and it is wiped when the revision is replaced, dropped or closed.
type token struct {
	revision uint64
	secret   []byte
	// lease is the lease the secret came from, without its material: the handle and the receipt that a report
	// of rejection needs.
	lease credential.Lease
	// strikes counts the 401 answers of this revision since it last answered a request, and reported is set once
	// for the revision: both belong to the revision, so a revision that replaced this one starts clean.
	strikes  atomic.Int32
	reported atomic.Bool
}

func (t *token) wipe() {
	clear(t.secret)
	t.lease.Wipe()
}

// String and GoString keep a token out of anything that prints it.
func (*token) String() string   { return "[REDACTED]" }
func (*token) GoString() string { return "[REDACTED]" }

// Bearer holds the token that authenticates one client generation of one connection, in memory and for the
// current revision only, and follows the revisions of its source: a higher active revision replaces the token
// (one Get of the host, not one for each request), and a status that ends the credential's use drops it. From
// then on every request is refused before anything is sent. It sends the 401 answers of the API server back to
// the host as a rejection of the lease, after two of them.
//
// It lives as long as the generation: Close, which the generation's destroy calls, ends its watch, wipes its
// token and returns once the watch is over, its stream closed, and its reports are done. A goroutine of it can still be on
// its way out then.
type Bearer struct {
	source credential.Source
	log    logging.Logger

	ctx    context.Context
	cancel context.CancelFunc
	// stopped is closed when the watch has ended. It is nil until the watch runs.
	stopped chan struct{}
	// reports counts the reports of a rejection that are in flight.
	reports   sync.WaitGroup
	closeOnce sync.Once

	mu     sync.RWMutex
	closed bool
	held   *token
	// life is what the streams opened under the credential are registered with (see streams). It is made with the
	// first token and ended by a drop or by Close; a token that replaces another keeps it.
	life *streams
	// ending are the lifetimes of dropped credentials whose streams are not all over.
	ending []*streams
}

// String and GoString keep a holder out of anything that prints it.
func (*Bearer) String() string   { return "[REDACTED]" }
func (*Bearer) GoString() string { return "[REDACTED]" }

// newBearer returns a holder of source that holds nothing yet. Its watch and its calls end with ctx or with Close.
func newBearer(ctx context.Context, source credential.Source, log logging.Logger) *Bearer {
	b := &Bearer{source: source, log: log}
	b.ctx, b.cancel = context.WithCancel(ctx)
	return b
}

// Wrap is the rest.Config.Wrap function of the generation's clients: the round tripper it returns sends the
// holder's token with every request. client-go calls it once for each transport it builds from the
// configuration, and every one of them answers to the same holder.
func (b *Bearer) Wrap(base http.RoundTripper) http.RoundTripper {
	return &roundTripper{bearer: b, base: base}
}

// Close ends the holder: its watch is cancelled and awaited, its token is wiped, and a report of a rejection
// that is in flight is awaited. It is safe to call more than once.
func (b *Bearer) Close() {
	b.closeOnce.Do(func() {
		b.cancel()
		b.mu.Lock()
		b.closed = true
		if b.held != nil {
			b.held.wipe()
			b.held = nil
		}
		b.mu.Unlock()
		b.endLife()
		if b.stopped != nil {
			<-b.stopped
		}
		b.reports.Wait()
	})
}

// endLife ends the streams of the credential that was held, and those of any that was dropped before and is not over.
func (b *Bearer) endLife() {
	b.mu.Lock()
	if b.life != nil {
		b.ending = append(b.ending, b.life)
		b.life = nil
	}
	lives := slices.Clone(b.ending)
	b.mu.Unlock()
	endAll(lives)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ending = unfinished(b.ending)
}

// holding reports whether the holder has a token.
func (b *Bearer) holding() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.held != nil
}

// holds reports whether the token of the holder is of the revision, or of a later one.
func (b *Bearer) holds(revision uint64) bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.held != nil && revision <= b.held.revision
}

// install makes the token of the lease the current one, and wipes the one it replaces. It takes the lease, and
// its bytes, over, and wipes them when it does not keep them.
func (b *Bearer) install(lease credential.Lease) error {
	secret, err := credential.ReadBearer(lease.Material)
	if err == nil && !headerSafe(secret) {
		err = credential.ErrInvalidMaterial
	}
	if err != nil {
		lease.Wipe()
		return err
	}
	// The token is the holder's now. The lease keeps no reference to it: a report of rejection needs the handle
	// and the receipt of the lease, and nothing else.
	lease.Material = nil
	next := &token{revision: lease.Revision, secret: secret, lease: lease}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		next.wipe()
		return context.Canceled
	}
	if b.held != nil {
		b.held.wipe()
	}
	b.held = next
	if b.life == nil {
		b.life = newStreams()
	}
	return nil
}

// headerSafe reports whether a token can be sent in an Authorization header: visible ASCII, no space.
func headerSafe(secret []byte) bool {
	for _, c := range secret {
		if c < 0x21 || c > 0x7e {
			return false
		}
	}
	return true
}

// drop wipes the token, and says why. A holder that has none says nothing.
func (b *Bearer) drop(why string) {
	b.mu.Lock()
	had := b.held != nil
	if had {
		b.held.wipe()
		b.held = nil
	}
	b.mu.Unlock()
	// What was opened under the credential ends with it, before the drop returns. A token that replaces another is no
	// drop: the streams opened under the first go on until they end of themselves.
	b.endLife()
	if had {
		b.log.Warnw(b.ctx, "connection credential dropped; requests are refused until the host serves a new one", "reason", why)
	}
}

// fetch gets the current lease of the source from the host and makes it the token.
func (b *Bearer) fetch(ctx context.Context) error {
	call, cancel := context.WithTimeout(ctx, hostCallTimeout)
	defer cancel()
	lease, err := b.source.Get(call)
	if err != nil {
		return err
	}
	return b.install(lease)
}

// apply is what the holder does with one notification of its source. Only an active revision that is higher than
// the held one costs a call to the host; a status that is not the credential's to use drops the token; a status
// on the way to one (issuing, refreshing, approval pending) leaves it as it is.
func (b *Bearer) apply(ctx context.Context, replacement credential.Replacement) error {
	switch replacement.Status {
	case credential.StatusActive:
		if b.holds(replacement.Revision) {
			return nil
		}
		return b.fetch(ctx)
	case credential.StatusIssuing, credential.StatusPendingApproval, credential.StatusRefreshing:
		return nil
	case credential.StatusUnbound, credential.StatusNeedsInteraction, credential.StatusExpired, credential.StatusRevoking,
		credential.StatusRevoked, credential.StatusRevokeUnverified:
		b.drop("status_" + string(replacement.Status))
	default:
		b.drop("status_unknown")
	}
	return nil
}

// settle decides what a failed call of the holder to the host means for its token, and reports whether the watch
// can go on. The token is dropped in every case: a revision that could not be fetched is not one to go on with
// the one before it, which the host has replaced.
func (b *Bearer) settle(err error) bool {
	if b.ctx.Err() != nil {
		return false
	}
	b.drop(reason(err))
	return !sourceGone(err)
}

// sourceGone reports whether err says that the source is gone for good: the host retired or rebound it, or the
// bind itself is lost. A requirement (the credential is deleted, or has to be entered again) is none of these: the
// watch goes on, and the host may serve a credential again.
func sourceGone(err error) bool {
	if requirement(err) {
		return false
	}
	if errors.Is(err, credential.ErrSourceRetired) {
		return true
	}
	code := status.Code(err)
	return code == codes.PermissionDenied || code == codes.Unauthenticated
}

// requirement reports whether err is one of the failures that name what the user has to do about the credential.
func requirement(err error) bool {
	return errors.Is(err, credential.ErrInteractionRequired) || errors.Is(err, credential.ErrCredentialRequired) ||
		errors.Is(err, credential.ErrAccessRequired)
}

// reason is the fixed reason code of a failure of a call to the host: a class, never the text of an error.
func reason(err error) string {
	switch {
	case errors.Is(err, credential.ErrInteractionRequired):
		return "interaction_required"
	case errors.Is(err, credential.ErrCredentialRequired):
		return "credential_required"
	case errors.Is(err, credential.ErrAccessRequired):
		return "access_required"
	case errors.Is(err, credential.ErrSourceRetired):
		return "source_retired"
	case errors.Is(err, credential.ErrLeaseExpired):
		return "lease_expired"
	case errors.Is(err, credential.ErrInvalidMaterial):
		return "invalid_material"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	}
	switch status.Code(err) {
	case codes.PermissionDenied:
		return "permission_denied"
	case codes.Unauthenticated:
		return "unauthenticated"
	case codes.ResourceExhausted:
		return "resource_exhausted"
	case codes.DataLoss:
		return "data_loss"
	case codes.Unavailable:
		return "unavailable"
	default:
		return "other"
	}
}

// watch follows the source until the generation ends or the source is gone. It runs on its own goroutine. Close returns once
// the watch is over and its stream closed, which can be a moment before the goroutine is gone.
func (b *Bearer) watch(stream credential.ReplacementStream) {
	defer close(b.stopped)
	defer func() { _ = stream.Close() }()
	resubscribed := 0
	for {
		replacement, err := stream.Recv()
		if err != nil {
			if b.ctx.Err() != nil {
				return
			}
			if status.Code(err) == codes.ResourceExhausted && resubscribed < resubscribeLimit {
				// The host could not keep up with the stream and ended it. The first notification of a new one is
				// the current revision, so nothing is missed.
				resubscribed++
				_ = stream.Close()
				var next credential.ReplacementStream
				if next, err = b.source.Watch(b.ctx); err == nil {
					stream = next
					continue
				}
			}
			b.drop(reason(err))
			return
		}
		resubscribed = 0
		if err = b.apply(b.ctx, replacement); err != nil && !b.settle(err) {
			return
		}
	}
}

// rejected is the account of a 401 answer to a request that carried the token t. The first answer of a revision is
// kept, and the second reports the lease to the host as rejected, once: whoever answers it first reports it, and
// the answers that come while the report is on its way, or after it, report nothing. A 401 for a revision that is
// not the current one says nothing of the current one.
func (b *Bearer) rejected(t *token) {
	if t.strikes.Add(1) < rejectionStrikes || !t.reported.CompareAndSwap(false, true) {
		return
	}
	b.mu.RLock()
	current := !b.closed && b.held == t
	var lease credential.Lease
	if current {
		lease = detach(t.lease)
		b.reports.Add(1)
	}
	b.mu.RUnlock()
	if current {
		go b.report(lease)
	}
}

// accepted is the account of a 2xx answer to a request that carried the token t: the token is good, and a 401 that
// came before it was transient.
func (b *Bearer) accepted(t *token) {
	if t.strikes.Load() != 0 {
		t.strikes.Store(0)
	}
}

// report tells the host that its lease was rejected by the cluster. It owns its copy of the lease and wipes it.
func (b *Bearer) report(lease credential.Lease) {
	defer b.reports.Done()
	defer lease.Wipe()
	call, cancel := context.WithTimeout(b.ctx, hostCallTimeout)
	defer cancel()
	if err := b.source.Invalidate(call, lease, credential.TargetRejected); err != nil && b.ctx.Err() == nil {
		b.log.Warnw(b.ctx, "the host was not told that the cluster rejected the connection credential", "reason", reason(err))
	}
}

// detach returns a lease that shares no bytes with the one it copies, so that wiping the one does not reach the
// other.
func detach(lease credential.Lease) credential.Lease {
	lease.Handle = bytes.Clone(lease.Handle)
	if lease.ParentLeases != nil {
		parents := make([][]byte, len(lease.ParentLeases))
		for i, parent := range lease.ParentLeases {
			parents[i] = bytes.Clone(parent)
		}
		lease.ParentLeases = parents
	}
	return lease
}

// roundTripper sends the token of a holder with every request that goes through it.
type roundTripper struct {
	bearer *Bearer
	base   http.RoundTripper
}

// WrappedRoundTripper lets client-go (utilnet.CloseIdleConnectionsFor) reach the transport that owns the connections.
func (t *roundTripper) WrappedRoundTripper() http.RoundTripper {
	if t.base == nil {
		return http.DefaultTransport
	}
	return t.base
}

// RoundTrip sends req with the token of the holder, and answers it with the response unchanged but for two things: a 401
// is reported to the bearer and a 2xx is counted for it, and the body of the response is registered, so that a drop of the
// credential closes it (a watch or a log follow that was opened under the credential ends with it). An upgrade to a
// stream (exec, attach, port-forward) goes through as it does without this wrapper, and is ended by the context of its
// stream (Scope): one whose context is not of that kind is refused, and nothing is sent. A holder that has no token answers with an
// error, and nothing is sent. A transport error is no news of
// the token, and a 403 is not a rejection of it: neither is reported.
func (t *roundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Scheme != "https" {
		return nil, tie.RefuseRequest(req, errInsecure)
	}
	if tie.IsUpgrade(req) && !t.bearer.scoped(req.Context()) {
		return nil, tie.RefuseRequest(req, errUntied)
	}
	authorization, held, life := t.bearer.credential()
	if held == nil {
		return nil, tie.RefuseRequest(req, errUnavailable)
	}
	out := utilnet.CloneRequest(req)
	out.Header.Set("Authorization", authorization)
	// The request ends with the credential: one that still waits to be sent when it is dropped, on a slow dial, is not sent.
	// An upgrade already runs under the scope of its stream, which ends the same way.
	over := func() {}
	if !tie.IsUpgrade(req) {
		ctx, cancel := context.WithCancel(out.Context())
		sent := life.add(cancel)
		if sent == nil {
			cancel()
			return nil, tie.RefuseRequest(req, errUnavailable)
		}
		out = out.WithContext(ctx)
		over = func() {
			life.remove(sent)
			cancel()
		}
	}
	response, err := t.WrappedRoundTripper().RoundTrip(out)
	if err != nil {
		// Where the request's context is over and the caller's is not, the drop cancelled it.
		cut := out.Context().Err() != nil && req.Context().Err() == nil
		over()
		if cut {
			return nil, tie.CutRequest(errUnavailable)
		}
		return nil, err
	}
	switch {
	case response.StatusCode == http.StatusUnauthorized:
		t.bearer.rejected(held)
	case response.StatusCode >= 200 && response.StatusCode < 300:
		t.bearer.accepted(held)
	}
	if response.StatusCode == http.StatusSwitchingProtocols {
		return response, nil
	}
	body, ok := life.track(response.Body)
	if !ok {
		// The credential was dropped while the request was on its way: what it answered is not served.
		over()
		return nil, tie.CutRequest(errUnavailable)
	}
	response.Body = &requestBody{ReadCloser: body, over: over}
	return response, nil
}

// requestBody is the body of a response, whose request is over once it is closed or read to its end.
type requestBody struct {
	io.ReadCloser
	over func()
}

func (b *requestBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		b.over()
	}
	return n, err
}

func (b *requestBody) Close() error {
	err := b.ReadCloser.Close()
	b.over()
	return err
}

// scoped reports whether ctx is a scope of this holder's credential (Bearer.Scope as Generation.Scope marks it): a context that another
// holder's drop ends, or that no drop ends, is not.
func (b *Bearer) scoped(ctx context.Context) bool {
	s, ok := tie.From(ctx)
	return ok && s.Holder == any(b)
}
