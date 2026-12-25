package helm

import (
	"os"
	"path/filepath"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/repo"
)

// An index stays on the disk when its repository goes away, and one can be there that nobody can read.
func TestOnlyTheIndexOfAConfiguredRepositoryIsAnswered(t *testing.T) {
	cache := helmCacheFixture(t)
	file := repo.NewFile()
	file.Add(&repo.Entry{Name: "lab", URL: "https://unused.invalid"}, &repo.Entry{Name: "bare", URL: "https://unused.invalid"}, &repo.Entry{Name: "broken", URL: "https://unused.invalid"}, &repo.Entry{Name: "registry", URL: "oci://unused.invalid/charts"})
	require.NoError(t, file.WriteFile(repoFile(), 0o600))
	for _, name := range []string{"lab", "former"} {
		writeIndex(t, filepath.Join(cache, name+"-index.yaml"), "shop", "")
	}
	require.NoError(t, os.WriteFile(filepath.Join(cache, "broken-index.yaml"), []byte("private: ["), 0o600))

	index, fetched, err := LocalIndex(t.Context(), "lab")
	require.NoError(t, err)
	require.Contains(t, index.Entries, "shop")
	require.False(t, fetched.IsZero())
	for name, code := range map[string]string{"former": "NOT_FOUND", "bare": "NOT_FOUND", "registry": "NOT_FOUND", "unknown": "NOT_FOUND", "broken": "UNAVAILABLE"} {
		_, _, err := LocalIndex(t.Context(), name)
		require.Equal(t, code, resource.ErrorCode(err), name)
		require.NotContains(t, err.Error(), "private")
	}
}
