package exec

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// The target builder emits `containerID` and `containerRestart` for every container, because the host's resource shell must send exactly the selectors a handler registers (the host refuses
// any other set). Those two markers are what makes a Pod session the attested shell. Every launcher that does not carry them (an ordinary exec, a debug attach) must keep the ordinary handler,
// and a request that carries them in any shape but the attested one must be refused before a client is loaded.
func TestPodSessionHandlerKeepsEveryOtherLauncherOnItsOwnPath(t *testing.T) {
	loaded := 0
	previous := defaultClientProvider
	defaultClientProvider = func(*types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		loaded++
		return nil, errors.New("stub client provider")
	}
	t.Cleanup(func() { defaultClientProvider = previous })
	tty, err := os.CreateTemp(t.TempDir(), "tty")
	require.NoError(t, err)
	t.Cleanup(func() { _ = tty.Close() })

	attested := func() sdkexec.SessionOptions {
		uid := "pod-uid"
		return sdkexec.SessionOptions{
			Reference: &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
				Provider: pluginid.ResourceProvider, Type: "k8s:/pods", ID: "app", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "space"}},
			}, Incarnation: &uid},
			Route:          &resourcev2.AccessRoute{Connection: "bound"},
			ResourcePlugin: pluginid.ResourceProvider, ResourceKey: "k8s:/pods", TTY: true, Command: podShellCommand(),
			Params: map[string]string{"container": "app", "containerID": "runtime://original", "containerRestart": "1"},
		}
	}
	const gate = "Invalid resource-bound Pod shell target"
	for _, tc := range []struct {
		name   string
		change func(*sdkexec.SessionOptions)
		// ordinary launchers reach the ordinary handler, which loads the connection's client; the rest are the attested shell, in the right shape or in a wrong one.
		path string
	}{
		{"an ordinary exec", func(o *sdkexec.SessionOptions) {
			o.Params, o.Command = map[string]string{"container": "app"}, []string{"/bin/sh"}
		}, "ordinary"},
		{"an exec that names no container", func(o *sdkexec.SessionOptions) { o.Params, o.Command = nil, []string{"/bin/sh"} }, "ordinary"},
		{"a debug attach", func(o *sdkexec.SessionOptions) {
			o.Params, o.Command = map[string]string{"mode": "attach", "pod_uid": "pod-uid", "container": "debugger"}, nil
		}, "ordinary"},
		{"the attested shell", func(*sdkexec.SessionOptions) {}, "attested"},
		{"the container ID alone", func(o *sdkexec.SessionOptions) { delete(o.Params, "containerRestart") }, "refused"},
		{"the restart count alone", func(o *sdkexec.SessionOptions) { delete(o.Params, "containerID") }, "refused"},
		{"both markers and a mode", func(o *sdkexec.SessionOptions) { o.Params["mode"] = "attach" }, "refused"},
		{"both markers and another shell", func(o *sdkexec.SessionOptions) { o.Command = []string{"/bin/sh"} }, "refused"},
		{"both markers and the shell of the command alone", func(o *sdkexec.SessionOptions) { o.Command = o.Command[:1] }, "refused"},
		{"both markers without a terminal", func(o *sdkexec.SessionOptions) { o.TTY = false }, "refused"},
		{"both markers without the Pod's incarnation", func(o *sdkexec.SessionOptions) { o.Reference.Incarnation = nil }, "refused"},
		{"both markers without a container", func(o *sdkexec.SessionOptions) { o.Params["container"] = "" }, "refused"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			loaded = 0
			opts := attested()
			tc.change(&opts)
			// The ordinary handler asks the connection first whether its file still leads where its clients do.
			var borrow clients.Borrower
			if tc.path == "ordinary" {
				borrow = func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
					return use(ctx, &clients.ClientSet{})
				}
			}
			err := podSessionHandler(borrow)(testPluginContext(), opts, tty, nil, nil)
			require.Error(t, err)
			switch tc.path {
			case "ordinary":
				require.Equal(t, 1, loaded, "the ordinary handler loads the connection's client")
				require.NotContains(t, err.Error(), gate)
			case "attested":
				require.Zero(t, loaded, "the attested shell never takes the ordinary path")
				require.NotContains(t, err.Error(), gate, "the intact attested form passes the gate")
			default:
				require.Zero(t, loaded, "a wrong shape is refused before any client is loaded")
				require.Contains(t, err.Error(), gate)
			}
		})
	}
}
