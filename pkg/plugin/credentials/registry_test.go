package credentials

import (
	"os"
	"path/filepath"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/pluginid"
)

func TestOnlyTheExactValueOneTurnsTheSwitchOn(t *testing.T) {
	for value, want := range map[string]bool{
		"1": true,
		"":  false, "0": false, "true": false, "TRUE": false, "yes": false, "on": false, " 1": false, "1 ": false, "01": false, "11": false, "1\n": false,
	} {
		var asked []string
		got := EnabledFromEnv(func(key string) string {
			asked = append(asked, key)
			return value
		})

		assert.Equal(t, want, got, "value %q", value)
		assert.Equal(t, []string{"OMNIVIEW_KUBERNETES_CREDENTIALS"}, asked, "one variable, read once")
	}
}

// generationOf is a generation of the connection as Open numbers it: begun now, and bound to bearer when there is one.
func generationOf(registry *Registry, id string, bearer *Bearer) *Generation {
	return &Generation{registry: registry, id: id, seq: registry.begin(id), bearer: bearer}
}

func TestTheGateLetsEveryOperationThroughWhileTheBrokerIsOff(t *testing.T) {
	for _, registry := range []*Registry{NewRegistry(false), nil} {
		assert.False(t, registry.Enabled())
		epoch, err := registry.AdmitFileIdentity("a connection that was never started")
		assert.NoError(t, err)
		assert.Zero(t, epoch, "with the broker off there are no generations to tell apart")
		assert.NoError(t, registry.RequireFileIdentity("a connection that was never started"))
	}
}

func TestWithTheBrokerOnTheDefaultForAConnectionTheRegistryDoesNotHoldIsToRefuse(t *testing.T) {
	registry := NewRegistry(true)
	require.True(t, registry.Enabled())
	refused := func(t *testing.T, id string) error {
		t.Helper()
		epoch, err := registry.AdmitFileIdentity(id)
		require.Error(t, err)
		assert.Zero(t, epoch)
		assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		return err
	}

	notStarted := refused(t, "never started")

	older := generationOf(registry, "c", nil)
	_ = refused(t, "c") // Begun, and not committed: the connection is not started yet.
	require.NoError(t, older.Commit())
	epoch, err := registry.AdmitFileIdentity("c")
	require.NoError(t, err, "started in its current generation, and bound to nothing")
	assert.Equal(t, older.seq, epoch)

	newer := generationOf(registry, "c", nil)
	assert.Equal(t, notStarted.Error(), refused(t, "c").Error(), "a newer start has begun: between two generations is not known either")
	require.NoError(t, newer.Commit())
	epoch, err = registry.AdmitFileIdentity("c")
	require.NoError(t, err)
	assert.Equal(t, newer.seq, epoch)
	assert.Greater(t, newer.seq, older.seq, "the numbers only grow")

	require.NoError(t, newer.Close())
	assert.Equal(t, notStarted.Error(), refused(t, "c").Error(), "being torn down is not known either")

	bearer, _ := begin(t, serving("token-one"), active(1))
	bound := generationOf(registry, "bound", bearer)
	require.NoError(t, bound.Commit())
	err = refused(t, "bound")
	assert.NotEqual(t, notStarted.Error(), err.Error(), "the sentence says which of the two it is")
	for _, sentence := range []string{notStarted.Error(), err.Error()} {
		assert.NotContains(t, sentence, "bound", "the sentence names no connection")
	}
	require.NoError(t, bound.Close())
	assert.Equal(t, notStarted.Error(), refused(t, "bound").Error(), "a connection that was stopped is not started")
	select {
	case <-bearer.stopped:
	default:
		t.Fatal("closing the generation did not end its holder")
	}
}

func TestAnOlderStartThatEndsAfterANewerOneTakesNothingFromIt(t *testing.T) {
	registry := NewRegistry(true)
	older := generationOf(registry, "c", nil) // An unbound start whose build is slow.
	bearer, _ := begin(t, serving("token-one"), active(1))
	newer := generationOf(registry, "c", bearer) // A bound start that begins later and ends first.
	require.NoError(t, newer.Commit())

	require.ErrorIs(t, older.Commit(), errSuperseded, "the late start is not registered")
	_, err := registry.AdmitFileIdentity("c")
	require.ErrorIs(t, err, errBound, "the connection is still bound: the late start did not make it unbound")

	require.NoError(t, older.Close()) // The SDK destroys the client that the late start returns.
	_, err = registry.AdmitFileIdentity("c")
	require.ErrorIs(t, err, errBound, "and it did not take the entry of the generation that is running out of the registry")
	assert.True(t, newer.Bound())
}

func TestAnOlderGenerationThatClosesLateDoesNotClearANewerOne(t *testing.T) {
	registry := NewRegistry(true)
	older := generationOf(registry, "c", nil)
	require.NoError(t, older.Commit())
	newer := generationOf(registry, "c", nil)
	require.NoError(t, newer.Commit()) // The newer generation took over.

	require.NoError(t, older.Close())
	require.NoError(t, older.Close())

	epoch, err := registry.AdmitFileIdentity("c")
	require.NoError(t, err, "the new generation is the started one, and is still")
	assert.Equal(t, newer.seq, epoch)
}

func TestWhatAnOperationBuiltUnderOneGenerationIsNotAdmittedUnderAnother(t *testing.T) {
	registry := NewRegistry(true)
	first := generationOf(registry, "c", nil)
	require.NoError(t, first.Commit())
	before, err := registry.AdmitFileIdentity("c")
	require.NoError(t, err)
	require.NoError(t, first.Close())

	second := generationOf(registry, "c", nil)
	require.NoError(t, second.Commit())
	after, err := registry.AdmitFileIdentity("c")
	require.NoError(t, err)

	assert.NotEqual(t, before, after, "the epoch of an admission says which generation it was made under")
	other := generationOf(registry, "other", nil)
	require.NoError(t, other.Commit())
	elsewhere, err := registry.AdmitFileIdentity("other")
	require.NoError(t, err)
	assert.Greater(t, elsewhere, after, "the numbers are not reused by another connection")
}

func TestANilGenerationIsNotBoundAndClosesToNothing(t *testing.T) {
	var generation *Generation

	assert.False(t, generation.Bound())
	assert.NoError(t, generation.Close())
}

func TestTheManifestDeclaresTheCapabilityThatTheRegistrationServes(t *testing.T) {
	manifest, err := os.ReadFile(filepath.Join("..", "..", "..", "plugin.yaml"))
	require.NoError(t, err)

	for _, enabled := range []bool{false, true} {
		root := t.TempDir()
		t.Setenv("HOME", root)
		t.Setenv("USERPROFILE", root)
		t.Setenv("OMNIVIEW_STATE_DIR", root)
		t.Setenv("OMNIVIEW_WORKSPACE_FILE", "")
		dir := filepath.Join(root, "plugins", pluginid.ID)
		require.NoError(t, os.MkdirAll(dir, 0o700))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "plugin.yaml"), manifest, 0o600))
		previous := logging.Default()
		t.Cleanup(func() { logging.SetDefault(previous) })
		plugin := sdk.NewPlugin(sdk.PluginOpts{ID: pluginid.ID}) // Reads the installed manifest, as the plugin does.

		require.Contains(t, plugin.GetMeta().Capabilities, "credential", "the host binds a plugin whose manifest declares the capability")
		require.NoError(t, Register(plugin, enabled), "the SDK accepts the declarations (enabled: %v)", enabled)
		assert.Contains(t, plugin.GetPluginMap(), "credential", "and the plugin serves it: the host does not run a plugin that declares a capability it does not serve")
		assert.Error(t, Register(plugin, enabled), "the capability is registered once")
	}
}
