package networker

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/portforward"
)

// fakeClock is a manual clock: After returns an already-fired channel and moves
// time forward by the requested duration, recording each wait.
type fakeClock struct {
	mu    sync.Mutex
	now   time.Time
	waits []time.Duration
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func (c *fakeClock) After(d time.Duration) <-chan time.Time {
	c.mu.Lock()
	c.waits = append(c.waits, d)
	c.now = c.now.Add(d)
	now := c.now
	c.mu.Unlock()
	ch := make(chan time.Time, 1)
	ch <- now
	return ch
}

func (c *fakeClock) Waits() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]time.Duration(nil), c.waits...)
}

// tunnelStep scripts one tunnel: how long it stays up and how it ends.
type tunnelStep struct {
	uptime time.Duration
	err    error
}

// newTestLoop builds a loop whose forward behaves like client-go's
// PortForwarder: it closes the ready channel it is given on every tunnel that
// comes up. After the script runs out it ends the session cleanly.
func newTestLoop(clock *fakeClock, steps []tunnelStep) (*reconnectLoop, *int) {
	loop := newReconnectLoop(logging.NewNop(), "k8s:/services", "ns")
	loop.clock = clock
	loop.resolve = func(context.Context) (string, error) { return "pod-b", nil }
	calls := new(int)
	loop.forward = func(_ context.Context, _ string, ready chan struct{}) error {
		step := tunnelStep{}
		if *calls < len(steps) {
			step = steps[*calls]
		}
		*calls++
		close(ready)
		clock.Advance(step.uptime)
		return step.err
	}
	return loop, calls
}

func lost() error { return portforward.ErrLostConnectionToPod }

func drain(t *testing.T, errCh <-chan error) error {
	t.Helper()
	select {
	case err, ok := <-errCh:
		if !ok {
			return nil
		}
		return err
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the forward session to end")
		return nil
	}
}

func TestReconnectLoopSurvivesRepeatedReadyClose(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, calls := newTestLoop(clock, []tunnelStep{{err: lost()}, {err: lost()}})

	result := heard(t, loop.start(context.Background(), "pod-a"))

	require.NoError(t, drain(t, result.ErrCh))
	assert.Equal(t, 3, *calls, "two reconnects after the first tunnel")
	select {
	case <-result.Ready:
	default:
		t.Fatal("session ready channel must be closed after the first tunnel came up")
	}
}

func TestReconnectLoopReportsFirstReadinessOnly(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, nil)
	// The first tunnel blocks after becoming ready, like a live tunnel.
	release := make(chan struct{})
	loop.forward = func(_ context.Context, _ string, ready chan struct{}) error {
		close(ready)
		<-release
		return nil
	}

	result := heard(t, loop.start(context.Background(), "pod-a"))

	select {
	case <-result.Ready:
	case <-time.After(10 * time.Second):
		t.Fatal("ready not reported while the tunnel is still up")
	}
	close(release)
	require.NoError(t, drain(t, result.ErrCh))
}

// The session of a workload forward states where it listens: the address its tunnels ask client-go to
// bind, which is "localhost" (both loopback families).
func TestReconnectLoopStatesWhereItListens(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, nil)

	result := heard(t, loop.start(context.Background(), "pod-a"))

	require.NoError(t, drain(t, result.ErrCh))
	assert.Equal(t, "localhost", result.LocalHost)
}

func TestReconnectLoopNotReadyWhenTunnelNeverComesUp(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, nil)
	loop.forward = func(context.Context, string, chan struct{}) error { return errors.New("dial failed") }

	result := heard(t, loop.start(context.Background(), "pod-a"))

	require.Error(t, drain(t, result.ErrCh))
	select {
	case <-result.Ready:
		t.Fatal("ready must not be closed when no tunnel came up")
	default:
	}
}

func TestReconnectLoopTunnelPanicBecomesSessionError(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, nil)
	loop.forward = func(context.Context, string, chan struct{}) error { panic("close of closed channel") }

	result := heard(t, loop.start(context.Background(), "pod-a"))

	err := drain(t, result.ErrCh)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "close of closed channel", "panic text must not reach the client")
}

func TestSafeCallRecoversPanic(t *testing.T) {
	err := safeCall(context.Background(), logging.NewNop(), "test", func() error { panic("boom") })
	require.Error(t, err)
	assert.NoError(t, safeCall(context.Background(), logging.NewNop(), "test", func() error { return nil }))
}

func TestReconnectBudgetIsConsecutiveWithoutHealthyTunnel(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	steps := make([]tunnelStep, 20)
	for i := range steps {
		steps[i] = tunnelStep{uptime: time.Second, err: lost()}
	}
	loop, calls := newTestLoop(clock, steps)

	result := heard(t, loop.start(context.Background(), "pod-a"))

	err := drain(t, result.ErrCh)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "exceeded")
	assert.Equal(t, maxReconnectAttempts, *calls)
}

func TestReconnectBudgetAndBackoffResetAfterHealthyTunnel(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	// Four quick drops raise the backoff to 16 s; a tunnel that then stays up
	// for the healthy period starts a new incident; and so on well past the old
	// lifetime budget of 10 attempts.
	var steps []tunnelStep
	for range 3 {
		for range 4 {
			steps = append(steps, tunnelStep{uptime: time.Second, err: lost()})
		}
		steps = append(steps, tunnelStep{uptime: healthyTunnelThreshold, err: lost()})
	}
	loop, calls := newTestLoop(clock, steps)

	result := heard(t, loop.start(context.Background(), "pod-a"))

	require.NoError(t, drain(t, result.ErrCh), "session must outlive the old lifetime budget")
	assert.Equal(t, len(steps)+1, *calls)
	waits := clock.Waits()
	require.Len(t, waits, len(steps))
	// The backoff grows while drops follow each other, and is back at the first
	// step after every tunnel that stayed up for the healthy period. The tunnel
	// opened after a reset counts as the first reconnect of the new incident.
	sec := time.Second
	assert.Equal(t, []time.Duration{
		2 * sec, 4 * sec, 8 * sec, 16 * sec, 2 * sec,
		4 * sec, 8 * sec, 16 * sec, 30 * sec, 2 * sec,
		4 * sec, 8 * sec, 16 * sec, 30 * sec, 2 * sec,
	}, waits)
}

func TestReconnectBackoffDoesNotResetBelowHealthyThreshold(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	steps := []tunnelStep{
		{uptime: healthyTunnelThreshold - time.Second, err: lost()},
		{uptime: healthyTunnelThreshold - time.Second, err: lost()},
		{uptime: healthyTunnelThreshold - time.Second, err: lost()},
	}
	loop, _ := newTestLoop(clock, steps)

	result := heard(t, loop.start(context.Background(), "pod-a"))

	require.NoError(t, drain(t, result.ErrCh))
	assert.Equal(t, []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second}, clock.Waits())
}

func TestLineCountWriterConcurrentWrites(t *testing.T) {
	const writers, perWriter = 50, 200
	w := new(lineCountWriter)
	var wg sync.WaitGroup
	for range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range perWriter {
				_, _ = w.Write([]byte("Handling connection for 8080\n"))
				_ = w.Lines()
			}
		}()
	}
	wg.Wait()
	assert.Equal(t, writers*perWriter, w.Lines())
}

func TestLineCountWriterRetainsNoContent(t *testing.T) {
	w := new(lineCountWriter)
	chunk := make([]byte, 1<<20)
	for range 64 {
		_, err := w.Write(chunk)
		require.NoError(t, err)
	}
	assert.Equal(t, 1, w.Lines())
}

// lookups makes a loop find what each step says: "" no pod, "none" none that is wanted, "starting" one that does not run yet, "away" no answer, "login" one that is made again in a while, and else the pod of that name.
func lookups(loop *reconnectLoop, steps []string) *int {
	at := new(int)
	loop.resolve = func(ctx context.Context) (string, error) {
		step := steps[min(*at, len(steps)-1)]
		*at++
		switch step {
		case "":
			return resolveBackingPod(ctx, fake.NewClientset(livePod("done", "done", corev1.PodSucceeded)), "ns", "app=web")
		case "none":
			return "", fmt.Errorf("%w: %w", errNoRunningPod, errNoneWanted)
		case "starting":
			return resolveBackingPod(ctx, fake.NewClientset(livePod("web", "web", corev1.PodPending)), "ns", "app=web")
		case "away":
			return "", errors.New("connection refused")
		case "login":
			return "", &url.Error{Op: "Get", URL: "https://cluster.test", Err: kubeauth.ErrLoggingIn}
		default:
			return step, nil
		}
	}
	return at
}

func total(waits []time.Duration) (sum time.Duration) {
	for _, wait := range waits {
		sum += wait
	}
	return sum
}

func TestReconnectEndsWhereNoPodRunsForFiveMinutes(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	lookups(loop, []string{""})
	require.EqualError(t, loop.run(context.Background(), "pod-a"), "No running Pod")
	require.Equal(t, 5*time.Minute, total(clock.Waits()))
}

func TestReconnectEndsWhereAPodNeverStarts(t *testing.T) {
	for name, steps := range map[string][]string{
		"all the time":           {"starting"},
		"and is made anew":       {"starting", "", "", "starting", "", "starting"},
		"after a time with none": append(make([]string, 9), "starting"),
	} {
		t.Run(name, func(t *testing.T) {
			clock := &fakeClock{now: time.Unix(1000, 0)}
			loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
			lookups(loop, steps)
			require.EqualError(t, loop.run(context.Background(), "pod-a"), "No running Pod")
			require.Equal(t, 10*time.Minute, total(clock.Waits()))
		})
	}
}

func TestReconnectWaitsLongerForTheNextTryOfAJob(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	loop.resourceKey = "k8s:batch/jobs"
	lookups(loop, []string{""})
	require.EqualError(t, loop.run(context.Background(), "pod-a"), "No running Pod")
	require.Equal(t, 10*time.Minute, total(clock.Waits()), "a Job may wait six minutes between two tries")
}

func TestReconnectCountsTheTimeWithoutAPodAnew(t *testing.T) {
	none := func(n int) []string { return make([]string, n) }
	for name, between := range map[string][]string{
		"a pod that ran":                  {"pod-b"},
		"a pod with a slow image":         {"starting"},
		"a pod that ran for a short time": {"pod-b", "pod-c"},
	} {
		t.Run(name, func(t *testing.T) {
			clock := &fakeClock{now: time.Unix(1000, 0)}
			loop, _ := newTestLoop(clock, slices.Repeat([]tunnelStep{{uptime: time.Hour, err: lost()}}, 10))
			// Twelve looks are a little less than five minutes.
			steps := slices.Concat(none(12), between, none(20))
			at := lookups(loop, steps)
			require.EqualError(t, loop.run(context.Background(), "pod-a"), "No running Pod")
			require.Greater(t, *at, 12+len(between)+9, "five whole minutes after the last pod that was there")
		})
	}
}

func TestReconnectDoesNotCountTheTimeInWhichNobodyAnswers(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}, {}})
	away := 0
	loop.reach = func(context.Context) bool {
		// Four minutes away in the middle, and the Mac asleep for a night.
		if len(clock.Waits()) > 11 && away < 4 {
			away++
			clock.Advance(8 * time.Hour)
			return false
		}
		return true
	}
	at := lookups(loop, slices.Concat(make([]string, 12), []string{"pod-b"}))
	require.NoError(t, loop.run(context.Background(), "pod-a"))
	require.Equal(t, 13, *at)
}

func TestReconnectGivesUpWhereItMayNotAskForAPod(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{err: lost()}})
	loop.resolve = func(context.Context) (string, error) { return "", errors.New("connection refused") }
	require.ErrorContains(t, loop.run(context.Background(), "pod-a"), "exceeded")
	require.Len(t, clock.Waits(), maxReconnectAttempts-1)
}

func TestReconnectLooksForAClusterThatDoesNotAnswerBeforeItAsksForALogin(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}, {uptime: time.Hour, err: lost()}})
	answers := []bool{false, false, true, false, false, false, false, false, false}
	loop.reach = func(context.Context) bool {
		answered := answers[0]
		answers = answers[1:]
		return answered
	}
	asked := 0
	loop.resolve = func(context.Context) (string, error) { asked++; return "pod-b", nil }
	require.EqualError(t, loop.run(context.Background(), "pod-a"), "Cluster not reachable")
	require.Equal(t, 1, asked, "only where the cluster answered")
	require.Empty(t, answers)
	const s, m = time.Second, time.Minute
	require.Equal(t, []time.Duration{2 * s, 30 * s, m, 2 * s, 30 * s, m, m, m, m}, clock.Waits())
}

func TestReconnectEndsWithALoginThatFailed(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{err: lost()}})
	loop.resolve = func(context.Context) (string, error) { return "", errLoginFailed }
	require.EqualError(t, loop.run(context.Background(), "pod-a"), "Login failed")
	require.Len(t, clock.Waits(), 1)
}

func TestLineCountWriterTellsOfEachUse(t *testing.T) {
	w := newLineCountWriter()
	_, _ = w.Write([]byte("Forwarding from 127.0.0.1:80 -> 80\n"))
	require.Empty(t, w.used)
	_, _ = w.Write([]byte("Handling connection for 80\n"))
	_, _ = w.Write([]byte("Handling connection for 80\n"))
	require.Len(t, w.used, 1)
	require.Equal(t, 3, w.Lines())
}

func TestReconnectEndsSoonWhereNoPodIsWanted(t *testing.T) {
	sec := time.Second
	for name, c := range map[string]struct {
		drops int
		steps []string
		waits []time.Duration
		ends  string
	}{
		"scaled to 0":                       {0, []string{"none"}, []time.Duration{2 * sec, 4 * sec, 6 * sec}, "Scaled to 0"},
		"seen first after a long pause":     {4, []string{"b", "b", "b", "b", "none"}, []time.Duration{2 * sec, 4 * sec, 8 * sec, 16 * sec, 30 * sec, 10 * sec}, "Scaled to 0"},
		"restarted by a scale to 0 and up":  {0, []string{"none", "starting", "pod-b"}, []time.Duration{2 * sec, 4 * sec, 8 * sec}, ""},
		"and again, which begins from zero": {0, []string{"none", "", "none"}, []time.Duration{2 * sec, 4 * sec, 8 * sec, 10 * sec}, "Scaled to 0"},
		"not known for a while":             {0, []string{"none", "away", "none"}, []time.Duration{2 * sec, 4 * sec, 8 * sec, 10 * sec}, "Scaled to 0"},
	} {
		t.Run(name, func(t *testing.T) {
			clock := &fakeClock{now: time.Unix(1000, 0)}
			drops := []tunnelStep{{uptime: time.Hour, err: lost()}}
			for range c.drops {
				drops = append(drops, tunnelStep{uptime: time.Second, err: lost()})
			}
			loop, _ := newTestLoop(clock, drops)
			lookups(loop, c.steps)
			err := loop.run(context.Background(), "pod-a")
			if c.ends == "" {
				require.NoError(t, err)
			} else {
				require.EqualError(t, err, c.ends)
			}
			require.Equal(t, c.waits, clock.Waits())
		})
	}
}

// heard reads the updates of a forward, as the SDK's manager does until the session ends.
func heard(t *testing.T, result *networker.ForwarderResult) *networker.ForwarderResult {
	t.Helper()
	go func() {
		for {
			select {
			case <-result.Updates:
			case <-t.Context().Done():
				return
			}
		}
	}()
	return result
}
