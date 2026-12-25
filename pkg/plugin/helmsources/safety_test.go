package helmsources

import (
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// everywhere sends every name to one server, as a name server of the network can.
func (w *world) everywhere(server *httptest.Server) {
	at := strings.TrimPrefix(server.URL, "http://")
	w.m.options.Client = func(*repo.Entry, *neturl.URL) (*http.Client, error) {
		return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "tcp", at)
		}}}, nil
	}
}

var encoded = base64.StdEncoding.EncodeToString([]byte(user + ":" + secret))

func (w *world) storedLogin(host string) {
	w.write(cli.New().RegistryConfig, `{"auths":{"`+host+`":{"auth":"`+encoded+`"}}}`)
}

func TestTheMarkOfAnAddress(t *testing.T) {
	mark := AddressMark("https://charts.example.com/ghp_0123456789abcdefghijABCDEFGHIJ012345/charts")
	require.Equal(t, mark, AddressMark("https://bob:hunter2@charts.example.com/ghp_0123456789abcdefghijABCDEFGHIJ012345/charts?key=1"))
	require.NotEqual(t, mark, AddressMark("https://charts.example.com/ghp_0123456789abcdefghijABCDEFGHIJ999999/charts"), "both are shown masked")
}

func TestAStoredLoginOfARegistryIsNotSentInTheClear(t *testing.T) {
	const address, id = "oci://registry.example.com/team", "oci:registry.example.com/team"
	for name, act := range map[string]func(*world) string{
		"probe": func(w *world) string {
			return w.do("", probeAction, map[string]any{"address": address, "plainHttp": true})["cause"].(string)
		},
		"add": func(w *world) string {
			_, err := w.try("", addAction, map[string]any{"address": address, "name": "team", "plainHttp": true})
			require.Error(t, err)
			return causePlain
		},
		"edit": func(w *world) string {
			w.do("", addAction, map[string]any{"address": address, "name": "team", "untested": true})
			w.do(id, editAction, map[string]any{"revision": w.sources()[id]["revision"], "plainHttp": true})
			return w.do(id, testAction, nil)["cause"].(string)
		},
		"login in the entry": func(w *world) string {
			w.repositories(fmt.Sprintf("repositories:\n- {name: team, url: '%s', username: %q, password: %q}\n", address, user, secret))
			require.NoError(t, w.m.store.change(func(held *stored) error {
				held.Registries = []ownRegistry{{Name: "team", Address: address, PlainHTTP: true}}
				return nil
			}))
			return w.do(id, testAction, nil)["cause"].(string)
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			var got atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "" {
					got.Add(1)
				}
				w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
				w.Header().Set("WWW-Authenticate", `Basic realm="x"`)
				w.WriteHeader(http.StatusUnauthorized)
			}))
			defer server.Close()
			w.everywhere(server)
			w.storedLogin("registry.example.com")
			require.Equal(t, causePlain, act(w))
			require.Zero(t, got.Load())
		})
	}
}

func TestASmallIndexTakesLittleMemory(t *testing.T) {
	w := newWorld(t)
	var out strings.Builder
	out.WriteString("apiVersion: v1\nannotations:\n  a: &a " + strings.Repeat("x", 256<<10) + "\n")
	for i := range 2000 {
		fmt.Fprintf(&out, "  k%d: *a\n", i)
	}
	out.WriteString("entries: {}\n")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(out.String())) }))
	defer server.Close()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	require.Contains(t, []string{causeTooLarge, ""}, w.do("", probeAction, map[string]any{"address": server.URL})["cause"])
	runtime.ReadMemStats(&after)
	require.Less(t, (after.TotalAlloc-before.TotalAlloc)>>20, uint64(64))
}

func TestAnIndexOfManyEmptyVersionsIsRefused(t *testing.T) {
	w := newWorld(t)
	path := filepath.Join(w.home, "index.yaml")
	w.write(path, "apiVersion: v1\nentries:\n  a:\n"+strings.Repeat("  - {}\n", 100_001))
	_, err := w.m.readIndex(t.Context(), path)
	require.ErrorIs(t, err, errTooLarge)
}

func TestATokenInThePathIsShownToNobody(t *testing.T) {
	const token = "tok3n-9931"
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'https://dl.example.com/" + token + "/team/helm/charts/'}\n- {name: b, url: 'oci://dl.example.com/" + token + "/team'}\n")
	list := w.sources()
	require.Len(t, list, 2)
	require.NotContains(t, fmt.Sprint(list), token)
	require.Equal(t, "https://dl.example.com/***/team/helm/charts/", list["repo:a"]["address"])
	require.NotContains(t, fmt.Sprint(w.m.Registries()), token)
	_, plain := w.try("repo:a", editAction, map[string]any{"revision": list["repo:a"]["revision"], "address": "https://dl.example.com/***/other"})
	require.ErrorContains(t, plain, "whole address")

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+token+"/index.yaml" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(index))
	}))
	defer server.Close()
	found := w.do("", probeAction, map[string]any{"address": server.URL + "/" + token})
	require.Equal(t, "", found["cause"])
	require.Equal(t, server.URL+"/***", found["address"])
	require.Equal(t, server.URL+"/"+token, found["clear"], "for the person alone")
	// The page gives back what it was shown, with a word for the rest.
	w.do("", addAction, map[string]any{"address": found["address"], "place": found["place"], "name": "c"})
	require.Contains(t, w.read(cli.New().RepositoryConfig), server.URL+"/"+token)
	_, err := w.try("", addAction, map[string]any{"address": found["address"], "name": "d"})
	require.Error(t, err)
}

func TestWhatCanBeATokenIsMasked(t *testing.T) {
	const host = "https://a.example.com/"
	for _, one := range []string{"tok3n-9931", "aB3dE6gH9jK2", "550e8400-e29b-41d4-a716-446655440000", "kYmfJrHvYdKSPNsk", "qwmzkrtpyxvnbdgh", "deadbeefcafebabefeedfacedeadbeef", "9f86d081884c7d659a2feaa0c55ad015", "Zm9vYmFyYmF6cXV4", "s.AbCdEfGhIjKlMn", "p4ssw0rd"} {
		require.Equal(t, host+"***/charts", PublicAddress(host+one+"/charts"), one)
		require.Equal(t, host+one+"/charts", personAddress(host+one+"/charts"), one)
	}
	for _, one := range []string{"token/hunter", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "glpat-xxxxxxxxxxxxxxxxxxxx", "AUTH/stable"} {
		require.NotContains(t, personAddress(host+one+"/charts"), one)
		require.NotContains(t, PublicAddress(host+one+"/charts"), one)
		place, _ := readAddress(host + one + "/charts")
		require.NotContains(t, []string{"hunter", "stable"}, proposedName(place))
	}
	for _, one := range []string{
		"helm-charts", "bitnami", "k8s-at-home", "kubernetes-sigs", "v1beta1", "release-2024", "12345", "stable", "libs-release-local", "prometheus-community", "oauth2k8s", "team1env2", "region1zone2",
		"HelmChartsRepository", "EnterpriseHelmReleases", "artifactory/api/helm/team", "repository/helm-hosted", "ingress-nginx", "api/v4/projects/4711/packages/helm/stable", "eks-charts", "bitnamicharts",
	} {
		require.Equal(t, host+one, PublicAddress(host+one), one)
	}
}

func TestAnAddressThatOnlyCanHaveATokenIsForThePerson(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'https://a.example.com/xk7q9zt/charts'}\n- {name: b, url: 'https://a.example.com/token/hunter/charts'}\n")
	a := w.sources()["repo:a"]
	require.Equal(t, "https://a.example.com/***/charts", a["address"])
	require.Equal(t, true, a["masked"])
	require.Equal(t, map[string]any{"repo:a": "https://a.example.com/xk7q9zt/charts"}, w.do("", addressesAction, nil)["addresses"])
	// An edit is recorded, so it gets the masked address and a word.
	next := w.do("", addressAction, map[string]any{"address": "https://a.example.com/xk7q9zt/other"})
	require.Equal(t, "https://a.example.com/***/other", next["address"])
	w.do("repo:a", editAction, map[string]any{"revision": a["revision"], "address": next["address"], "place": next["place"]})
	require.Contains(t, w.read(cli.New().RepositoryConfig), "https://a.example.com/xk7q9zt/other")
}

func TestAWordHoldsForTheConnectionThatWasTried(t *testing.T) {
	for name, change := range map[string]func(*world) string{
		"another connection": func(w *world) string {
			w.do("repo:a", editAction, map[string]any{"revision": w.sources()["repo:a"]["revision"], "insecure": true})
			return "repo:a"
		},
		"another source": func(*world) string { return "repo:b" },
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			server := repository(t, true)
			w.repositories("repositories:\n- {name: a, url: '" + server.URL + "'}\n- {name: b, url: '" + server.URL + "'}\n")
			checked := w.do("repo:a", checkAction, map[string]any{"username": user, "password": secret})
			_, err := w.try(change(w), loginAction, map[string]any{"check": checked["check"], "address": server.URL, "store": checked["store"]})
			require.Equal(t, "CONFLICT", resource.ErrorCode(err))
			w.quiet(w.read(cli.New().RepositoryConfig))
		})
	}
}

func TestAServerThatAsksForNoLoginTriedNone(t *testing.T) {
	w := newWorld(t)
	for address, server := range map[string]*httptest.Server{"": repository(t, false), "oci": registryServer(t, false)} {
		at := server.URL
		if address == "oci" {
			at = ociOf(server)
		}
		found := w.do("", probeAction, map[string]any{"address": at, "username": user, "password": secret})
		require.Equal(t, "", found["cause"])
		require.Equal(t, true, found["open"])
		require.NotContains(t, found, "check")
		id := w.do("", addAction, map[string]any{"address": at, "name": "a" + address})["id"].(string)
		tried := w.do(id, checkAction, map[string]any{"username": user, "password": secret})
		require.Equal(t, causeOpen, tried["cause"])
		require.NotContains(t, tried, "check")
	}
}

func TestAForgottenLoginIsGone(t *testing.T) {
	w := newWorld(t)
	server := repository(t, true)
	w.repositories("repositories:\n- {name: a, url: '" + server.URL + "'}\n")
	checked := w.do("repo:a", checkAction, map[string]any{"username": user, "password": secret})
	w.do("", forgetAction, map[string]any{"check": checked["check"]})
	require.Empty(t, w.m.tried.held)
}

func TestAStoredLoginIsNotLedElsewhere(t *testing.T) {
	w := newWorld(t)
	w.repositories(fmt.Sprintf("repositories:\n- {name: a, url: 'https://a.example.com/one', username: %q, password: %q}\n", user, secret))
	for field, input := range map[string]map[string]any{"path": {"address": "https://a.example.com/two"}, "scheme": {"address": "http://a.example.com/one"}, "hosts": {"allHosts": true}} {
		input["revision"] = w.sources()["repo:a"]["revision"]
		_, err := w.try("repo:a", editAction, input)
		require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err), field)
	}
}

func TestARemovalDeletesOnlyTheLoginThatOmniviewStored(t *testing.T) {
	type place struct {
		w        *world
		host, id string
	}
	for name, one := range map[string]struct {
		before, after func(place)
		kept          bool
	}{
		"stored here":   {},
		"helm wrote it": {before: func(p place) { p.w.storedLogin(p.host) }, kept: true},
		"helm wrote over it": {after: func(p place) {
			p.w.write(cli.New().RegistryConfig, `{"auths":{"`+p.host+`":{"auth":"b3RoZXI6b3RoZXI="}}}`)
		}, kept: true},
		"in a helper": {before: func(p place) {
			p.w.helperProgram("vault")
			p.w.write(cli.New().RegistryConfig, `{"credsStore":"vault"}`)
			p.w.write(dockerFile(), `{"credsStore":"vault"}`)
		}, kept: true},
		"in a helper that Docker does not name": {before: func(p place) {
			p.w.helperProgram("vault")
			p.w.write(cli.New().RegistryConfig, `{"credsStore":"vault"}`)
		}, kept: true},
		"another source uses it": {after: func(p place) {
			p.w.do("", addAction, map[string]any{"address": "oci://" + p.host + "/other", "name": "other", "untested": true})
		}, kept: true},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			host := strings.TrimPrefix(registryServer(t, true).URL, "http://")
			p := place{w, host, "oci:" + host + "/team"}
			if one.before != nil {
				one.before(p)
			}
			w.do("", addAction, map[string]any{"address": "oci://" + host + "/team", "name": "team", "untested": true})
			if name != "helm wrote it" {
				checked := w.do(p.id, checkAction, map[string]any{"username": user, "password": secret})
				w.do(p.id, loginAction, map[string]any{"check": checked["check"], "address": checked["address"], "store": checked["store"]})
			}
			if one.after != nil {
				one.after(p)
			}
			login, _ := w.sources()[p.id]["login"].(map[string]any)
			require.Equal(t, name == "in a helper", login["docker"])
			require.Equal(t, one.kept, w.do(p.id, removeAction, nil)["loginKept"])
			found, err := loginFor(t.Context(), host)
			require.NoError(t, err)
			require.Equal(t, one.kept, found.Password != "")
			w.quiet(w.read(filepath.Join(w.own, storeName)))
		})
	}
}

func TestOneFileOfLoginsForHelmAndDocker(t *testing.T) {
	for _, linked := range []bool{false, true} {
		w := newWorld(t)
		w.write(dockerFile(), `{"auths":{}}`)
		if linked {
			path := cli.New().RegistryConfig
			require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
			require.NoError(t, os.Symlink(dockerFile(), path))
		} else {
			t.Setenv("HELM_REGISTRY_CONFIG", dockerFile())
		}
		host := strings.TrimPrefix(registryServer(t, true).URL, "http://")
		id := "oci:" + host + "/team"
		add := func() {
			w.do("", addAction, map[string]any{"address": "oci://" + host + "/team", "name": "team", "untested": true})
		}
		add()
		checked := w.do(id, checkAction, map[string]any{"username": user, "password": secret})
		w.do(id, loginAction, map[string]any{"check": checked["check"], "address": checked["address"], "store": checked["store"]})
		login, _ := w.sources()[id]["login"].(map[string]any)
		require.Equal(t, true, login["docker"])
		require.Equal(t, true, w.do(id, removeAction, nil)["loginKept"])
		require.Contains(t, w.read(dockerFile()), encoded)
		add()
		w.do(id, logoutAction, nil)
		require.NotContains(t, w.read(dockerFile()), encoded)
	}
}

func TestARelativeCacheOfHelm(t *testing.T) {
	w := newWorld(t)
	t.Chdir(w.home)
	t.Setenv("HELM_REPOSITORY_CACHE", "cache")
	require.Equal(t, "", w.do("", probeAction, map[string]any{"address": repository(t, false).URL})["cause"])
}

func TestAServerWithALoginPage(t *testing.T) {
	w := newWorld(t)
	basic := true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/login":
			_, _ = w.Write([]byte("<!DOCTYPE html><title>Sign in</title>"))
		case !basic || !signedIn(r):
			http.Redirect(w, r, "/login", http.StatusFound)
		default:
			_, _ = w.Write([]byte(index))
		}
	}))
	defer server.Close()
	at := map[string]any{"address": server.URL + "/charts"}
	require.Equal(t, causeBrowser, w.do("", probeAction, at)["cause"])
	at["username"], at["password"] = user, secret
	found := w.do("", probeAction, at)
	require.Equal(t, "", found["cause"])
	require.NotEmpty(t, found["check"])
	basic = false
	found = w.do("", probeAction, at)
	require.Equal(t, causeBrowser, found["cause"])
	require.NotContains(t, found, "check")
}

func TestTheAddressToAskAbout(t *testing.T) {
	for _, one := range [][3]string{
		{"https://a.test/artifactory/api/helm/team", "https://a.test/artifactory/team/sub/web-1.tgz", "https://a.test/artifactory/team"},
		{"https://a.test/artifactory/api/helm/team/", "https://a.test/artifactory/other/web-1.tgz", "https://a.test/artifactory/other"},
		{"https://a.test/repository/helm/", "https://a.test/repository/blobs/web-1.tgz", "https://a.test/repository/blobs"},
		{"https://a.test/charts", "https://b.test/files/web-1.tgz", "https://b.test/files"},
	} {
		home, _ := neturl.Parse(one[0])
		from, _ := neturl.Parse(one[1])
		require.Equal(t, one[2], aroundPackage(home, from))
	}
}

func TestALinkToNothingStaysOne(t *testing.T) {
	w := newWorld(t)
	path := cli.New().RepositoryConfig
	require.NoError(t, os.Symlink(filepath.Join("..", "dotfiles.yaml"), path))
	w.do("", addAction, map[string]any{"address": "https://a.example.com", "name": "a", "untested": true})
	info, err := os.Lstat(path)
	require.NoError(t, err)
	require.NotZero(t, info.Mode()&os.ModeSymlink)
	require.Contains(t, w.read(filepath.Join(w.home, "dotfiles.yaml")), "a.example.com")
}

func TestWhatAKilledProcessLeftIsDeleted(t *testing.T) {
	w := newWorld(t)
	old := time.Now().Add(-time.Hour)
	folder, logins := filepath.Dir(cli.New().RepositoryConfig), filepath.Dir(cli.New().RegistryConfig)
	w.write(filepath.Join(folder, ".repositories.yaml-123"), secret)
	w.write(filepath.Join(folder, ".repositories.yaml-mine"), "a copy of the person")
	w.write(filepath.Join(logins, ".config.json-123"), secret)
	w.write(filepath.Join(logins, ".config.json-456"), secret)
	require.NoError(t, os.Chtimes(filepath.Join(logins, ".config.json-123"), old, old))
	w.do("", addAction, map[string]any{"address": "https://a.example.com", "name": "a", "untested": true})
	require.NoError(t, storeLogin(t.Context(), "a.example.com", user, secret, ""))
	require.NoFileExists(t, filepath.Join(folder, ".repositories.yaml-123"))
	require.FileExists(t, filepath.Join(folder, ".repositories.yaml-mine"))
	require.NoFileExists(t, filepath.Join(logins, ".config.json-123"))
	require.FileExists(t, filepath.Join(logins, ".config.json-456"), "without a lock it can be that of another process at work")
}

func TestControlCharactersInANameAreNotWritten(t *testing.T) {
	w := newWorld(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("apiVersion: v1\nentries:\n  \"\\e]52;c;cHduZWQ=\\a\": []\n  web: []\n"))
	}))
	defer server.Close()
	w.do("", addAction, map[string]any{"address": server.URL, "name": "a"})
	files, _ := cacheFiles("a")
	require.Equal(t, "web\n", w.read(files.charts))
}

func TestVerificationStaysOnWhileThereIsALogin(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'https://a.example.com', username: u, password: p4ss}\n- {name: b, url: 'https://b.example.com'}\n- {name: c, url: 'https://c.example.com', username: u, password: p4ss, insecure_skip_tls_verify: true}\n")
	edit := func(id string, insecure bool) error {
		_, err := w.try(id, editAction, map[string]any{"revision": w.sources()[id]["revision"], "insecure": insecure})
		return err
	}
	require.ErrorContains(t, edit("repo:a", true), "Log out before you turn verification off.")
	require.NotContains(t, strings.Split(w.read(cli.New().RepositoryConfig), "name: b")[0], "insecure_skip_tls_verify: true")
	require.NoError(t, edit("repo:b", true))
	require.NoError(t, edit("repo:c", true), "it was off before")
	require.NoError(t, edit("repo:c", false))
}
