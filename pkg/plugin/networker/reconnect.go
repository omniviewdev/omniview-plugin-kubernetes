package networker

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"runtime/debug"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/remoteerr"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"k8s.io/client-go/tools/portforward"
)

const (
	// maxReconnectAttempts bounds consecutive reconnect attempts. The count
	// restarts after a tunnel stays up for healthyTunnelThreshold.
	maxReconnectAttempts = 10

	// healthyTunnelThreshold is how long a tunnel must stay up before it is
	// considered healthy: a later drop then starts a fresh reconnect budget and
	// backoff instead of consuming the one left from earlier drops.
	healthyTunnelThreshold = 30 * time.Second

	maxReconnectBackoff = 30 * time.Second

	// maxWithoutPod is how long a workload that is there is waited for while it has no pod, not even one that starts. Nothing listens on the local port
	// meanwhile, and the session cannot say so.
	maxWithoutPod = 5 * time.Minute
	// maxNotRunning is how long it is waited for while no pod of it runs, though one may start: time for a large image. It is the only bound of a Job, which
	// waits up to six minutes between two tries and has no pod meanwhile.
	maxNotRunning = 10 * time.Minute
	// maxNoneWanted is how long it is waited for once it is seen to be scaled to 0, where no pod can come. It may be a restart, which scales it up again.
	maxNoneWanted = 10 * time.Second

	// longestBackoffAttempt is the first attempt that waits maxReconnectBackoff.
	longestBackoffAttempt = 5
)

// reconnectClock is the time source of the reconnect loop.
type reconnectClock interface {
	Now() time.Time
	After(d time.Duration) <-chan time.Time
}

type realClock struct{}

func (realClock) Now() time.Time                         { return time.Now() }
func (realClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// reconnectLoop keeps a port-forward to a workload alive by re-resolving the
// backing pod and opening a new tunnel whenever the connection to the pod is
// lost.
type reconnectLoop struct {
	log         logging.Logger
	clock       reconnectClock
	resourceKey string
	namespace   string

	// reach says whether the cluster answers, without a login. Nil: it is not asked.
	reach func(ctx context.Context) bool
	// signsIn says that the connection has a login command, which may wait for a person.
	signsIn bool
	// resolve returns the pod to forward to.
	resolve func(ctx context.Context) (string, error)
	// forward opens one tunnel to podName and blocks until it closes. The
	// forwarder closes ready when it listens successfully; ready is private to
	// that single call because a forwarder closes it on every successful tunnel.
	forward func(ctx context.Context, podName string, ready chan struct{}) error

	// say tells the host how the tunnel stands, when that changes. Nil: nobody hears it.
	say  func(networker.ForwarderUpdate)
	said networker.ForwarderUpdate

	// ready is the session-level readiness channel handed to the caller. It is
	// closed once, when the first tunnel becomes ready.
	ready     chan struct{}
	readyOnce sync.Once
}

func newReconnectLoop(log logging.Logger, resourceKey, namespace string) *reconnectLoop {
	return &reconnectLoop{
		log:         log,
		clock:       realClock{},
		resourceKey: resourceKey,
		namespace:   namespace,
		ready:       make(chan struct{}),
	}
}

// stands says how the tunnel stands. The loop and the one goroutine that waits for its tunnel take turns, so said needs no lock.
func (l *reconnectLoop) stands(update networker.ForwarderUpdate) {
	if l.say != nil && update != l.said {
		l.said = update
		l.say(update)
	}
}

func (l *reconnectLoop) looksFor(reason networker.Reason) {
	l.stands(networker.ForwarderUpdate{Reconnecting: true, Reason: reason})
}

func (l *reconnectLoop) signalReady() {
	l.stands(networker.ForwarderUpdate{})
	l.readyOnce.Do(func() { close(l.ready) })
}

// start runs the loop in a goroutine, starting with initialPod, and returns the
// forwarder result. A panic inside the loop is reported through ErrCh.
func (l *reconnectLoop) start(ctx context.Context, initialPod string) *networker.ForwarderResult {
	errCh := make(chan error, 1)
	updates := make(chan networker.ForwarderUpdate)
	l.say = func(update networker.ForwarderUpdate) {
		select {
		case updates <- update:
		case <-ctx.Done():
		}
	}
	go func() {
		defer close(errCh)
		if err := safeCall(ctx, l.log, "workload port-forward", func() error {
			return l.run(ctx, initialPod)
		}); err != nil {
			if !errors.As(err, new(*networker.EndError)) {
				err = ended(err, err)
			}
			errCh <- err
		}
	}()
	return &networker.ForwarderResult{LocalHost: localListenAddress, Ready: l.ready, ErrCh: errCh, Updates: updates}
}

// run blocks until the session ends. It returns nil on a clean shutdown or
// cancellation, and the error to surface otherwise.
func (l *reconnectLoop) run(ctx context.Context, podName string) error {
	log := l.log
	sessionStarted := time.Now()
	firstAttempt := true
	// The pauses since a pod was there last, and since one ran. They are added up and not read from the clock, so that a computer that slept adds nothing.
	var withoutPod, notRunning time.Duration
	job := l.resourceKey == "k8s:batch/jobs"
	// Whether it was scaled to 0 at the last look, and the pauses since the first look of those that said so.
	var noneWanted bool
	var atZeroFor time.Duration
	last := portforward.ErrLostConnectionToPod

	for attempt := 0; attempt < maxReconnectAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			log.Infow(ctx, "workload port-forward: context cancelled, stopping",
				"duration_ms", time.Since(sessionStarted).Milliseconds(), "outcome", "canceled")
			return nil
		}

		// On reconnect, re-resolve the backing pod.
		if !firstAttempt {
			backoff := min(time.Duration(1<<attempt)*time.Second, maxReconnectBackoff)
			if noneWanted {
				backoff = min(backoff, maxNoneWanted-atZeroFor)
			}
			log.Info(ctx, "workload port-forward: reconnecting",
				logging.String("resource_key", l.resourceKey),
				logging.Int("attempt", attempt+1),
				logging.Duration("backoff", backoff),
			)

			select {
			case <-ctx.Done():
				return nil
			case <-l.clock.After(backoff):
			}

			if err := l.answers(ctx); err != nil {
				log.Infow(ctx, "workload port-forward: the cluster does not answer", "reason", err.Error())
				return err
			}
			if ctx.Err() != nil {
				return nil
			}
			resolved, err := l.resolve(ctx)
			var end forwardEnd
			if errors.As(err, &end) {
				log.Infow(ctx, "workload port-forward: no pod is looked for any more", "reason", end.Error())
				return end
			}
			if !errors.Is(err, errNoneWanted) {
				noneWanted, atZeroFor = false, 0
			} else if !noneWanted {
				noneWanted = true
			} else if atZeroFor += backoff; atZeroFor >= maxNoneWanted {
				log.Infow(ctx, "workload port-forward: no pod is looked for any more", "reason", errScaledToZero.Error())
				return errScaledToZero
			}
			if err != nil {
				last = err
			}
			switch {
			case errors.Is(err, errNoneWanted):
				l.looksFor(reasonOf(errScaledToZero))
			case errors.Is(err, errPodStarting):
				l.looksFor(networker.ReasonTargetStarting)
			case errors.Is(err, errNoRunningPod):
				l.looksFor(reasonOf(errNoPodForLong))
			case errors.Is(err, kubeauth.ErrLoggingIn):
				l.looksFor(networker.ReasonLoginPending)
			case err != nil:
				l.looksFor(networker.ReasonUnspecified)
			}
			if errors.Is(err, errNoRunningPod) {
				// A workload that has no pod for a while uses up no tries: it is looked at again at the longest pause.
				attempt = min(attempt, longestBackoffAttempt-1)
				withoutPod += backoff
				notRunning += backoff
				if job || errors.Is(err, errPodStarting) {
					withoutPod = 0
				}
				if withoutPod >= maxWithoutPod || notRunning >= maxNotRunning {
					log.Infow(ctx, "workload port-forward: no pod is looked for any more", "reason", errNoPodForLong.Error())
					return errNoPodForLong
				}
			}
			if err != nil {
				log.Warnw(ctx, "workload port-forward: failed to resolve backing pod on reconnect",
					append([]any{"attempt", attempt + 1}, diag.ClassifyError(err, false).LogFields()...)...)
				continue
			}
			podName, withoutPod, notRunning = resolved, 0, 0
			// The login is done and a pod is there: what was waited for is over.
			l.looksFor(networker.ReasonUnspecified)
			log.Info(ctx, "workload port-forward: re-resolved backing pod",
				logging.String("pod", podName),
			)
		}
		firstAttempt = false

		tunnelStarted := l.clock.Now()
		fwErr := l.attempt(ctx, podName)
		if fwErr == nil {
			log.Infow(ctx, "workload port-forward: tunnel closed cleanly",
				"duration_ms", time.Since(sessionStarted).Milliseconds(), "outcome", "success")
			return nil // clean shutdown
		}
		if errors.Is(fwErr, portforward.ErrLostConnectionToPod) {
			log.Debug(ctx, "workload port-forward: lost connection to pod",
				logging.String("pod", podName),
				logging.String("namespace", l.namespace),
			)
			log.Warn(ctx, "workload port-forward: lost connection to pod, will reconnect")
			last = fwErr
			if errors.As(fwErr, new(*podGoneError)) {
				// One pod is gone, and not the workload.
				last = portforward.ErrLostConnectionToPod
			}
			l.looksFor(networker.ReasonUnspecified)
			if l.clock.Now().Sub(tunnelStarted) >= healthyTunnelThreshold {
				// The tunnel was healthy for a while: this drop is a new incident, not
				// a continuation of the previous one. The loop increment makes the
				// next backoff the first one.
				attempt = 0
			}
			continue
		}
		// Unrecoverable error.
		log.Debugw(ctx, "workload port-forward: unrecoverable error", "resource_id", podName)
		log.Errorw(ctx, "workload port-forward: unrecoverable error",
			append([]any{"duration_ms", time.Since(sessionStarted).Milliseconds()},
				diag.ClassifyError(fwErr, false).LogFields()...)...)
		return ended(remoteerr.Sanitize("port-forward tunnel", fwErr), fwErr)
	}

	log.Debug(ctx, "workload port-forward: exceeded max reconnect attempts",
		logging.String("resource_key", l.resourceKey),
	)
	log.Error(ctx, "workload port-forward: exceeded max reconnect attempts",
		logging.Int("max_attempts", maxReconnectAttempts),
	)
	return ended(fmt.Errorf("exceeded %d reconnect attempts for %s", maxReconnectAttempts, l.resourceKey), last)
}

// answers blocks until the cluster answers, and gives up after the last of reachPauses. It answers nil too when ctx ends.
func (l *reconnectLoop) answers(ctx context.Context) error {
	if l.reach == nil {
		return nil
	}
	tries := 0
	for ; !l.reach(ctx); tries++ {
		if ctx.Err() != nil {
			return nil
		}
		if tries == len(reachPauses) {
			return errUnreachable
		}
		l.looksFor(reasonOf(errUnreachable))
		select {
		case <-ctx.Done():
			return nil
		case <-l.clock.After(reachPauses[tries]):
		}
	}
	// The login is asked for next. A reason that is known already is not hidden by it on each look.
	switch {
	case l.signsIn && (tries > 0 || l.said.Reason == networker.ReasonUnspecified):
		l.looksFor(networker.ReasonLoginPending)
	case tries > 0:
		l.looksFor(networker.ReasonUnspecified)
	}
	return nil
}

// attempt runs one tunnel with its own ready channel and reports the first
// readiness to the session-level channel. A panic in the tunnel is returned as
// an error.
func (l *reconnectLoop) attempt(ctx context.Context, podName string) error {
	ready := make(chan struct{})
	done := make(chan struct{})
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		select {
		case <-ready:
			l.signalReady()
		case <-done:
			// The tunnel may have become ready and ended at once; do not lose that.
			select {
			case <-ready:
				l.signalReady()
			default:
			}
		}
	}()
	defer func() {
		close(done)
		<-watched
	}()

	return safeCall(ctx, l.log, "workload port-forward", func() error {
		return l.forward(ctx, podName, ready)
	})
}

// safeCall runs fn and turns a panic into an error, so a fault in a tunnel
// goroutine ends that session instead of the whole plugin process. The panic
// value and stack are logged; the returned error carries no panic text.
func safeCall(ctx context.Context, log logging.Logger, op string, fn func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			log.Errorw(ctx, op+": tunnel panicked",
				"panic", fmt.Sprint(r),
				"stack", string(debug.Stack()),
			)
			err = remoteerr.Sanitize("port-forward tunnel", fmt.Errorf("panic: %v", r))
		}
	}()
	return fn()
}

// lineCountWriter is the tunnel's output sink. client-go writes progress lines
// to it from one goroutine per connection, so it is safe for concurrent use,
// and it keeps only a line count: nothing reads the text and the tunnel can
// live for days.
type lineCountWriter struct {
	mu          sync.Mutex
	lines       int
	partialLine bool
	// used holds a token once a connection was made to the local port since it was last taken.
	used chan struct{}
}

func newLineCountWriter() *lineCountWriter { return &lineCountWriter{used: make(chan struct{}, 1)} }

// connectionLine is how client-go starts the line it writes for each connection to the local port.
var connectionLine = []byte("Handling connection for ")

// Write counts the lines in p, tells of a connection and discards the content.
func (w *lineCountWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if bytes.HasPrefix(p, connectionLine) {
		select {
		case w.used <- struct{}{}:
		default:
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.lines += bytes.Count(p, []byte{'\n'})
	w.partialLine = p[len(p)-1] != '\n'
	return len(p), nil
}

// Lines returns the number of lines written so far; a trailing line without a
// newline counts as one.
func (w *lineCountWriter) Lines() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.partialLine {
		return w.lines + 1
	}
	return w.lines
}
