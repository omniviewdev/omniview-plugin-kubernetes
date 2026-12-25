package helm

import (
	"context"
	"os"
	"path/filepath"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

// LocalIndex answers the index of a configured repository that is on this machine, and when it was fetched. It fetches
// nothing. The index is shared and must not be modified.
func LocalIndex(ctx context.Context, name string) (*repo.IndexFile, time.Time, error) {
	index, ok, err := loadConfiguredIndex(ctx, name)
	if err != nil {
		return nil, time.Time{}, resource.NewError("UNAVAILABLE", "The index of this repository cannot be read. Refresh the repository.")
	}
	if !ok {
		return nil, time.Time{}, noIndex(name)
	}
	info, err := os.Stat(filepath.Join(cli.New().RepositoryCache, name+"-index.yaml"))
	if err != nil {
		return nil, time.Time{}, noIndex(name)
	}
	return index, info.ModTime(), nil
}
