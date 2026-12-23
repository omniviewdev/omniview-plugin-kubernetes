package logs

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/types/capability"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// newRegistrationPlugin is the sdk.Plugin of an installed plugin, in a directory of its own: the
// SDK reads the manifest of the plugin when it makes one.
func newRegistrationPlugin(t *testing.T) *sdk.Plugin {
	t.Helper()
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("USERPROFILE", root)
	t.Setenv("OMNIVIEW_STATE_DIR", root)
	t.Setenv("OMNIVIEW_WORKSPACE_FILE", "")
	const id = "kubernetes-logs-registration-probe"
	dir := filepath.Join(root, "plugins", id)
	require.NoError(t, os.MkdirAll(dir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "plugin.yaml"), []byte("id: "+id+"\nversion: 1.0.0\ncapabilities: [log.v2]\n"), 0o600))
	previous := logging.Default()
	t.Cleanup(func() { logging.SetDefault(previous) })
	return sdk.NewPlugin(sdk.PluginOpts{ID: id})
}

func TestThePluginRegistersLogsV2AndNoLongerV1(t *testing.T) {
	p := newRegistrationPlugin(t)
	borrow := func(context.Context, resourcev2.AccessRoute, func(context.Context, *kubernetes.Clientset) error) error {
		t.Fatal("registering a capability borrows no client")
		return nil
	}

	require.NoError(t, Register(p, borrow))

	capabilities := slices.Sorted(maps.Keys(p.GetPluginMap()))
	assert.Equal(t, []string{string(capability.LogV2), "settings"}, capabilities, "log.v2 and not log")
	assert.NotContains(t, p.GetPluginMap(), string(capability.Log))
}

func TestTheRegistrationIsWhatTheSDKAcceptsAndDescribesTheSixResources(t *testing.T) {
	registered := registration(newTestLender(nil).lend, timeutil.NewFakeClock(), replayCountBound)

	manager, err := logsv2.NewManager(logsv2.ManagerConfig{Resources: registered.Resources, Kinds: registered.Kinds})
	require.NoError(t, err, "the SDK refuses a registration that cannot work")
	resources, err := manager.GetSupportedResources(nil)
	require.NoError(t, err)

	var keys []string
	for _, resource := range resources {
		keys = append(keys, resource.Resource)
		assert.Equal(t, []logsv2.SourceDimension{{Key: "pod", Label: "Pod"}, {Key: "container", Label: "Container"}, {Key: "node", Label: "Node"}},
			resource.Dimensions, "%s: the dimensions, in order", resource.Resource)
		assert.Equal(t, []logsv2.LogOption{
			{Kind: logsv2.OptionSince, Label: "Since"}, {Kind: logsv2.OptionPrevious, Label: "Previous container"}, {Kind: logsv2.OptionTail, Label: "Tail"},
		}, resource.Options, "%s: since, previous and tail", resource.Resource)
		assert.EqualValues(t, logsv2.SDKLimitCeiling, resource.LimitCeiling, "%s: the SDK's ceiling", resource.Resource)
	}
	assert.Equal(t, []string{
		"k8s:/pods", "k8s:apps/daemonsets", "k8s:apps/deployments", "k8s:apps/replicasets", "k8s:apps/statefulsets", "k8s:batch/jobs",
	}, keys, "no CronJob: its logs are not served")

	assert.Equal(t, []string{"container"}, slices.Sorted(maps.Keys(registered.Kinds)), "one kind of source")
	kind := registered.Kinds["container"]
	assert.NotNil(t, kind.Open)
	assert.NotNil(t, kind.ReplayCount)
}
