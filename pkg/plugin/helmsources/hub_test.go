package helmsources

import (
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
)

// hubWorld answers an index at every address. chosen are the addresses that the client was told a person chose.
func hubWorld(t *testing.T) (w *world, chosen *[]string) {
	w, chosen = newWorld(t), new([]string)
	require.NoError(t, os.Remove(filepath.Join(w.own, storeName)))
	server := repository(t, false)
	to, err := neturl.Parse(server.URL)
	require.NoError(t, err)
	w.m.options.Client = func(_ *repo.Entry, by *neturl.URL) (*http.Client, error) {
		*chosen = append(*chosen, by.String())
		return &http.Client{Transport: steered{to}}, nil
	}
	return w, chosen
}

// steered asks the server of the test instead of any other.
type steered struct{ to *neturl.URL }

func (s steered) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.URL.Scheme, r.URL.Host, r.URL.Path = s.to.Scheme, s.to.Host, "/"+filepath.Base(r.URL.Path)
	return http.DefaultTransport.RoundTrip(r)
}

func TestAKeptSourceIsNotInHelmsFile(t *testing.T) {
	w, chosen := hubWorld(t)
	const before = "# mine\nrepositories:\n- {name: good, url: 'https://a.example.com'}\n"
	w.repositories(before)
	id, mark, err := w.m.Keep(t.Context(), "good", "https://charts.good.test/")
	require.NoError(t, err)
	require.Equal(t, []string{"repo:good-2", AddressMark("https://charts.good.test")}, []string{id, mark}, "another source has the name")
	require.Equal(t, []string{""}, *chosen, "no person chose the address")
	require.Equal(t, before, w.read(cli.New().RepositoryConfig))
	require.Contains(t, w.read(filepath.Join(w.own, storeName)), "https://charts.good.test")
	facts := w.sources()["repo:good-2"]
	require.Equal(t, []any{"omniview", "ok", int64(2)}, []any{facts["keptIn"], facts["state"], facts["charts"]})

	again, _, err := w.m.Keep(t.Context(), "good", "https://charts.good.test")
	require.NoError(t, err)
	require.Equal(t, id, again)
	require.Len(t, *chosen, 1, "it is there already")

	id, _, err = w.m.Keep(t.Context(), "team", "oci://ghcr.test/org")
	require.NoError(t, err)
	require.Equal(t, "oci:ghcr.test/org", id)
	for _, address := range []string{"http://charts.good.test", "file:///etc", "https://me:pw@charts.good.test", "https://charts.good.test?x=1"} {
		_, _, err := w.m.Keep(t.Context(), "bad", address)
		require.Error(t, err, address)
	}
	_, err = w.try("repo:good-2", checkAction, map[string]any{"username": user, "password": secret})
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))

	next := w.do("repo:good-2", editAction, map[string]any{"revision": facts["revision"], "name": "better"})
	require.Equal(t, "repo:better", next["id"])
	require.FileExists(t, filepath.Join(cli.New().RepositoryCache, "better-index.yaml"))
	require.Contains(t, w.sources(), "repo:better")
	w.do("repo:better", removeAction, nil)
	require.NotContains(t, w.sources(), "repo:better")
	require.NoFileExists(t, filepath.Join(cli.New().RepositoryCache, "better-index.yaml"))
	require.Equal(t, before, w.read(cli.New().RepositoryConfig))
}

// The Helm client can add the same repository later. Then it is one source, and it is that of Helm.
func TestARepositoryInBothListsIsOne(t *testing.T) {
	w, _ := hubWorld(t)
	_, _, err := w.m.Keep(t.Context(), "good", "https://charts.good.test")
	require.NoError(t, err)
	w.repositories("repositories:\n- {name: other, url: 'https://charts.good.test/'}\n")
	list, _, err := w.m.all()
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Equal(t, "repo:other", list[0].id)
	require.Empty(t, w.m.Own([]*repo.Entry{{Name: "other", URL: "https://charts.good.test/"}}))
	require.Len(t, w.m.Own(nil), 1)
}

func TestAnAddressWithoutAnIndexIsNotKept(t *testing.T) {
	w := newWorld(t)
	server := repository(t, true)
	w.m.options.Client = func(*repo.Entry, *neturl.URL) (*http.Client, error) {
		to, _ := neturl.Parse(server.URL)
		return &http.Client{Transport: steered{to}}, nil
	}
	_, _, err := w.m.Keep(t.Context(), "good", "https://charts.good.test")
	require.Equal(t, "UNAUTHORIZED", resource.ErrorCode(err))
	require.Empty(t, w.sources())
}

func TestArtifactHubIsListedUntilItIsRemoved(t *testing.T) {
	w, chosen := hubWorld(t)
	hub := w.sources()["hub"]
	require.Equal(t, []any{"hub", "Artifact Hub", "https://artifacthub.io", "omniview", "never"}, []any{hub["kind"], hub["name"], hub["address"], hub["keptIn"], hub["state"]})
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
	for _, typed := range []string{"artifacthub.io", "https://artifacthub.io/"} {
		found := w.do("", probeAction, map[string]any{"address": typed})
		require.Equal(t, []any{"hub", "", ""}, []any{found["kind"], found["cause"], found["exists"]})
	}
	w.do("", addAction, map[string]any{"address": "https://artifacthub.io", "name": "Artifact Hub"})
	require.True(t, w.m.Hub())
	require.Empty(t, *chosen)

	// Nobody can say whether it was removed, so it is not asked.
	require.NoError(t, os.WriteFile(filepath.Join(w.own, storeName), []byte("{"), 0o600))
	require.False(t, w.m.Hub())
}
