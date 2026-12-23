// Package visuals_test checks the visual packs the plugin ships. This file holds them to what the host accepts, through
// the SDK's check; artwork_test.go holds them to what only the plugin knows.
package visuals_test

import (
	"bytes"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/config"
	"github.com/omniviewdev/plugin-sdk/pkg/visuals"
	"github.com/stretchr/testify/require"
)

// bundle is the plugin's root, which the manifest's pack paths are relative to.
var bundle = os.DirFS("..")

func readManifest(t *testing.T) config.PluginMeta {
	t.Helper()
	data, err := fs.ReadFile(bundle, "plugin.yaml")
	require.NoError(t, err)
	var meta config.PluginMeta
	require.NoError(t, meta.Load(bytes.NewReader(data)))
	require.NotNil(t, meta.Visuals)
	return meta
}

func TestManifestDeclaresEveryPack(t *testing.T) {
	meta := readManifest(t)
	require.Contains(t, meta.Capabilities, "visuals")
	files, err := filepath.Glob("*.json")
	require.NoError(t, err)
	var declared []string
	for _, pack := range meta.Visuals.Packs {
		require.Equal(t, "visuals", path.Dir(pack))
		declared = append(declared, path.Base(pack))
	}
	require.ElementsMatch(t, files, declared, "plugin.yaml visuals.packs lists exactly the pack files in visuals/")
}

// The host refuses a pack that fails this check and adjusts what it warns about.
func TestDeclaredPacksPassTheHostCheck(t *testing.T) {
	meta := readManifest(t)
	report, err := visuals.ValidateDeclared(meta, func(name string, _ int) ([]byte, error) {
		return fs.ReadFile(bundle, name)
	})
	require.NoError(t, err)
	require.Empty(t, report.Warnings)
	require.Equal(t, len(meta.Visuals.Packs), report.Packs)
}
