package networker

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/portforward"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

func TestAnEndHasTheCodeOfWhatHappened(t *testing.T) {
	pods := schema.GroupResource{Resource: "pods"}
	raw := errors.New("Get https://10.0.0.1/api: dial tcp 10.0.0.1:443")
	for name, c := range map[string]struct {
		err  error
		want networker.Reason
	}{
		"a pod deleted":                      {errPodDeleted, networker.ReasonTargetDeleted},
		"a pod finished":                     {fmt.Errorf("tunnel: %w", errPodFinished), networker.ReasonTargetFinished},
		"a workload deleted":                 {errWorkloadDeleted, networker.ReasonTargetDeleted},
		"a job finished":                     {errJobFinished, networker.ReasonTargetFinished},
		"no pod":                             {errNoPodForLong, networker.ReasonTargetNotRunning},
		"no port":                            {errPortNotInService, networker.ReasonPortRemoved},
		"no login":                           {errLoginFailed, networker.ReasonLoginFailed},
		"a login refused":                    {apierrors.NewUnauthorized("token of alice"), networker.ReasonLoginFailed},
		"no cluster":                         {errUnreachable, networker.ReasonUnreachable},
		"no right to read":                   {apierrors.NewForbidden(pods, "web", raw), networker.ReasonAccessDenied},
		"a good login that one path refuses": {&url.Error{Op: "Get", URL: "https://cluster.test", Err: apierrors.NewUnauthorized(diag.PathRefused)}, networker.ReasonAccessDenied},
		"no right to forward": {
			// client-go keeps the text alone.
			errors.New(`error upgrading connection: pods "web" is forbidden: User "alice" cannot create resource "pods/portforward" in API group "" in the namespace "ns"`),
			networker.ReasonAccessDenied,
		},
		"no port on a pod": {errPortNotOnPod, networker.ReasonPortRemoved},
		"scaled to 0":      {errScaledToZero, networker.ReasonTargetScaledToZero},
		"a tunnel lost":    {fmt.Errorf("tunnel: %w", portforward.ErrLostConnectionToPod), networker.ReasonTunnelLost},
		"not known":        {raw, networker.ReasonUnspecified},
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
		said = append(said, fmt.Sprint(update.Reconnecting, " ", update.Reason))
	}
	require.NoError(t, loop.run(context.Background(), "pod-a"))
	none, login := "true TARGET_NOT_RUNNING", "true LOGIN_PENDING"
	require.Equal(t, []string{
		"true ", login, none, "true UNREACHABLE", login, "true TARGET_STARTING", "true ", "false ",
		"true ", login, "true ", login, "true ", "false ",
	}, said, "each once, and what the first tunnel says of itself is nothing")
}

func TestALoopSaysThatItsWorkloadIsScaledToZero(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	lookups(loop, []string{"none"})
	var said []string
	loop.say = func(update networker.ForwarderUpdate) {
		said = append(said, fmt.Sprint(update.Reconnecting, " ", update.Reason))
	}
	require.Equal(t, networker.ReasonTargetScaledToZero, reasonOf(loop.run(t.Context(), "pod-a")))
	require.Equal(t, []string{"true ", "true TARGET_SCALED_TO_ZERO"}, said)
}

func TestALoopWaitsForALoginThatIsMadeAgain(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}, {}})
	loop.signsIn = true
	loop.reach = func(context.Context) bool { return true }
	lookups(loop, []string{"login", "login", "pod-b"})
	var said []string
	loop.say = func(update networker.ForwarderUpdate) {
		said = append(said, fmt.Sprint(update.Reconnecting, " ", update.Reason))
	}
	require.NoError(t, loop.run(t.Context(), "pod-a"))
	require.Equal(t, []string{"true ", "true LOGIN_PENDING", "true ", "false "}, said, "the reason stands until the login is done")
}

func TestAGoodLoginThatIsRefusedTheTunnelMayNotForward(t *testing.T) {
	service := map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}}
	for name, c := range map[string]struct {
		forwarder networker.ResourceForwarder
		key       string
		data      map[string]any
	}{
		"of a pod":     {&PodResourceForwarder{}, "k8s:/pods", map[string]any{}},
		"of a service": {&WorkloadResourceForwarder{}, "k8s:/services", service},
	} {
		t.Run(name, func(t *testing.T) {
			api := newCluster(t, "web")
			api.noTunnels = true
			result, _ := api.forward(t, t.Context(), c.forwarder, c.key, "web", c.data)
			require.Equal(t, networker.ReasonAccessDenied, endOf(t, drain(t, result.ErrCh)))
		})
	}
}

// What the host kept of the workload is from when the forward was started first: it said 3 then.
func TestAStartThatIsRefusedSaysWhatIsSoNow(t *testing.T) {
	zero, two := int64(0), int64(2)
	for name, c := range map[string]struct {
		replicas *int64
		pod      *corev1.Pod
		want     networker.Reason
	}{
		"scaled to 0": {&zero, nil, networker.ReasonTargetScaledToZero},
		"no pod":      {&two, nil, networker.ReasonTargetNotRunning},
		"starting":    {&two, livePod("web-1", "one", corev1.PodPending), networker.ReasonTargetStarting},
		"deleted":     {nil, nil, networker.ReasonTargetDeleted},
	} {
		t.Run(name, func(t *testing.T) {
			api := newCluster(t)
			api.replicas = c.replicas
			if c.pod != nil {
				api.pods[c.pod.Name] = c.pod
			}
			_, _, err := api.start(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:apps/deployments", "web", deployment(3))
			require.Equal(t, c.want, endOf(t, err))
			require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "its class is as before")
		})
	}
}

// The host kept what the Service was when the forward was started first. It selects others now, and leads to another port of them.
func TestAStartGoesOnToWhatAServiceSelectsNow(t *testing.T) {
	api := newCluster(t)
	pod := livePod("web-1", "one", corev1.PodRunning)
	pod.Labels, pod.Spec = map[string]string{"app": "new"}, namedPortPod("web-1", "http", 9100).Spec
	api.pods[pod.Name] = pod
	api.selector = map[string]string{"app": "new"}
	api.ports = []any{map[string]any{"port": 8080, "targetPort": "http"}}
	kept := map[string]any{"spec": map[string]any{
		"selector": map[string]any{"app": "old"}, "ports": []any{map[string]any{"port": int64(8080), "targetPort": "admin"}},
	}}
	result, _, err := api.start(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:/services", "web", kept)
	require.NoError(t, err)
	<-heard(t, result).Ready
	require.Equal(t, "web-1", next(t, api.tunnels))
}

func TestASecondLookThatIsRefusedIsNoMissingPod(t *testing.T) {
	api, two := newCluster(t), int64(2)
	api.replicas, api.listsRefused = &two, true
	_, _, err := api.start(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:apps/deployments", "web", deployment(2))
	require.Equal(t, networker.ReasonAccessDenied, endOf(t, err))
}

func TestARefusalOfAStartHasNoWordsOfAServer(t *testing.T) {
	const words = "getting credentials: open https://login.test/device code WDJB-MJHT"
	for name, c := range map[string]struct {
		err  error
		want networker.Reason
	}{
		"a login":  {errors.New(words), networker.ReasonLoginFailed},
		"no right": {apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "web", errors.New("WDJB-MJHT")), networker.ReasonAccessDenied},
		"waiting":  {fmt.Errorf("%s: %w", words, kubeauth.ErrLoggingIn), networker.ReasonLoginPending},
	} {
		t.Run(name, func(t *testing.T) {
			err := refused("setup", c.err)
			require.Equal(t, c.want, endOf(t, err))
			require.NotContains(t, err.Error(), "WDJB")
		})
	}
	require.NotErrorAs(t, refused("setup", errors.New("GET https://10.0.0.1: EOF")), new(*networker.EndError), "it is not known")
	require.NoError(t, refused("setup", nil))
}

func TestALoopThatIsRefusedSaysSoAllTheWhile(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{uptime: time.Hour, err: lost()}})
	loop.resolve = func(context.Context) (string, error) { return "", apierrors.NewUnauthorized(diag.PathRefused) }
	var said []string
	loop.say = func(update networker.ForwarderUpdate) {
		said = append(said, fmt.Sprint(update.Reconnecting, " ", update.Reason))
	}
	require.Equal(t, networker.ReasonAccessDenied, endOf(t, loop.run(t.Context(), "pod-a")))
	require.Equal(t, []string{"true ", "true ACCESS_DENIED"}, said)
}

func endOf(t *testing.T, err error) networker.Reason {
	t.Helper()
	var end *networker.EndError
	require.ErrorAs(t, err, &end)
	return end.Reason
}

func TestAWorkloadThatRunsOutOfTriesIsNotDeletedWithItsPod(t *testing.T) {
	onPod := namedPortPod("web-1", "metrics", 9100)
	_, noPort := reconnectPort(t.Context(), fake.NewClientset(onPod), "ns", "web-1", containerPort{name: "http"})
	for name, c := range map[string]struct {
		err  error
		want networker.Reason
	}{
		"its pods are deleted": {errPodDeleted, networker.ReasonTunnelLost},
		"its pods finish":      {errPodFinished, networker.ReasonTunnelLost},
		"no pod has the port":  {noPort, networker.ReasonPortRemoved},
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
	require.Equal(t, networker.ReasonTargetDeleted, end.Reason)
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
