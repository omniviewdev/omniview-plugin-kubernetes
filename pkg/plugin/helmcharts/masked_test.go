package helmcharts

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

// A part of a path can be a token, so nobody is shown it. The registry is in the catalog all the same, and is asked by
// its whole address.
func TestARegistryWithAMaskedPathIsAskedByItsWholeAddress(t *testing.T) {
	var mu sync.Mutex
	var asked []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.URL.Path)
		mu.Unlock()
		if strings.HasSuffix(r.URL.Path, "/tags/list") {
			_, _ = w.Write([]byte(`{"tags":["1.0.0"]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	const token = "x4k9q2m7"
	l := newLab(t)
	l.source("one", "oci://"+strings.TrimPrefix(server.URL, "http://")+"/"+token+"/charts")

	sources := l.must(searchAction, map[string]any{})["sources"].([]any)
	require.Len(t, sources, 1)
	one := sources[0].(map[string]any)
	id := one["id"].(string)
	require.Regexp(t, `^oci:[0-9.:]+/\*\*\*/charts~[0-9a-f]{12}$`, id)
	require.Equal(t, "one", one["label"], "a registry has the name that the person gave it")

	in := map[string]any{"source": id, "name": "web", "version": "1.0.0"}
	versions := l.must(versionsAction, map[string]any{"source": id, "name": "web"})
	require.Equal(t, []string{"1.0.0"}, column(versions["versions"], "version"))
	_, err := l.ask(readAction, in)
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	mu.Lock()
	seen := slices.Clone(asked)
	mu.Unlock()
	require.Contains(t, seen, "/v2/"+token+"/charts/web/tags/list")
	require.Contains(t, seen, "/v2/"+token+"/charts/web/manifests/1.0.0")
	for _, path := range seen {
		require.NotContains(t, path, "***")
	}
	for _, told := range []any{sources, versions, err} {
		require.NotContains(t, fmt.Sprint(told), token)
	}

	// An id that no source has leads nowhere.
	in["source"] = id[:len(id)-12] + "000000000000"
	_, err = l.ask(readAction, in)
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	mu.Lock()
	defer mu.Unlock()
	require.Equal(t, seen, asked)
}
