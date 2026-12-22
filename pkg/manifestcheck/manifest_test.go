package manifestcheck

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/config"
	"github.com/stretchr/testify/require"
)

// The host decodes plugin.yaml strictly: an unknown key, an anchor, a merge key or a repeated key
// refuses the plugin. The plugin's own manifest and every fixture manifest must load.
func TestEveryManifestOfTheRepositoryLoadsAsTheHostDecodesIt(t *testing.T) {
	root := filepath.Join("..", "..")
	paths := []string{filepath.Join(root, "plugin.yaml")}
	fixtures, err := filepath.Glob(filepath.Join(root, "ui", "fixtures", "*", "plugin.yaml"))
	require.NoError(t, err)
	require.NotEmpty(t, fixtures, "the contributor fixtures declare manifests")
	paths = append(paths, fixtures...)

	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			data, err := os.ReadFile(path)
			require.NoError(t, err)
			var meta config.PluginMeta
			require.NoError(t, meta.Load(bytes.NewReader(data)))
			require.NotEmpty(t, meta.ID)
		})
	}
}
