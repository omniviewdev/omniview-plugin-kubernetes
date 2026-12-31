package writeoutcome

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// ErrOver refuses a write of a run that has already told that it wrote nothing.
var ErrOver = errors.New("the action ended before this write was sent")

// elsewhere counts the writes that no run is known for: they lost its context, or are no request to a cluster.
var elsewhere atomic.Uint64

type sentKey struct{}

// Sent is what one run of an action has handed out to write. It belongs to the run, by its context, and not to a client
// that runs share.
type Sent struct {
	mu     sync.Mutex
	writes int
	over   bool
	before uint64
}

// Watch begins the count of a run.
func Watch(ctx context.Context) (context.Context, *Sent) {
	sent := &Sent{before: elsewhere.Load()}
	return context.WithValue(ctx, sentKey{}, sent), sent
}

// Join has what is sent with ctx count for the run that the context of runs has, for a client that loses it. ctx ends as it did.
func Join(ctx, runs context.Context) context.Context {
	if sent, _ := runs.Value(sentKey{}).(*Sent); sent != nil {
		return context.WithValue(ctx, sentKey{}, sent)
	}
	return ctx
}

// Sending says that a write is about to be handed out, or that work begins that may write after its handler returned. It is
// called before, and not at the answer: a write whose answer is lost was sent. back takes it away again, only with proof
// that nothing left. A run that told that it wrote nothing is held to that: it may send no more.
func Sending(ctx context.Context) (back func(), err error) {
	sent, _ := ctx.Value(sentKey{}).(*Sent)
	if sent == nil {
		Elsewhere()
		return func() {}, nil
	}
	sent.mu.Lock()
	defer sent.mu.Unlock()
	if sent.over {
		return func() {}, ErrOver
	}
	sent.writes++
	return sync.OnceFunc(func() {
		sent.mu.Lock()
		sent.writes--
		sent.mu.Unlock()
	}), nil
}

// Unsent begins to look at one part of a run. The answer proves that the run has handed out no write since then; it is false
// where ctx is of no run, or something was written meanwhile that no context tells a run of.
func Unsent(ctx context.Context) func() bool {
	sent, _ := ctx.Value(sentKey{}).(*Sent)
	if sent == nil {
		return func() bool { return false }
	}
	count := func() int {
		sent.mu.Lock()
		defer sent.mu.Unlock()
		return sent.writes
	}
	writes, before := count(), elsewhere.Load()
	return func() bool { return count() == writes && elsewhere.Load() == before }
}

// Elsewhere says that something was written that no context tells a run of, such as a file of this machine. No run that was
// going on then can prove that it wrote nothing.
func Elsewhere() { elsewhere.Add(1) }

// Prove marks the error that a run ended with as proof that nothing was written, where nothing was sent. An error that says
// that its outcome is unknown stays that, and so does one of a run whose writes were not all seen. reads is an action that
// writes nothing by what it is: what others wrote meanwhile says nothing of it.
func (s *Sent) Prove(err error, reads bool) error {
	var unknown interface{ ActionOutcomeUnknown() bool }
	if err == nil || sdk.IsWriteRefused(err) || errors.As(err, &unknown) && unknown.ActionOutcomeUnknown() {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.writes != 0 || !reads && elsewhere.Load() != s.before {
		return err
	}
	s.over = true
	return sdk.WriteRefused(err)
}
