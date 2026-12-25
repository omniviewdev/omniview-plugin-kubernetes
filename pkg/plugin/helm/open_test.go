package helm

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/repo"
)

func packed(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var out bytes.Buffer
	zip := gzip.NewWriter(&out)
	archive := tar.NewWriter(zip)
	files["web/Chart.yaml"] = "apiVersion: v2\nname: web\nversion: 1.0.0\n" + files["web/Chart.yaml"]
	for name, body := range files {
		require.NoError(t, archive.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(body)), Typeflag: tar.TypeReg}))
		_, err := archive.Write([]byte(body))
		require.NoError(t, err)
	}
	require.NoError(t, archive.Close())
	require.NoError(t, zip.Close())
	return out.Bytes()
}

// serves has the repository lab give a package of the chart web.
func serves(t *testing.T, files map[string]string) {
	t.Helper()
	data := packed(t, files)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(data) }))
	t.Cleanup(server.Close)
	configured(t, &repo.Entry{Name: "lab", URL: server.URL}, &repo.ChartVersion{URLs: []string{"web.tgz"}})
}

func reads(t *testing.T, action string) (resource.Value, error) {
	t.Helper()
	ref := resource.ResourceReference{Address: resource.ResourceAddress{Provider: "kubernetes", Type: ChartType, ID: "lab/web"}}
	input, err := resource.ValueFromNative(map[string]any{})
	require.NoError(t, err)
	return NewChartResourcerWithActions(zap.NewNop().Sugar()).Action(t.Context(), nil, resource.ActionRequest{Reference: ref, Action: action, Input: input})
}

var chartReads = []string{"get-values", "get-readme", "get-chart-detail"}

// Lists that take a hundred times the memory of their text.
func manyEntries() map[string]string {
	files := map[string]string{"web/README.md": "hello"}
	for i := range 3 {
		files[fmt.Sprintf("web/charts/s%d/Chart.yaml", i)] = fmt.Sprintf("apiVersion: v2\nname: s%d\nversion: 1.0.0\n", i)
		files[fmt.Sprintf("web/charts/s%d/values.yaml", i)] = "a: [" + strings.Repeat("0,", 100_000) + "0]\n"
	}
	return files
}

func TestAChartIsNotReadInsideOfThePlugin(t *testing.T) {
	serves(t, manyEntries())
	for _, action := range chartReads {
		_, err := reads(t, action)
		require.Equal(t, "RESOURCE_LIMIT", resource.ErrorCode(err), action)
		require.ErrorContains(t, err, "200000 entries")
	}
	serves(t, map[string]string{"web/README.md": strings.Repeat("x", 2<<20), "web/values.yaml": "a: b"})
	for _, action := range chartReads[1:] {
		_, err := reads(t, action)
		require.Equal(t, "RESOURCE_LIMIT", resource.ErrorCode(err), action)
	}
	serves(t, map[string]string{"web/readme": "hello", "web/values.yaml": "# text\na: b\n", "web/Chart.yaml": "dependencies: [{name: redis, version: 1.x, repository: 'https://x.test', condition: redis.on}]\n"})
	answer, err := reads(t, "get-chart-detail")
	require.NoError(t, err)
	data, err := nativeObject(answer.Map["data"])
	require.NoError(t, err)
	require.Equal(t, []any{"# text\na: b\n", "hello"}, []any{data["values"], data["readme"]})
	require.Equal(t, []any{map[string]any{"name": "redis", "version": "1.x", "repository": "https://x.test", "condition": "redis.on"}}, data["dependencies"])
}
