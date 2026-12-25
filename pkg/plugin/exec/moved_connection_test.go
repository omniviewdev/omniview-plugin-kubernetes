package exec

import (
	"context"
	"os"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// An ordinary exec, a debug attach and the command for an external terminal build their clients from the kubeconfig as it is now. Where that leads elsewhere
// than the connection that is shown reads, none of them is started or handed out.
func TestNoSessionIsBuiltFromAFileThatLeadsElsewhere(t *testing.T) {
	previous := defaultClientProvider
	t.Cleanup(func() { defaultClientProvider = previous })
	built := 0
	defaultClientProvider = func(*types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		built++
		return nil, resourcev2.NewError("UNAVAILABLE", "no clients in this test")
	}
	borrow := func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		assert.Equal(t, "test", route.Connection)
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
		}})
	}
	pc := testPluginContext()
	pc.Context = t.Context()

	file, err := os.CreateTemp(t.TempDir(), "terminal")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	options := podShellOptionsFixture()
	delete(options.Params, "containerID")
	delete(options.Params, "containerRestart")
	err = podExecHandler(borrow).TTYHandler(pc, options, file, make(chan error, 1), nil)
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "exec: %v", err)

	command, err := podExecHandler(borrow).NativeCommandHandler(pc, podShellOptionsFixture())
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "external terminal: %v", err)
	assert.Nil(t, command)
	assert.Zero(t, built)
}
