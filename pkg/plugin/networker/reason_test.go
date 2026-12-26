package networker

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

func TestAnEndHasAReasonAndNoRawText(t *testing.T) {
	pods := schema.GroupResource{Resource: "pods"}
	raw := errors.New("Get https://10.0.0.1/api: dial tcp 10.0.0.1:443")
	for name, c := range map[string]struct {
		err  error
		want networker.Reason
	}{
		"a pod deleted":      {errPodDeleted, networker.Reason{Code: networker.ReasonTargetDeleted, Text: "Pod deleted"}},
		"a pod finished":     {fmt.Errorf("tunnel: %w", errPodFinished), networker.Reason{Code: networker.ReasonTargetFinished, Text: "Pod finished"}},
		"a workload deleted": {errWorkloadDeleted, networker.Reason{Code: networker.ReasonTargetDeleted, Text: "Workload deleted"}},
		"a job finished":     {errJobFinished, networker.Reason{Code: networker.ReasonTargetFinished, Text: "Job finished"}},
		"no pod":             {errNoPodForLong, networker.Reason{Code: networker.ReasonTargetNotRunning, Text: "No running Pod"}},
		"no port":            {errPortNotInService, networker.Reason{Code: networker.ReasonPortRemoved, Text: "Port not in Service"}},
		"no login":           {errLoginFailed, networker.Reason{Code: networker.ReasonLoginFailed, Text: "Login failed"}},
		"a login refused":    {apierrors.NewUnauthorized("token of alice"), networker.Reason{Code: networker.ReasonLoginFailed, Text: "Login failed"}},
		"no cluster":         {errUnreachable, networker.Reason{Code: networker.ReasonUnreachable, Text: "Cluster not reachable"}},
		"no right to read":   {apierrors.NewForbidden(pods, "web", raw), networker.Reason{Code: networker.ReasonAccessDenied, Text: "Not allowed"}},
		"no right to forward": {
			// client-go keeps the text alone.
			errors.New(`error upgrading connection: pods "web" is forbidden: User "alice" cannot create resource "pods/portforward" in API group "" in the namespace "ns"`),
			networker.Reason{Code: networker.ReasonAccessDenied, Text: "Not allowed"},
		},
		"anything else": {raw, networker.Reason{Code: networker.ReasonTunnelLost, Text: "Tunnel lost"}},
	} {
		t.Run(name, func(t *testing.T) { require.Equal(t, c.want, reasonOf(c.err)) })
	}
}

func TestALoopSaysThatItReconnects(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}, {uptime: time.Hour, err: lost()}, {}})
	away := 0
	loop.reach = func(context.Context) bool { away++; return away != 3 }
	loop.signsIn = true
	lookups(loop, []string{"", "", "starting", "pod-b", "away", "pod-c"})
	var said []string
	loop.say = func(update networker.ForwarderUpdate) {
		said = append(said, fmt.Sprint(update.Reconnecting, " ", update.Reason.Code, " ", update.Reason.Text))
	}
	require.NoError(t, loop.run(context.Background(), "pod-a"))
	none, login := "true TARGET_NOT_RUNNING No running Pod", "true LOGIN_PENDING Logging in"
	require.Equal(t, []string{
		"true  ", login, none, "true UNREACHABLE Cluster not reachable", login, "true TARGET_NOT_RUNNING Pod starting", "true  ", "false  ",
		"true  ", login, "true  ", login, "true  ", "false  ",
	}, said, "each once, and what the first tunnel says of itself is nothing")
}

func TestAWorkloadThatRunsOutOfTriesIsNotDeletedWithItsPod(t *testing.T) {
	onPod := namedPortPod("web-1", "metrics", 9100)
	_, noPort := reconnectPort(t.Context(), fake.NewClientset(onPod), "ns", "web-1", containerPort{name: "http"})
	for name, c := range map[string]struct {
		err  error
		want networker.Reason
	}{
		"its pods are deleted": {errPodDeleted, networker.Reason{Code: networker.ReasonTunnelLost, Text: "Tunnel lost"}},
		"its pods finish":      {errPodFinished, networker.Reason{Code: networker.ReasonTunnelLost, Text: "Tunnel lost"}},
		"no pod has the port":  {noPort, networker.Reason{Code: networker.ReasonPortRemoved, Text: "Port not on Pod"}},
	} {
		t.Run(name, func(t *testing.T) {
			clock := &fakeClock{now: time.Unix(1000, 0)}
			loop, _ := newTestLoop(clock, slices.Repeat([]tunnelStep{{err: c.err}}, maxReconnectAttempts))
			var end *networker.EndError
			require.ErrorAs(t, loop.run(t.Context(), "pod-a"), &end)
			require.Equal(t, c.want, end.Reason)
		})
	}
}

func TestAStartedLoopEndsWithItsReason(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	loop.resolve = func(context.Context) (string, error) { return "", errWorkloadDeleted }
	result := loop.start(t.Context(), "pod-a")
	require.Equal(t, networker.ForwarderUpdate{Reconnecting: true}, <-result.Updates)
	var end *networker.EndError
	require.ErrorAs(t, <-result.ErrCh, &end)
	require.Equal(t, networker.ReasonTargetDeleted, end.Reason.Code)
}

func TestALoopThatNobodyHearsEnds(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	ctx, cancel := context.WithCancel(t.Context())
	result := loop.start(ctx, "pod-a")
	<-result.Ready
	cancel()
	select {
	case _, more := <-result.ErrCh:
		require.False(t, more)
	case <-time.After(5 * time.Second):
		t.Fatal("it hangs in its update")
	}
}
