package helm

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"
)

func TestTheChartsOfARepositoryCanBeSearched(t *testing.T) {
	cache := helmCacheFixture(t)
	file := repo.NewFile()
	file.Add(&repo.Entry{Name: "lab", URL: "https://unused.invalid"}, &repo.Entry{Name: "bare", URL: "https://unused.invalid"}, &repo.Entry{Name: "registry", URL: "oci://unused.invalid/charts"})
	require.NoError(t, file.WriteFile(repoFile(), 0o600))
	index := repo.NewIndexFile()
	add := func(m *chart.Metadata) {
		m.APIVersion = "v2"
		require.NoError(t, index.MustAdd(m, m.Name+".tgz", "https://unused.invalid", ""))
	}
	for i := range 300 {
		add(&chart.Metadata{Name: fmt.Sprintf("many-%03d", i), Version: "1.0.0"})
	}
	add(&chart.Metadata{Name: "postgresql", Version: "18.0.0", Icon: "https://icons.test/p.png", Description: strings.Repeat("é", 400)})
	add(&chart.Metadata{Name: "postgresql", Version: "19.0.0-rc.1"})
	add(&chart.Metadata{Name: "a-pooler", Version: "1.0.0", Description: "Pools connections of PostgreSQL", Keywords: []string{"database"}, Icon: "http://icons.test/p.png"})
	add(&chart.Metadata{Name: "early", Version: "0.1.0-alpha", Icon: "https://user:secret@icons.test/p.png"})
	add(&chart.Metadata{Name: "common", Version: "1.0.0", Type: "library"})
	add(&chart.Metadata{Name: "loud", Version: "1.0.0", AppVersion: strings.Repeat("9", 5000), Description: "a \x1b[2J\u202etxt.exe\u202c b"})
	require.NoError(t, index.WriteFile(filepath.Join(cache, "lab-index.yaml"), 0o600))

	list := func(repository string, params map[string]any) (map[string]any, error) {
		input, err := resource.ValueFromNative(params)
		require.NoError(t, err)
		answer, err := NewHelmAncillary(zap.NewNop().Sugar()).Action(t.Context(), nil, resource.ActionRequest{
			Reference: resource.ResourceReference{Address: resource.ResourceAddress{Type: RepositoryType, ID: repository, Scope: []resource.ScopeEntry{{Dimension: "domain", Value: helmLocalDomain}}}},
			Action:    "list-charts", Input: input,
		})
		if err != nil {
			return nil, err
		}
		data, err := nativeObject(answer.Map["data"])
		require.NoError(t, err)
		return data, nil
	}
	names := func(data map[string]any) (out []string) {
		for _, c := range data["charts"].([]any) {
			out = append(out, c.(map[string]any)["name"].(string)+" "+c.(map[string]any)["version"].(string))
		}
		return out
	}

	all, err := list("lab", map[string]any{})
	require.NoError(t, err)
	require.Len(t, all["charts"], 100)
	require.Equal(t, []any{int64(304), int64(304)}, []any{all["total"], all["matched"]})
	require.NotEmpty(t, all["refreshed"])

	found, err := list("lab", map[string]any{"search": "Postgres"})
	require.NoError(t, err)
	require.Equal(t, []string{"postgresql 18.0.0", "a-pooler 1.0.0"}, names(found), "a name that begins with the search comes first, and a pre-release is no newest version")
	first, second := found["charts"].([]any)[0].(map[string]any), found["charts"].([]any)[1].(map[string]any)
	require.Equal(t, []any{"https://icons.test/p.png", ""}, []any{first["icon"], second["icon"]})
	require.Len(t, []rune(first["description"].(string)), 300)

	found, err = list("lab", map[string]any{"search": "database pool", "limit": 1})
	require.NoError(t, err)
	require.Equal(t, []string{"a-pooler 1.0.0"}, names(found))
	found, err = list("lab", map[string]any{"search": "early"})
	require.NoError(t, err)
	require.Equal(t, []string{"early 0.1.0-alpha"}, names(found))
	require.Empty(t, found["charts"].([]any)[0].(map[string]any)["icon"])

	found, err = list("lab", map[string]any{"search": "loud"})
	require.NoError(t, err)
	loud := found["charts"].([]any)[0].(map[string]any)
	require.Equal(t, "a [2Jtxt.exe b", loud["description"])
	require.LessOrEqual(t, len(loud["appVersion"].(string)), 253)

	for _, repository := range []string{"bare", "registry", "unknown"} {
		_, err = list(repository, map[string]any{})
		require.Equal(t, "NOT_FOUND", resource.ErrorCode(err), repository)
	}
	for _, params := range []map[string]any{{"limit": 257}, {"limit": 0}, {"search": strings.Repeat("a", 101)}} {
		_, err = list("lab", params)
		require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
	}
}
