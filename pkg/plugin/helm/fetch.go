package helm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/getter"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

// maxIndexBytes bounds a repository index file. Refresh refuses to store a
// larger index, so every index that was refreshed successfully can be read. The
// largest public one, of Bitnami, has 27 MiB. maxParsedIndexBytes keeps one of
// this size.
const maxIndexBytes = 32 << 20

// transferTimeout is the HTTP timeout for one Helm transfer: Helm's own default,
// shortened to the caller's remaining deadline. An already finished context is
// returned as an error without starting a transfer.
func transferTimeout(ctx context.Context) (time.Duration, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	timeout := time.Duration(getter.DefaultHTTPTimeout) * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		if remaining := time.Until(deadline); remaining < timeout {
			timeout = remaining
		}
	}
	return timeout, nil
}

// awaitTransfer runs a blocking Helm transfer, which takes no context, and
// returns as soon as it ends or ctx is done. Whenever an error is returned,
// discard is called exactly once with whatever the transfer produced: at once
// for a failed transfer, or after an abandoned one finishes. An abandoned
// transfer is bounded by its HTTP timeout.
func awaitTransfer[T any](ctx context.Context, run func() (T, error), discard func(T)) (T, error) {
	type outcome struct {
		value T
		err   error
	}
	done := make(chan outcome, 1)
	go func() {
		value, err := run()
		done <- outcome{value, err}
	}()
	select {
	case result := <-done:
		if result.err != nil {
			discard(result.value)
		}
		return result.value, result.err
	case <-ctx.Done():
		go func() { discard((<-done).value) }()
		var zero T
		return zero, ctx.Err()
	}
}

// downloadRepoIndex refreshes a repository's cached index. Helm downloads into a
// staging directory inside the cache; the index is only moved into place once it
// is known to be readable, so a failed or oversized refresh keeps the previous
// index and a reader never sees a partial file.
func downloadRepoIndex(ctx context.Context, entry *repo.Entry, settings *cli.EnvSettings) (string, error) {
	timeout, err := transferTimeout(ctx)
	if err != nil {
		return "", err
	}
	chartRepo, err := repo.NewChartRepository(entry, getter.All(settings, getter.WithTimeout(timeout)))
	if err != nil {
		return "", fmt.Errorf("failed to create chart repository: %w", err)
	}
	if err := os.MkdirAll(settings.RepositoryCache, 0o755); err != nil {
		return "", err
	}
	staging, err := os.MkdirTemp(settings.RepositoryCache, ".refresh-")
	if err != nil {
		return "", err
	}
	chartRepo.CachePath = staging
	stagedIndex, err := awaitTransfer(ctx, chartRepo.DownloadIndexFile, func(string) { os.RemoveAll(staging) })
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(staging)
	info, err := os.Stat(stagedIndex)
	if err != nil {
		return "", err
	}
	if info.Size() > maxIndexBytes {
		return "", errors.New("the Helm index exceeds 32 MiB")
	}
	finalIndex := filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(entry.Name))
	// The chart name list is an optional completion aid; keep it with its index.
	stagedCharts := filepath.Join(staging, helmpath.CacheChartsFile(entry.Name))
	if _, statErr := os.Stat(stagedCharts); statErr == nil {
		if err := os.Rename(stagedCharts, filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile(entry.Name))); err != nil {
			return "", err
		}
	}
	if err := os.Rename(stagedIndex, finalIndex); err != nil {
		return "", err
	}
	return finalIndex, nil
}
