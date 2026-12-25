package helm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

// helmCacheFixture points Helm's repository config and cache at a temp directory.
func helmCacheFixture(t *testing.T) (cache string) {
	t.Helper()
	dir := t.TempDir()
	cache = filepath.Join(dir, "cache")
	require.NoError(t, os.MkdirAll(cache, 0o755))
	t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(dir, "repositories.yaml"))
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	return cache
}

func writeIndex(t *testing.T, path, chartName, description string) {
	t.Helper()
	index := repo.NewIndexFile()
	index.Entries[chartName] = repo.ChartVersions{{Metadata: &chart.Metadata{Name: chartName, Version: "1.0.0", APIVersion: "v2", Description: description}}}
	require.NoError(t, index.WriteFile(path, 0o600))
}

func TestLoadIndexReusesParsedIndexUntilFileChanges(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	path := filepath.Join(cache, "stable-index.yaml")
	writeIndex(t, path, "first", "")

	first, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	again, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.Same(t, first, again, "an unchanged file must not be parsed again")

	// Same size, different modification time.
	info, err := os.Stat(path)
	require.NoError(t, err)
	require.NoError(t, os.Chtimes(path, time.Now(), info.ModTime().Add(time.Hour)))
	touched, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.NotSame(t, first, touched, "a changed modification time must be a miss")
	require.Contains(t, touched.Entries, "first")
	hit, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.Same(t, touched, hit)

	// Same modification time, different size.
	info, err = os.Stat(path)
	require.NoError(t, err)
	writeIndex(t, path, "second-longer-name", "")
	require.NoError(t, os.Chtimes(path, time.Now(), info.ModTime()))
	resized, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.NotSame(t, touched, resized, "a changed size must be a miss")
	require.Contains(t, resized.Entries, "second-longer-name")

	// A removed index is an error and is no longer retained.
	require.NoError(t, os.Remove(path))
	_, err = loadIndex(t.Context(), "stable")
	require.True(t, os.IsNotExist(err))
	require.Empty(t, parsedIndexes.entries)
}

func TestParsedIndexCacheIsBounded(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	for i := range maxParsedIndexes + 4 {
		name := "repo-" + string(rune('a'+i))
		writeIndex(t, filepath.Join(cache, name+"-index.yaml"), "chart", "")
		_, err := loadIndex(t.Context(), name)
		require.NoError(t, err)
	}
	require.Len(t, parsedIndexes.entries, maxParsedIndexes)
}

// Helm accepts JSON indexes. Pad with whitespace so the real file and transfer
// limits see every byte without turning the padding into chart metadata.
func sizedIndex(size int) []byte {
	const index = `{"apiVersion":"v1","entries":{"chart":[{"name":"chart","version":"1.0.0","urls":["chart-1.0.0.tgz"]}]}}`
	body := bytes.Repeat([]byte(" "), size)
	copy(body, index)
	return body
}

func TestIndexLimitAppliesPerRepositoryNotToTheirSum(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	file := repo.NewFile()
	index := sizedIndex(maxIndexBytes/2 + 1)
	for _, name := range []string{"a", "b"} {
		file.Add(&repo.Entry{Name: name, URL: "https://unused.invalid/" + name})
		require.NoError(t, os.WriteFile(filepath.Join(cache, name+"-index.yaml"), index, 0o600))
	}
	require.NoError(t, file.WriteFile(repoFile(), 0o600))

	value, err := NewChartResourcerWithActions(zap.NewNop().Sugar()).executeGetVersions(t.Context(), "a", "chart")
	require.NoError(t, err, "two indexes that are each within the limit must stay readable")
	require.NotNil(t, value.Map["data"])

	_, err = NewChartResourcerWithActions(zap.NewNop().Sugar()).executeGetVersions(t.Context(), "missing", "chart")
	require.ErrorContains(t, err, "repository missing not found in local cache")
	_, err = NewChartResourcerWithActions(zap.NewNop().Sugar()).executeGetVersions(t.Context(), "a", "absent")
	require.ErrorContains(t, err, "chart absent not found in repository a")
}

func TestAwaitTransferReturnsOnCancelAndDiscardsLateResult(t *testing.T) {
	release := make(chan struct{})
	discarded := make(chan string, 1)
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	go func() { <-started; cancel() }()
	value, err := awaitTransfer(ctx, func() (string, error) {
		close(started)
		<-release
		return "late", nil
	}, func(v string) { discarded <- v })
	require.ErrorIs(t, err, context.Canceled)
	require.Empty(t, value)
	select {
	case <-discarded:
		t.Fatal("result discarded before the transfer finished")
	default:
	}
	close(release)
	require.Equal(t, "late", <-discarded, "the abandoned transfer's result must be released")

	failure := errors.New("boom")
	discards := 0
	_, err = awaitTransfer(context.Background(), func() (string, error) { return "partial", failure }, func(v string) {
		discards++
		require.Equal(t, "partial", v)
	})
	require.ErrorIs(t, err, failure)
	require.Equal(t, 1, discards)

	got, err := awaitTransfer(context.Background(), func() (string, error) { return "ok", nil }, func(string) { t.Error("successful result discarded") })
	require.NoError(t, err)
	require.Equal(t, "ok", got)
}

func TestTransferTimeoutFollowsCallerDeadline(t *testing.T) {
	timeout, err := transferTimeout(context.Background())
	require.NoError(t, err)
	require.Equal(t, 120*time.Second, timeout)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	timeout, err = transferTimeout(ctx)
	require.NoError(t, err)
	require.Greater(t, timeout, time.Duration(0))
	require.LessOrEqual(t, timeout, 5*time.Second)

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	_, err = transferTimeout(expired)
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestDownloadRepoIndexStagesChecksSizeAndKeepsPreviousIndex(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	var body func(http.ResponseWriter)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { body(w) }))
	t.Cleanup(server.Close)
	entry := &repo.Entry{Name: "stable", URL: server.URL}
	settings := cli.New()
	good := func(w http.ResponseWriter) {
		w.Write([]byte("apiVersion: v1\nentries:\n  fresh:\n  - name: fresh\n    version: 1.0.0\n    urls:\n    - fresh-1.0.0.tgz\n"))
	}

	body = good
	path, err := downloadRepoIndex(context.Background(), entry, settings)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(cache, "stable-index.yaml"), path)
	index, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.Contains(t, index.Entries, "fresh")
	require.FileExists(t, filepath.Join(cache, "stable-charts.txt"))
	entries, err := os.ReadDir(cache)
	require.NoError(t, err)
	for _, e := range entries {
		require.False(t, strings.HasPrefix(e.Name(), ".refresh-"), "staging left behind: "+e.Name())
	}

	// An index that cannot be read back must not replace the stored one.
	before, err := os.ReadFile(path)
	require.NoError(t, err)
	body = func(w http.ResponseWriter) {
		if _, err := w.Write(sizedIndex(maxIndexBytes + 1)); err != nil {
			t.Errorf("serve oversized Helm index: %v", err)
		}
	}
	_, err = downloadRepoIndex(context.Background(), entry, settings)
	require.ErrorContains(t, err, "exceeds 32 MiB")
	after, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, before, after, "previous index must survive a rejected refresh")
	entries, err = os.ReadDir(cache)
	require.NoError(t, err)
	for _, e := range entries {
		require.False(t, strings.HasPrefix(e.Name(), ".refresh-"), "staging left behind: "+e.Name())
	}

	// A failing transfer also leaves the previous index alone.
	body = func(w http.ResponseWriter) { http.Error(w, "nope", http.StatusInternalServerError) }
	_, err = downloadRepoIndex(context.Background(), entry, settings)
	require.Error(t, err)
	after, err = os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, before, after)
}

func TestDownloadRepoIndexHonorsCancellation(t *testing.T) {
	cache := helmCacheFixture(t)
	entered, release := make(chan struct{}, 1), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-release
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(release) })

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	_, err := downloadRepoIndex(expired, &repo.Entry{Name: "stable", URL: server.URL}, cli.New())
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Empty(t, entered, "an expired context must not start a transfer")

	ctx, cancel := context.WithCancel(context.Background())
	go func() { <-entered; cancel() }()
	_, err = downloadRepoIndex(ctx, &repo.Entry{Name: "stable", URL: server.URL}, cli.New())
	require.ErrorIs(t, err, context.Canceled)
	require.NoFileExists(t, filepath.Join(cache, "stable-index.yaml"))
}

func chartRepositoryFixture(t *testing.T, cache string) *httptest.Server {
	t.Helper()
	archive, err := chartutil.Save(&chart.Chart{
		Metadata: &chart.Metadata{APIVersion: "v2", Name: "demo", Version: "1.0.0"},
		Raw:      []*chart.File{{Name: "values.yaml", Data: []byte("replicas: 1\n")}},
		Files:    []*chart.File{{Name: "README.md", Data: []byte("demo readme")}},
	}, t.TempDir())
	require.NoError(t, err)
	data, err := os.ReadFile(archive)
	require.NoError(t, err)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/demo-1.0.0.tgz" {
			http.NotFound(w, r)
			return
		}
		w.Write(data)
	}))
	t.Cleanup(server.Close)
	index := repo.NewIndexFile()
	index.MustAdd(&chart.Metadata{APIVersion: "v2", Name: "demo", Version: "1.0.0"}, "demo-1.0.0.tgz", server.URL, "sha256:unused")
	require.NoError(t, index.WriteFile(filepath.Join(cache, "demo-repo-index.yaml"), 0o600))
	file := repo.NewFile()
	file.Add(&repo.Entry{Name: "demo-repo", URL: server.URL})
	require.NoError(t, file.WriteFile(repoFile(), 0o600))
	return server
}

func TestChartActionsReadValuesAndReadme(t *testing.T) {
	cache := helmCacheFixture(t)
	chartRepositoryFixture(t, cache)
	resourcer := NewChartResourcerWithActions(zap.NewNop().Sugar())
	ref := resource.ResourceReference{Address: resource.ResourceAddress{Provider: "kubernetes", Type: ChartType, ID: "demo-repo/demo"}}
	params, err := resource.ValueFromNative(map[string]interface{}{"version": "1.0.0"})
	require.NoError(t, err)
	detail, err := resourcer.Action(context.Background(), nil, resource.ActionRequest{Reference: ref, Action: "get-chart-detail", Input: params})
	require.NoError(t, err)
	data, err := nativeObject(detail.Map["data"])
	require.NoError(t, err)
	require.Equal(t, "replicas: 1\n", data["values"])
	require.Equal(t, "demo readme", data["readme"])
}

type fakeIndexFileInfo struct {
	os.FileInfo
	size    int64
	modTime time.Time
}

func (f fakeIndexFileInfo) Size() int64        { return f.size }
func (f fakeIndexFileInfo) ModTime() time.Time { return f.modTime }

func TestParsedIndexCacheIsBoundedByFileBytes(t *testing.T) {
	var cache parsedIndexCache
	now := time.Now()
	info := func(size int64) os.FileInfo { return fakeIndexFileInfo{size: size, modTime: now} }
	indexes := map[string]*repo.IndexFile{"a": repo.NewIndexFile(), "b": repo.NewIndexFile(), "c": repo.NewIndexFile(), "d": repo.NewIndexFile()}

	cache.put("a", info(9<<20), indexes["a"])
	cache.put("b", info(9<<20), indexes["b"])
	cache.put("c", info(9<<20), indexes["c"])
	require.Equal(t, int64(27<<20), cache.bytes)
	require.Len(t, cache.entries, 3)

	// Touch "a" so "b" is the least recently used when the budget is exceeded.
	require.Same(t, indexes["a"], cache.get("a", info(9<<20)))
	cache.put("d", info(9<<20), indexes["d"])
	require.LessOrEqual(t, cache.bytes, int64(maxParsedIndexBytes))
	require.Nil(t, cache.get("b", info(9<<20)), "least recently used entry must be evicted")
	for _, name := range []string{"a", "c", "d"} {
		require.Same(t, indexes[name], cache.get(name, info(9<<20)), name)
	}

	// Replacing an entry accounts for its new size, not both.
	cache.put("a", info(1<<20), indexes["a"])
	require.Equal(t, int64(19<<20), cache.bytes)

	// An index larger than the whole budget is not retained, and does not evict others.
	cache.put("huge", info(maxParsedIndexBytes+1), repo.NewIndexFile())
	require.Nil(t, cache.get("huge", info(maxParsedIndexBytes+1)))
	require.Equal(t, int64(19<<20), cache.bytes)
	require.Len(t, cache.entries, 3)

	cache.forget("c")
	require.Equal(t, int64(10<<20), cache.bytes)
}

func TestOversizedParsedIndexIsReturnedButNotRetained(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	// 16 MiB is the read limit; a parsed index over the byte budget alone cannot
	// be built from a file that small, so shrink the budget view through put().
	path := filepath.Join(cache, "stable-index.yaml")
	writeIndex(t, path, "chart", "")
	info, err := os.Stat(path)
	require.NoError(t, err)
	index, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.NotNil(t, index)
	parsedIndexes.put(path, fakeIndexFileInfo{FileInfo: info, size: maxParsedIndexBytes + 1, modTime: info.ModTime()}, index)
	require.Zero(t, parsedIndexes.bytes)
	require.Empty(t, parsedIndexes.entries)
	again, err := loadIndex(t.Context(), "stable")
	require.NoError(t, err)
	require.NotNil(t, again)
}

// Cached indexes are shared between callers. Every read path runs concurrently,
// repeatedly, against the same cached value and must leave it untouched.
func TestCachedIndexIsNotModifiedByReaders(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	chartRepositoryFixture(t, cache)
	rich := repo.NewIndexFile()
	for _, name := range []string{"zeta", "alpha", "mid"} {
		for _, version := range []string{"1.0.0", "3.0.0", "2.0.0"} {
			rich.Entries[name] = append(rich.Entries[name], &repo.ChartVersion{
				Metadata: &chart.Metadata{
					Name: name, Version: version, APIVersion: "v2", Description: name + " chart", AppVersion: "9",
					Keywords:    []string{"b", "a"},
					Maintainers: []*chart.Maintainer{{Name: "m", Email: "m@example.com", URL: "https://example.com"}},
					Home:        "https://example.com", Icon: "https://example.com/i.png", KubeVersion: ">=1.20",
				},
				URLs: []string{name + "-" + version + ".tgz"}, Digest: "sha256:unused", Created: time.Unix(1700000000, 0).UTC(),
			})
		}
	}
	richPath := filepath.Join(cache, "rich-index.yaml")
	require.NoError(t, rich.WriteFile(richPath, 0o600))
	file, err := repo.LoadFile(repoFile())
	require.NoError(t, err)
	file.Add(&repo.Entry{Name: "rich", URL: "https://unused.invalid/rich"})
	require.NoError(t, file.WriteFile(repoFile(), 0o600))

	snapshot := func() ([]byte, *repo.IndexFile) {
		index, err := loadIndex(t.Context(), "rich")
		require.NoError(t, err)
		data, err := json.Marshal(index)
		require.NoError(t, err)
		return data, index
	}
	before, cached := snapshot()

	logger := zap.NewNop().Sugar()
	charts := NewChartResourcerWithActions(logger)
	repos := NewRepoResourcerWithActions(logger)
	ancillary := &HelmAncillary{}
	richRef := func(id string) resource.ResourceReference {
		return resource.ResourceReference{Address: resource.ResourceAddress{Provider: "kubernetes", Type: ChartType, ID: id, Scope: []resource.ScopeEntry{{Dimension: "domain", Value: helmLocalDomain}}}}
	}
	input, err := resource.ValueFromNative(map[string]interface{}{"version": "1.0.0"})
	require.NoError(t, err)

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 2 {
				_, err := charts.executeGetVersions(t.Context(), "rich", "alpha")
				assert.NoError(t, err)
				_, err = repos.executeListCharts(t.Context(), resource.ActionRequest{Input: resource.Value{Kind: "map"}, Reference: resource.ResourceReference{Address: resource.ResourceAddress{ID: "rich"}}})
				assert.NoError(t, err)
				_, err = ancillary.Get(context.Background(), nil, resource.GetRequest{Reference: richRef("rich/mid")})
				assert.NoError(t, err)
				_, err = ancillary.Enumerate(context.Background(), nil, resource.EnumerateRequest{Target: selectedChartTarget("rich"), PageSize: 2})
				assert.NoError(t, err)
				_, err = charts.Action(context.Background(), nil, resource.ActionRequest{Reference: richRef("demo-repo/demo"), Action: "get-chart-detail", Input: input})
				assert.NoError(t, err)
			}
		}()
	}
	wg.Wait()

	after, again := snapshot()
	require.Same(t, cached, again, "readers must have been served by the cached value")
	require.Equal(t, string(before), string(after), "a reader modified the shared index")
}

// Parsing takes many times the size of an index, so readers that come together share one. Who leaves does not wait.
func TestReadersOfOneIndexParseItOnce(t *testing.T) {
	cache := helmCacheFixture(t)
	parsedIndexes = parsedIndexCache{}
	writeIndex(t, filepath.Join(cache, "stable-index.yaml"), "chart", "")
	var parses atomic.Int32
	began, goOn := make(chan struct{}, 8), make(chan struct{})
	former := parseIndex
	parseIndex = func(path string) (*repo.IndexFile, error) {
		parses.Add(1)
		began <- struct{}{}
		<-goOn
		return former(path)
	}
	t.Cleanup(func() { parseIndex = former })
	var readers sync.WaitGroup
	read := func() {
		if _, err := loadIndex(t.Context(), "stable"); err != nil {
			t.Error(err)
		}
	}
	readers.Go(read)
	<-began
	for range 3 {
		readers.Go(read)
	}
	gone, cancel := context.WithCancel(t.Context())
	left := make(chan error, 1)
	go func() {
		_, err := loadIndex(gone, "stable")
		left <- err
	}()
	cancel()
	select {
	case err := <-left:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(5 * time.Second):
		t.Error("a reader that left waits for the others")
	}
	close(goOn)
	readers.Wait()
	require.Equal(t, int32(1), parses.Load())
}
