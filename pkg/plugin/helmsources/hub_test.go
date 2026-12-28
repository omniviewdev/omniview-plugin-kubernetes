package helmsources

import (
	"context"
	"maps"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

// hubWorld answers an index at every address. chosen are the addresses that the client was told a person chose.
func hubWorld(t *testing.T) (w *world, chosen *[]string) {
	w, chosen = newWorld(t), new([]string)
	require.NoError(t, os.Remove(filepath.Join(w.own, hubStoreName)))
	server := repository(t, false)
	to, err := neturl.Parse(server.URL)
	require.NoError(t, err)
	var mu sync.Mutex
	w.m.options.Client = func(_ *repo.Entry, by *neturl.URL) (*http.Client, error) {
		mu.Lock()
		*chosen = append(*chosen, by.String())
		mu.Unlock()
		return &http.Client{Transport: steered{to}}, nil
	}
	return w, chosen
}

// steered asks the server of the test instead of any other.
type steered struct{ to *neturl.URL }

func (s steered) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	if strings.HasPrefix(r.URL.Path, "/v2") { // A registry that has only public charts for whoever has no login.
		return &http.Response{StatusCode: http.StatusUnauthorized, Header: http.Header{}, Body: http.NoBody, Request: r}, nil
	}
	r.URL.Scheme, r.URL.Host, r.URL.Path = s.to.Scheme, s.to.Host, "/"+filepath.Base(r.URL.Path)
	return http.DefaultTransport.RoundTrip(r)
}

func TestAKeptSourceIsNotInHelmsFile(t *testing.T) {
	w, chosen := hubWorld(t)
	const before = "# mine\nrepositories:\n- {name: good, url: 'https://a.example.com'}\n"
	w.repositories(before)
	id, err := w.m.Keep("good", "https://charts.good.test/", "web")
	require.NoError(t, err)
	require.Regexp(t, `^repo:good-2~hub[0-9a-f]{12}$`, id, "another source has the name")
	require.Empty(t, *chosen, "to keep one asks nobody")
	require.Equal(t, before, w.read(cli.New().RepositoryConfig))
	facts := w.sources()[id]
	require.Equal(t, []any{"good-2", "omniview", "never"}, []any{facts["name"], facts["keptIn"], facts["state"]})
	again, err := w.m.Keep("good", "https://charts.good.test", "web")
	require.NoError(t, err)
	require.Equal(t, id, again)
	_, err = w.m.Refresh(t.Context(), id)
	require.NoError(t, err)
	facts = w.sources()[id]
	require.Equal(t, []any{"ok", int64(2)}, []any{facts["state"], facts["charts"]})
	for _, address := range []string{"http://charts.good.test", "file:///etc", "https://me:pw@charts.good.test", "https://charts.good.test?x=1"} {
		_, err := w.m.Keep("bad", address, "web")
		require.Error(t, err, address)
	}
	_, err = w.try(id, checkAction, map[string]any{"username": user, "password": secret})
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))

	next := w.do(id, editAction, map[string]any{"revision": facts["revision"], "name": "better"})["id"].(string)
	require.Equal(t, "better", w.sources()[next]["name"])
	require.Equal(t, "ok", w.sources()[next]["state"], "its index goes with the name")
	w.do(next, removeAction, map[string]any{"name": "better"})
	require.Equal(t, []string{"hub", "repo:good"}, slices.Sorted(maps.Keys(w.sources())))
	files, err := filepath.Glob(filepath.Join(cli.New().RepositoryCache, "*good*"))
	require.NoError(t, err)
	require.Empty(t, files)
	require.Equal(t, before, w.read(cli.New().RepositoryConfig))
}

// What Artifact Hub named stays a stranger's address, whatever is done with the source later. Only a person makes it another.
func TestTheOriginOfAnAddressIsKept(t *testing.T) {
	w, chosen := hubWorld(t)
	for _, address := range []string{"https://charts.good.test", "oci://ghcr.test/org"} {
		id, err := w.m.Keep("good", address, "web")
		require.NoError(t, err)
		*chosen = nil
		w.m = New(w.m.options) // The application was started again.
		_, err = w.m.Refresh(t.Context(), id)
		require.NoError(t, err)
		w.do(id, testAction, nil)
		require.Equal(t, []string{"", ""}, *chosen, address)
	}
	require.True(t, w.m.Access("oci://ghcr.test/org/web").Stranger)
	w.do("", addAction, map[string]any{"address": "oci://typed.test/org", "name": "typed", "untested": true})
	require.False(t, w.m.Access("oci://typed.test/org/web").Stranger)

	own := w.m.Own(nil)
	require.Len(t, own, 1)
	require.True(t, w.m.Stranger(own[0]))
	id := IDOf(own[0])
	*chosen = nil
	next := w.do(id, editAction, map[string]any{"revision": w.sources()[id]["revision"], "address": "https://inside.corp.test"})["id"].(string)
	_, err := w.m.Refresh(t.Context(), next)
	require.NoError(t, err)
	require.Equal(t, []string{"https://inside.corp.test"}, *chosen, "a person typed this one")
}

// The Helm client can add a repository of the same name, or of the same address, later.
func TestAKeptSourceIsNeverMixedWithOneOfHelm(t *testing.T) {
	w, _ := hubWorld(t)
	id, err := w.m.Keep("good", "https://charts.good.test", "web")
	require.NoError(t, err)
	_, err = w.m.Refresh(t.Context(), id)
	require.NoError(t, err)
	w.repositories("repositories:\n- {name: good, url: 'https://other.test'}\n")
	list := w.sources()
	require.Equal(t, []any{"https://other.test", "never"}, []any{list["repo:good"]["address"], list["repo:good"]["state"]}, "it has not the index of the other")
	require.Equal(t, []any{"https://charts.good.test", "ok"}, []any{list[id]["address"], list[id]["state"]})
	w.do("repo:good", removeAction, nil)
	require.Equal(t, "ok", w.sources()[id]["state"])

	w.repositories("repositories:\n- {name: other, url: 'https://charts.good.test/'}\n")
	require.Equal(t, []string{"hub", "repo:other"}, slices.Sorted(maps.Keys(w.sources())), "one address is one source")
}

func TestArtifactHubIsListedUntilItIsRemoved(t *testing.T) {
	w, chosen := hubWorld(t)
	hub := w.sources()["hub"]
	require.Equal(t, []any{"hub", "Artifact Hub", hubAddress, "omniview", "never"}, []any{hub["kind"], hub["name"], hub["address"], hub["keptIn"], hub["state"]})
	for _, action := range []string{testAction, editAction, checkAction, logoutAction} {
		_, err := w.try("hub", action, map[string]any{"username": "u", "password": "p", "revision": "x"})
		require.Error(t, err, action)
	}
	w.do("", refreshAction, map[string]any{})
	require.Empty(t, *chosen, "a refresh of all asks it nothing")
	names := func() string {
		out := []string{}
		for _, one := range w.do("", suggestionsAction, map[string]any{})["suggestions"].([]any) {
			out = append(out, one.(map[string]any)["name"].(string))
		}
		return strings.Join(out, " ")
	}
	require.NotContains(t, names(), "Artifact Hub")

	w.do("hub", removeAction, nil)
	require.False(t, w.m.Hub())
	require.Empty(t, w.sources())
	require.Contains(t, names(), "Artifact Hub")
	for _, typed := range []string{hubHost, hubAddress + "/"} {
		found := w.do("", probeAction, map[string]any{"address": typed})
		require.Equal(t, []any{"hub", "", ""}, []any{found["kind"], found["cause"], found["exists"]})
	}
	w.do("", addAction, map[string]any{"address": hubAddress, "name": "Artifact Hub"})
	require.True(t, w.m.Hub())
	require.Empty(t, *chosen)

	// Nobody can say whether it was removed, so it is not asked.
	require.NoError(t, os.WriteFile(filepath.Join(w.own, hubStoreName), []byte("{"), 0o600))
	require.False(t, w.m.Hub())
}

// Which addresses Artifact Hub named is in that file. Without it every one that no person listed can be such a one.
func TestWithoutItsFileNoAddressIsTrusted(t *testing.T) {
	w, _ := hubWorld(t)
	_, err := w.m.Keep("org", "oci://ghcr.test/org", "web")
	require.NoError(t, err)
	w.write(filepath.Join(w.own, storeName), `{"version":1,"registries":[{"name":"typed","address":"oci://typed.test/org"}],"checks":{}}`)
	w.write(filepath.Join(w.own, hubStoreName), "{")
	require.True(t, w.m.Access("oci://ghcr.test/org/web").Stranger)
	require.False(t, w.m.Access("oci://typed.test/org/web").Stranger)
	require.True(t, w.m.Access("oci://typed.test/org/web").Login)
	registries, whole := w.m.Registries()
	require.False(t, whole)
	require.Equal(t, []Registry{{"oci:typed.test/org", "typed", "oci://typed.test/org", ""}}, registries)
}

// A registry does not say what it has. So a refresh asks for the versions of each chart that was installed from it.
func TestARegistryIsAskedForTheChartsThatWereKept(t *testing.T) {
	w, _ := hubWorld(t)
	listed := []string{}
	var mu sync.Mutex
	w.m.options.Listed = func(_ context.Context, reference string) {
		mu.Lock()
		defer mu.Unlock()
		listed = append(listed, reference)
	}
	for _, chart := range []string{"web", "db", "web"} {
		id, err := w.m.Keep("org-"+chart, "oci://ghcr.test/org", chart)
		require.NoError(t, err)
		require.Equal(t, "oci:ghcr.test/org", id)
	}
	_, err := w.m.Keep("good", "https://charts.good.test", "web")
	require.NoError(t, err)
	_, err = w.m.refreshAll(t.Context(), nil)
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"oci://ghcr.test/org/web", "oci://ghcr.test/org/db"}, listed)
	require.Equal(t, "org", w.sources()["oci:ghcr.test/org"]["name"])
	require.False(t, w.m.Access("oci://ghcr.test/org/web").Login, "what Artifact Hub lists is public")
	require.True(t, w.m.Access("oci://ghcr.test/org/private").Login, "a chart that a person names beside it keeps the login")
	require.False(t, w.m.Access("oci://ghcr.test/org/private").Stranger)
}

// A version of the plugin that knows nothing of Artifact Hub writes the list as it knows it.
func TestAnOlderPluginForgetsNothing(t *testing.T) {
	w, _ := hubWorld(t)
	id, err := w.m.Keep("good", "https://charts.good.test", "web")
	require.NoError(t, err)
	registry, err := w.m.Keep("org", "oci://ghcr.test/org", "web")
	require.NoError(t, err)
	w.do("hub", removeAction, nil)
	w.write(filepath.Join(w.own, storeName), `{"version":1,"registries":[],"checks":{}}`)
	require.False(t, w.m.Hub())
	require.Equal(t, []string{registry, id}, slices.Sorted(maps.Keys(w.sources())))
	require.True(t, w.m.Access("oci://ghcr.test/org/web").Stranger)
	require.NotContains(t, w.read(filepath.Join(w.own, storeName)), "good")
}
