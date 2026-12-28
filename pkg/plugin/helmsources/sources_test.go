package helmsources

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"maps"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
	"oras.land/oras-go/v2/registry/remote/auth"
)

// These are in no answer, no error, no question and no file of the plugin.
const (
	user   = "reader-7731"
	secret = "s3cr3t/+=:#\"' 7731"
)

const index = "apiVersion: v1\nentries:\n  web:\n  - {name: web, version: 1.0.0, urls: [web-1.0.0.tgz]}\n  db:\n  - {name: db, version: 2.0.0, urls: [db-2.0.0.tgz]}\n"

type world struct {
	t      *testing.T
	home   string
	own    string
	m      *Manager
	helper string // What the fake helper keeps.
}

// newWorld is a home of its own. No file and no keychain of the person is in reach: PATH has only the fake helper.
func newWorld(t *testing.T) *world {
	t.Helper()
	home := t.TempDir()
	w := &world{t: t, home: home, own: filepath.Join(home, "own"), helper: filepath.Join(home, "keychain")}
	for _, folder := range []string{"own", "bin", "config", "keychain", "docker", "cache"} {
		require.NoError(t, os.Mkdir(filepath.Join(home, folder), 0o700))
	}
	for name, value := range map[string]string{
		"HOME": home, "PATH": filepath.Join(home, "bin"), "DOCKER_CONFIG": filepath.Join(home, "docker"), "HELM_REPOSITORY_CONFIG": filepath.Join(home, "config", "repositories.yaml"),
		"HELM_REPOSITORY_CACHE": filepath.Join(home, "cache"), "HELM_REGISTRY_CONFIG": filepath.Join(home, "config", "registry", "config.json"),
	} {
		t.Setenv(name, value)
	}
	w.write(filepath.Join(w.own, hubStoreName), `{"version":1,"removed":true}`) // hub_test.go has it.
	w.m = New(Options{Client: func(*repo.Entry, *neturl.URL) (*http.Client, error) {
		return &http.Client{Transport: &http.Transport{}}, nil
	}, MaxIndex: 1 << 20, Store: func() (*os.Root, error) { return os.OpenRoot(w.own) }})
	return w
}

func (w *world) helperProgram(name string) {
	script := "#!/bin/sh\necho \"$1\" >> \"" + w.home + "/asked\"\n[ \"$1\" = list ] || read -r line || true\ncase \"$1\" in\n" +
		"list) sep=; printf '{'; for f in \"" + w.helper + "\"/*; do [ -f \"$f\" ] || continue; printf '%s' \"$sep\"; /usr/bin/sed 's/.*\"ServerURL\":\"\\([^\"]*\\)\".*\"Username\":\"\\([^\"]*\\)\".*/\"https:\\/\\/\\1\":\"\\2\"/' \"$f\"; sep=,; done; printf '}';;\n" +
		"get) f=\"" + w.helper + "/$(echo \"$line\" | /usr/bin/tr '/:' '__')\"; if [ -f \"$f\" ]; then /bin/cat \"$f\"; else echo 'credentials not found in native keychain'; exit 1; fi;;\n" +
		"store) h=$(echo \"$line\" | /usr/bin/sed 's/.*\"ServerURL\":\"\\([^\"]*\\)\".*/\\1/' | /usr/bin/tr '/:' '__'); printf '%s' \"$line\" > \"" + w.helper + "/$h\";;\n" +
		"erase) /bin/rm -f \"" + w.helper + "/$(echo \"$line\" | /usr/bin/tr '/:' '__')\";;\nesac\n"
	require.NoError(w.t, os.WriteFile(filepath.Join(w.home, "bin", "docker-credential-"+name), []byte(script), 0o700)) //nolint:gosec // A program of the test.
}

func (w *world) write(path, text string) {
	require.NoError(w.t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(w.t, os.WriteFile(path, []byte(text), 0o600))
}
func (w *world) repositories(text string) { w.write(cli.New().RepositoryConfig, text) }
func (w *world) read(path string) string {
	data, err := os.ReadFile(path)
	require.NoError(w.t, err)
	return string(data)
}

func (w *world) try(id, action string, input map[string]any) (map[string]any, error) {
	w.t.Helper()
	if id != "" {
		// It names its source as a parameter, so that the question can.
		at := slices.IndexFunc(actions(), func(one sdkaction.Descriptor) bool { return one.ID == action })
		more := map[string]any{"source": id}
		if slices.Contains(actions()[at].ParamsSchema.Required, "name") {
			more["name"] = "gone"
			if source, _, err := w.m.find(id); err == nil {
				more["name"] = source.entry.Name
			}
		}
		maps.Copy(more, input)
		input = more
	}
	value, err := resource.ValueFromNative(input)
	require.NoError(w.t, err)
	request := resource.ActionRequest{Action: action, Input: value}
	answer, err := w.m.Actions().Action(w.t.Context(), request)
	if err != nil {
		told, _ := json.Marshal(err)
		w.quiet(fmt.Sprintf("%v %s", err, told))
		return nil, err
	}
	native, err := resource.NativeFromValue(answer)
	require.NoError(w.t, err)
	w.quiet(fmt.Sprint(native))
	body, _ := native.(map[string]any)
	return body, nil
}

func (w *world) do(id, action string, input map[string]any) map[string]any {
	w.t.Helper()
	out, err := w.try(id, action, input)
	require.NoError(w.t, err)
	return out
}

// quiet fails when a text holds a part of the login, in any of the forms that a file or a header has.
func (w *world) quiet(text string) {
	w.t.Helper()
	for _, form := range []string{user, secret, "s3cr3t", neturl.QueryEscape(secret), base64.StdEncoding.EncodeToString([]byte(user + ":" + secret))} {
		require.NotContains(w.t, text, form)
	}
}

func (w *world) sources() map[string]map[string]any {
	w.t.Helper()
	page, err := Registration[struct{}](w.m).Enumerate(w.t.Context(), nil, resource.EnumerateRequest{Target: resource.ReadTarget{Type: Type}})
	require.NoError(w.t, err)
	out := map[string]map[string]any{}
	for _, one := range page.Records {
		native, err := resource.NativeFromValue(one.Body)
		require.NoError(w.t, err)
		w.quiet(fmt.Sprint(native))
		out[one.Reference.Address.ID], _ = native.(map[string]any)
	}
	return out
}

func signedIn(r *http.Request) bool {
	name, password, ok := r.BasicAuth()
	return ok && name == user && password == secret
}

func repository(t *testing.T, closed bool) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if closed && !signedIn(r) {
			w.Header().Set("WWW-Authenticate", "Basic")
			http.Error(w, "no "+r.Header.Get("Authorization"), http.StatusUnauthorized)
			return
		}
		if r.URL.Path != "/index.yaml" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(index))
	}))
	t.Cleanup(server.Close)
	return server
}

func registryServer(t *testing.T, closed bool) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
		if closed && !signedIn(r) {
			w.Header().Set("WWW-Authenticate", `Basic realm="x"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch path := r.URL.Path; {
		case path == "/v2/":
		case path == "/v2/_catalog":
			_, _ = w.Write([]byte(`{"repositories":["team/web","team/image","other/db"]}`))
		case strings.HasSuffix(path, "/tags/list"):
			_, _ = w.Write([]byte(`{"name":"x","tags":["1.0.0"]}`))
		case strings.Contains(path, "/manifests/"):
			kind := "application/vnd.cncf.helm.config.v1+json"
			if strings.Contains(path, "image") {
				kind = "application/vnd.oci.image.config.v1+json"
			}
			w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
			_, _ = fmt.Fprintf(w, `{"schemaVersion":2,"config":{"mediaType":%q,"digest":"sha256:%064d","size":2},"layers":[]}`, kind, 0)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func ociOf(server *httptest.Server) string {
	return strings.Replace(server.URL, "http://", "oci://", 1)
}

func TestARepositoryWithALogin(t *testing.T) {
	w := newWorld(t)
	server := repository(t, true)
	found := w.do("", probeAction, map[string]any{"address": server.URL + "/"})
	require.Equal(t, "login", found["cause"])
	require.Equal(t, "repository", found["kind"])

	_, err := w.try("", addAction, map[string]any{"address": server.URL, "name": "shop"})
	require.True(t, NeedsLogin(err))
	require.Equal(t, "UNAVAILABLE", resource.ErrorCode(err), "of a refused login the host shows its own text alone")
	require.NoFileExists(t, cli.New().RepositoryConfig, "a source that does not answer is not stored by itself")
	require.Equal(t, "repo:shop", w.do("", addAction, map[string]any{"address": server.URL, "name": "shop", "untested": true})["id"])

	require.Equal(t, "refused", w.do("repo:shop", checkAction, map[string]any{"username": user, "password": "wrong"})["cause"])
	checked := w.do("repo:shop", checkAction, map[string]any{"username": user, "password": secret})
	require.Equal(t, "", checked["cause"])
	require.Equal(t, true, checked["storePlain"])
	require.NotContains(t, w.read(cli.New().RepositoryConfig), user, "nothing is stored before the person said yes")

	input := map[string]any{"address": server.URL, "store": checked["store"]}
	require.Equal(t, "", w.do("", loginAction, input)["cause"])
	_, err = w.try("", loginAction, input)
	require.Error(t, err, "a check is for one use")

	shop := w.sources()["repo:shop"]
	require.Equal(t, "ok", shop["state"])
	require.EqualValues(t, 2, shop["charts"])
	login, _ := shop["login"].(map[string]any)
	require.Equal(t, "stored", login["state"])
	require.Equal(t, true, login["plain"])
	info, err := os.Stat(cli.New().RepositoryConfig)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), info.Mode().Perm())

	_, err = w.try("repo:shop", editAction, map[string]any{"revision": shop["revision"], "address": "https://elsewhere.example.com"})
	require.ErrorContains(t, err, "Log out", "a stored login is not led to another server")

	next := w.do("repo:shop", editAction, map[string]any{"revision": shop["revision"], "name": "store"})
	require.Equal(t, "repo:store", next["id"])
	file, err := repo.LoadFile(cli.New().RepositoryConfig)
	require.NoError(t, err)
	require.Equal(t, secret, file.Get("store").Password)
	require.EqualValues(t, 2, w.sources()["repo:store"]["charts"], "the index has the new name too")

	w.do("repo:store", logoutAction, nil)
	require.NotContains(t, w.read(cli.New().RepositoryConfig), user)
	require.Equal(t, "login", w.do("repo:store", testAction, nil)["cause"])
}

func TestARegistryWithALogin(t *testing.T) {
	for name, helper := range map[string]string{"in the file": "", "in a helper": "vault"} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			config := cli.New().RegistryConfig
			w.write(config, `{"auths":{"other.example.com":{"auth":"b3RoZXI6b3RoZXI=","extra":7}},"HttpHeaders":{"X":"1"}}`)
			if helper != "" {
				w.helperProgram(helper)
				w.write(config, `{"credsStore":"`+helper+`","HttpHeaders":{"X":"1"}}`)
			}
			server := registryServer(t, true)
			address := ociOf(server) + "/team"
			id := "oci:" + strings.TrimPrefix(address, "oci://")
			require.Equal(t, "login", w.do("", probeAction, map[string]any{"address": address})["cause"])
			require.Equal(t, id, w.do("", addAction, map[string]any{"address": address, "name": "team", "untested": true})["id"])
			registries, whole := w.m.Registries()
			require.True(t, whole)
			require.Equal(t, []Registry{{id, "team", address, ""}}, registries)

			checked := w.do(id, checkAction, map[string]any{"username": user, "password": secret})
			require.Equal(t, helper == "", checked["storePlain"])
			require.Equal(t, "", w.do("", loginAction, map[string]any{"address": address, "store": checked["store"]})["cause"])
			team := w.sources()[id]
			require.Equal(t, "ok", team["state"])
			require.EqualValues(t, 1, team["charts"], "an image is no chart, and another path is another source")
			login, _ := team["login"].(map[string]any)
			require.Equal(t, map[bool]string{true: "stored", false: "helper"}[helper == ""], login["state"])
			written := w.read(config)
			require.Contains(t, written, "HttpHeaders")
			if helper == "" {
				require.Contains(t, written, `"extra": 7`)
				require.Contains(t, written, base64.StdEncoding.EncodeToString([]byte(user+":"+secret)))
			} else {
				w.quiet(written)
			}
			for _, file := range []string{storeName} {
				w.quiet(w.read(filepath.Join(w.own, file)))
			}
			w.do(id, logoutAction, nil)
			login, _ = w.sources()[id]["login"].(map[string]any)
			require.Equal(t, "none", login["state"], "its helper was asked, and has none")
			require.Equal(t, "never", w.sources()[id]["state"], "the registry was not asked again")
			other, _ := w.do("", addAction, map[string]any{"address": ociOf(server) + "/other", "name": "other", "untested": true})["id"].(string)
			w.do(other, testAction, nil)
			checked = w.do(id, checkAction, map[string]any{"username": user, "password": secret})
			w.do("", loginAction, map[string]any{"address": address, "store": checked["store"]})
			login, _ = w.sources()[other]["login"].(map[string]any)
			require.NotEqual(t, "none", login["state"], "a login is that of all sources of its registry")
			require.Equal(t, "failing", w.sources()[other]["state"], "what its last answer was still stands")
			w.do(other, removeAction, nil)
			w.do(id, logoutAction, nil)
			w.quiet(w.read(config))
			kept, err := os.ReadDir(w.helper)
			require.NoError(t, err)
			require.Empty(t, kept)
			require.Equal(t, "login", w.do(id, testAction, nil)["cause"])
			w.do(id, removeAction, nil)
			require.Empty(t, w.sources())
		})
	}
}

// tokenRegistry gives a token without a login as code says, for a repository or, with "", for none.
func tokenRegistry(t *testing.T, code func(repository string) int) string {
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
		switch {
		case r.URL.Path == "/token":
			_, scope, _ := strings.Cut(r.URL.Query().Get("scope"), ":")
			if one := code(strings.TrimSuffix(scope, ":pull")); one != http.StatusOK {
				w.WriteHeader(one)
				return
			}
			_, _ = w.Write([]byte(`{"token":"t"}`))
		case r.Header.Get("Authorization") != "Bearer t":
			w.Header().Set("WWW-Authenticate", `Bearer realm="`+server.URL+`/token",service="lab"`)
			w.WriteHeader(http.StatusUnauthorized)
		case r.URL.Path != "/v2/":
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return ociOf(server)
}

// Many public registries refuse a token for no chart, or for a path that is only the beginning of one, as they do for a
// private one: ghcr.io with 403, quay.io and Azure with 401 where no path is named.
func TestARegistryThatGivesNoTokenWithoutALogin(t *testing.T) {
	always := func(code int) func(string) int { return func(string) int { return code } }
	for name, c := range map[string]struct {
		path   string
		code   func(string) int
		cause  string
		unsure bool
	}{
		"refused for its path":            {"/team", always(http.StatusUnauthorized), "login", false},
		"refused, private or not a chart": {"/team", always(http.StatusForbidden), "", true},
		"refused where no path is named":  {"", always(http.StatusUnauthorized), "", true},
		"given for its path alone":        {"/team", func(repository string) int { return map[bool]int{true: 200, false: 401}[repository == "team"] }, "", false},
		"given for everything":            {"", always(http.StatusOK), "", false},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			found := w.do("", probeAction, map[string]any{"address": tokenRegistry(t, c.code) + c.path})
			require.Equal(t, c.cause, found["cause"])
			require.Equal(t, c.unsure, found["unsure"])
		})
	}
}

// The address of one chart is what many projects write down. It stays as the person wrote it, and the source is that chart.
func TestASourceThatIsAChart(t *testing.T) {
	for name, address := range map[string]string{"in a path": "/team/web", "at the top": "/web"} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			chart := strings.TrimPrefix(address, "/")
			var listed, image atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
				switch path := strings.Replace(strings.TrimPrefix(r.URL.Path, "/v2/"), chart+"/sub/", chart+"/", 1); path {
				case "":
				case "_catalog": // As quay.io tells somebody without a login, and then with one.
					list := `{"repositories":[]}`
					if listed.Load() {
						list = `{"repositories":["` + chart + `","` + chart + `/sub"]}`
					}
					_, _ = w.Write([]byte(list))
				case chart + "/tags/list":
					_, _ = w.Write([]byte(`{"name":"x","tags":["sha256-0a.sig","1.0.0"]}`))
				case chart + "/manifests/1.0.0":
					w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
					kind := "application/vnd.cncf.helm.config.v1+json"
					if image.Load() {
						kind = "application/vnd.oci.image.config.v1+json"
					}
					_, _ = fmt.Fprintf(w, `{"schemaVersion":2,"config":{"mediaType":"%s","digest":"sha256:%064d","size":2},"layers":[]}`, kind, 0)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(server.Close)
			typed := ociOf(server) + address
			id := "oci:" + strings.TrimPrefix(typed, "oci://")
			found := w.do("", probeAction, map[string]any{"address": typed + ":1.0.0"})
			require.Equal(t, []any{"", typed, "web", "1.0.0"}, []any{found["cause"], found["address"], found["chart"], found["version"]})
			itself := func() string {
				all, _ := w.m.Registries()
				require.Len(t, all, 1)
				require.Equal(t, []string{id, "lab", typed}, []string{all[0].ID, all[0].Name, all[0].Address}, "nothing moves it")
				return all[0].Chart
			}
			require.Equal(t, id, w.do("", addAction, map[string]any{"address": typed, "name": "lab"})["id"])
			require.Equal(t, "web", itself())
			w.do(id, logoutAction, nil)
			require.Equal(t, "web", itself(), "a log out does not change what it is")
			w.do(id, removeAction, nil)

			// One that was added before anybody could read it is known when it is read, and stays known when it is away.
			w.do("", addAction, map[string]any{"address": typed, "name": "lab", "untested": true})
			require.Empty(t, itself())
			require.False(t, w.m.KnowChart(t.Context(), "oci:elsewhere.test/web"))
			require.True(t, w.m.KnowChart(t.Context(), id))
			require.Equal(t, "web", itself())
			require.NoError(t, w.m.store.change(func(held *stored) error { clear(held.Checks); return nil }))
			w.do("", refreshAction, map[string]any{"sources": []any{id}})
			require.Equal(t, "web", itself())
			listed.Store(true)
			w.do("", refreshAction, map[string]any{"sources": []any{id}})
			require.Equal(t, "web", itself(), "a chart below it does not change what it is")
			require.EqualValues(t, 2, w.sources()[id]["charts"])
			// An image has versions too.
			listed.Store(false)
			image.Store(true)
			require.False(t, w.m.KnowChart(t.Context(), id))
			require.Empty(t, itself(), "it was looked at, and is no chart any more")
			image.Store(false)
			require.True(t, w.m.KnowChart(t.Context(), id))
			server.Close()
			_, err := w.try("", refreshAction, map[string]any{"sources": []any{id}})
			require.Error(t, err)
			require.Equal(t, "web", itself())
		})
	}
}

// On this machine a registry has mostly no certificate. One that has it is asked over it.
func TestARegistryOnThisMachineWithACertificate(t *testing.T) {
	w := newWorld(t)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
	}))
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	t.Cleanup(server.Close)
	address := strings.Replace(server.URL, "https://", "oci://", 1)
	found := w.do("", probeAction, map[string]any{"address": address})
	require.Equal(t, "certificate", found["cause"], "nobody knows its certificate")
	require.Equal(t, false, found["plainHttp"])
	w.m.options.Client = func(*repo.Entry, *neturl.URL) (*http.Client, error) { return server.Client(), nil }
	require.Equal(t, "", w.do("", probeAction, map[string]any{"address": address})["cause"])
	id, _ := w.do("", addAction, map[string]any{"address": address, "name": "lab"})["id"].(string)
	tls, _ := w.sources()[id]["tls"].(map[string]any)
	require.Equal(t, false, tls["plainHttp"])
	require.Equal(t, "", w.do(id, testAction, nil)["cause"])
}

func TestTheGreetingOfTLS(t *testing.T) {
	plain := registryServer(t, false)
	require.False(t, encrypts(t.Context(), strings.TrimPrefix(plain.URL, "http://")))
	require.False(t, encrypts(t.Context(), "127.0.0.1:1"))
	closed := httptest.NewUnstartedServer(http.NotFoundHandler())
	closed.Config.ErrorLog = log.New(io.Discard, "", 0)
	closed.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert, MaxVersion: tls.VersionTLS12} //nolint:gosec // The server that is asked for.
	closed.StartTLS()
	t.Cleanup(closed.Close)
	require.True(t, encrypts(t.Context(), strings.TrimPrefix(closed.URL, "https://")), "it wants a certificate of the client")
}

func TestALoginIsNotSentInTheClear(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'http://charts.example.com'}\n")
	_, err := w.try("repo:a", checkAction, map[string]any{"username": user, "password": secret})
	require.ErrorContains(t, err, "without encryption")
	_, err = w.try("", probeAction, map[string]any{"address": "oci://registry.example.com", "plainHttp": true, "username": user, "password": secret})
	require.ErrorContains(t, err, "without encryption")
}

func TestALoginIsStoredOnlyWhereThePersonWasTold(t *testing.T) {
	w := newWorld(t)
	server := repository(t, true)
	w.do("", addAction, map[string]any{"address": server.URL, "name": "a", "untested": true})
	check := func() map[string]any {
		return w.do("repo:a", checkAction, map[string]any{"username": user, "password": secret})
	}
	for _, change := range []map[string]any{{"store": "Keychain"}, {"address": "https://elsewhere.example.com"}} {
		check()
		input := map[string]any{"address": server.URL, "store": "Plain text in repositories.yaml"}
		for name, value := range change {
			input[name] = value
		}
		_, err := w.try("", loginAction, input)
		require.Contains(t, []string{"CONFLICT", "INVALID_INPUT"}, resource.ErrorCode(err))
	}
	check()
	w.repositories("repositories:\n- {name: a, url: 'https://elsewhere.example.com'}\n")
	_, err := w.try("", loginAction, map[string]any{"address": server.URL, "store": "Plain text in repositories.yaml"})
	require.Equal(t, "CONFLICT", resource.ErrorCode(err), "the client led the name to another server meanwhile")
	w.quiet(w.read(cli.New().RepositoryConfig))
}

const byHand = `# My sources
apiVersion: ""
generated: "0001-01-01T00:00:00Z"
future: {keep: me}
repositories:
# The first
- name: a
  url: https://a.example.com # Ours
  password: "p#1"
  username: u
  mirror: [one, two]
- caFile: ""
  name: b
  url: https://b.example.com
`

func TestAChangeKeepsWhatItDoesNotKnow(t *testing.T) {
	w := newWorld(t)
	w.repositories(byHand)
	w.do("repo:b", editAction, map[string]any{"revision": w.sources()["repo:b"]["revision"], "name": "c"})
	text := w.read(cli.New().RepositoryConfig)
	require.Equal(t, strings.Replace(byHand, "name: b", "name: c", 1), text)
	w.do("repo:c", removeAction, nil)
	require.Equal(t, byHand[:strings.Index(byHand, "- caFile")], w.read(cli.New().RepositoryConfig))
}

func TestAFileThatCannotBeChangedSafelyStays(t *testing.T) {
	w := newWorld(t)
	for _, text := range []string{
		"x: &e {name: a, url: 'https://a.example.com'}\nrepositories:\n- *e\n",
		"repositories:\n- &e {name: a, url: 'https://a.example.com'}\n- {<<: *e, name: b}\n",
	} {
		w.repositories(text)
		_, err := w.try("repo:a", removeAction, nil)
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
		require.Equal(t, text, w.read(cli.New().RepositoryConfig))
	}
	w.repositories("repositories: [" + secret)
	_, err := w.try("", addAction, map[string]any{"address": "https://a.example.com", "name": "a", "untested": true})
	require.Error(t, err)
	require.Contains(t, w.read(cli.New().RepositoryConfig), secret)
}

// Not every command of the client takes the lock, so it can write while a change of ours is under way.
func TestAChangeOfTheClientIsNeverOverwritten(t *testing.T) {
	w := newWorld(t)
	defer func() { beforePlacing = func() {} }()
	path := cli.New().RepositoryConfig
	w.repositories("repositories:\n- {name: a, url: 'https://a.example.com'}\n")
	once := true
	beforePlacing = func() {
		if once {
			once = false
			w.repositories("repositories:\n- {name: a, url: 'https://a.example.com'}\n- {name: theirs, url: 'https://t.example.com'}\n")
		}
	}
	w.do("", addAction, map[string]any{"address": "https://ours.example.com", "name": "ours", "untested": true})
	require.ElementsMatch(t, []string{"repo:a", "repo:theirs", "repo:ours"}, keysOf(w.sources()))

	number := 0
	beforePlacing = func() {
		number++
		w.repositories(fmt.Sprintf("repositories:\n- {name: n%d, url: 'https://n.example.com'}\n", number))
	}
	_, err := w.try("", addAction, map[string]any{"address": "https://late.example.com", "name": "late", "untested": true})
	require.Equal(t, "CONFLICT", resource.ErrorCode(err))
	require.Contains(t, w.read(path), fmt.Sprintf("n%d", tries))
	left, err := os.ReadDir(filepath.Dir(path))
	require.NoError(t, err)
	require.False(t, slices.ContainsFunc(left, func(e os.DirEntry) bool { return strings.HasPrefix(e.Name(), ".") }), "no half file is left")

	// The same for the logins, of which Helm has no lock.
	beforePlacing = func() {}
	w.write(cli.New().RegistryConfig, `{"auths":{}}`)
	once = true
	beforePlacing = func() {
		if once {
			once = false
			w.write(cli.New().RegistryConfig, `{"auths":{"theirs.example.com":{"auth":"dTpw"}}}`)
		}
	}
	require.NoError(t, storeLogin(t.Context(), "ours.example.com", user, secret, ""))
	require.Contains(t, w.read(cli.New().RegistryConfig), "theirs.example.com")
	require.Contains(t, w.read(cli.New().RegistryConfig), "ours.example.com")
}

func keysOf[T any](of map[string]T) []string {
	out := []string{}
	for key := range of {
		out = append(out, key)
	}
	return out
}

func TestALinkToTheFileStaysOne(t *testing.T) {
	w := newWorld(t)
	path, real := cli.New().RepositoryConfig, filepath.Join(w.home, "dotfiles.yaml")
	w.write(real, "repositories: []\n")
	require.NoError(t, os.Symlink(real, path))
	w.do("", addAction, map[string]any{"address": "https://a.example.com", "name": "a", "untested": true})
	info, err := os.Lstat(path)
	require.NoError(t, err)
	require.NotZero(t, info.Mode()&os.ModeSymlink)
	require.Contains(t, w.read(real), "a.example.com")
}

func TestTheClientReadsWhatIsWrittenAndTheReverse(t *testing.T) {
	helm, err := exec.LookPath("helm")
	if err != nil {
		t.Skip("no Helm client on this machine")
	}
	w := newWorld(t)
	run := func(input string, arguments ...string) string {
		command := exec.CommandContext(t.Context(), helm, arguments...)
		command.Stdin = strings.NewReader(input)
		out, err := command.CombinedOutput()
		require.NoError(t, err, string(out))
		return string(out)
	}
	open, closed, images := repository(t, false), repository(t, true), registryServer(t, true)
	w.do("", addAction, map[string]any{"address": open.URL, "name": "ours"})
	require.Contains(t, run("", "search", "repo", "ours/"), "ours/web")
	run(secret, "repo", "add", "theirs", closed.URL, "--username", user, "--password-stdin")
	theirs := w.sources()["repo:theirs"]
	require.Equal(t, "ok", theirs["state"])
	require.EqualValues(t, 2, theirs["charts"])
	w.do("repo:theirs", editAction, map[string]any{"revision": theirs["revision"], "name": "renamed"})
	require.Contains(t, run("", "repo", "update", "renamed"), "Successfully got an update")
	run("", "repo", "remove", "ours")
	require.Equal(t, []string{"repo:renamed"}, keysOf(w.sources()))

	// The client gets the login of a registry from a helper of the test, and logs out the one that was stored here.
	w.helperProgram("vault")
	w.write(cli.New().RegistryConfig, `{"credsStore":"vault"}`)
	address := ociOf(images) + "/team"
	id := w.do("", addAction, map[string]any{"address": address, "name": "team", "untested": true})["id"].(string)
	checked := w.do(id, checkAction, map[string]any{"username": user, "password": secret})
	w.do("", loginAction, map[string]any{"address": address, "store": checked["store"]})
	// The package has no layer. The client gets so far only with the login.
	command := exec.CommandContext(t.Context(), helm, "show", "chart", address+"/web", "--version", "1.0.0", "--plain-http")
	out, err := command.CombinedOutput()
	require.Error(t, err)
	require.Contains(t, string(out), `failed to perform "Fetch"`, "the manifest was read, and what it names is not there")
	run("", "registry", "logout", strings.TrimPrefix(images.URL, "http://"))
	require.Equal(t, "login", w.do(id, testAction, nil)["cause"])
}

func TestAnIndexThatFailsLeavesTheLastOne(t *testing.T) {
	w := newWorld(t)
	var answer func(http.ResponseWriter)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { answer(w) }))
	defer server.Close()
	answer = func(w http.ResponseWriter) { _, _ = w.Write([]byte(index)) }
	w.do("", addAction, map[string]any{"address": server.URL, "name": "a"})
	files, _ := cacheFiles("a")
	before := w.read(files.index)
	for cause, next := range map[string]func(http.ResponseWriter){
		"tooLarge":  func(w http.ResponseWriter) { _, _ = w.Write(bytes.Repeat([]byte(" "), 1<<20+1)) },
		"notSource": func(w http.ResponseWriter) { _, _ = w.Write([]byte("<html>Please log in</html>")) },
		"server":    func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadGateway) },
		"notFound":  func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) },
	} {
		answer = next
		_, err := w.try("", refreshAction, map[string]any{"sources": []any{"repo:a"}})
		require.ErrorContains(t, err, "was not read", cause)
		a := w.sources()["repo:a"]
		require.Equal(t, "failing", a["state"])
		require.Equal(t, cause, a["cause"])
		require.EqualValues(t, 2, a["charts"], "the last index is still there")
		require.Equal(t, before, w.read(files.index))
	}
	left, err := filepath.Glob(filepath.Join(filepath.Dir(files.index), ".refresh-*"))
	require.NoError(t, err)
	require.Empty(t, left)

	// The client fetched it since, and then the failure is over.
	later := time.Now().Add(time.Second)
	require.NoError(t, os.Chtimes(files.index, later, later))
	require.Equal(t, "ok", w.sources()["repo:a"]["state"])
	old := time.Now().Add(-8 * 24 * time.Hour)
	require.NoError(t, os.Chtimes(files.index, old, old))
	require.NoError(t, w.m.store.change(func(held *stored) error { clear(held.Checks); return nil }))
	require.Equal(t, "stale", w.sources()["repo:a"]["state"])
}

func TestASlowServerCanBeStopped(t *testing.T) {
	w := newWorld(t)
	asked, done := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(asked); <-done }))
	defer server.Close()
	defer close(done)
	w.repositories("repositories:\n- {name: a, url: '" + server.URL + "'}\n")
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-asked; cancel() }()
	came, err := w.m.refreshAll(ctx, nil)
	require.NoError(t, err)
	require.Equal(t, map[string]string{"repo:a": "stopped"}, came)
	require.Equal(t, "never", w.sources()["repo:a"]["state"], "a stop is no failure of the source")
	require.Equal(t, false, w.m.standing()["running"])
}

func TestARegistryInBothListsIsOne(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: ghcr, url: 'oci://ghcr.io/team/', username: " + user + ", password: x}\n- {name: again, url: 'oci://GHCR.io/team'}\n")
	require.NoError(t, w.m.store.change(func(held *stored) error {
		held.Registries = []ownSource{{Name: "mine", Address: "oci://ghcr.io/team"}}
		return nil
	}))
	list := w.sources()
	require.Equal(t, []string{"oci:ghcr.io/team"}, keysOf(list))
	require.Equal(t, "ghcr", list["oci:ghcr.io/team"]["name"])
	require.Equal(t, "helm", list["oci:ghcr.io/team"]["keptIn"])
	registries, _ := w.m.Registries()
	require.Len(t, registries, 1)
	w.do("oci:ghcr.io/team", removeAction, nil)
	require.Equal(t, []string{"oci:ghcr.io/team"}, keysOf(w.sources()), "the second entry of the file is still there")
}

func TestAddresses(t *testing.T) {
	for given, want := range map[string]string{
		"ghcr.io/Team": "https://ghcr.io/Team", " OCI://GHCR.io:443/team// ": "oci://ghcr.io/team", "https://a.example.com/x/index.yaml": "https://a.example.com/x",
		"oci://ghcr.io/team/web:1.0.0-RC": "oci://ghcr.io/team/web", "oci://ghcr.io/team/web:1@sha256:0a": "oci://ghcr.io/team/web", "oci://a.example.com:5000/web@sha256:0a": "oci://a.example.com:5000/web",
		"http://a.example.com:80/": "http://a.example.com", "http://a.example.com:443": "http://a.example.com:443", "https://xn--e1awd7f.com": "https://xn--e1awd7f.com", "https://\u0435xample.com": "https://xn--xample-2of.com",
	} {
		got, wrong := readAddress(given)
		require.Empty(t, wrong, given)
		require.Equal(t, want, got.address)
	}
	for _, given := range []string{"", "https://", "ftp://a", "https://" + user + ":x@a.example.com", "https://a.example.com?token=" + user, "https://a.example.com/#x", "file:///etc/passwd", "oci://ghcr.io/Team", "https://a.example.com/%2e%2e", "javascript:alert(1)"} {
		_, wrong := readAddress(given)
		require.NotEmpty(t, wrong, given)
		require.NotContains(t, wrong, user)
	}
	for _, name := range []string{"", "a/b", "../a", "-a", "a..b", "b\u0456tnami", strings.Repeat("a", 64)} {
		require.NotEmpty(t, nameFault(name), name)
	}
	for address, name := range map[string]string{"https://charts.jetstack.io": "jetstack", "https://grafana.github.io/helm-charts": "grafana", "oci://ghcr.io/team/charts": "team", "https://127.0.0.1:80/x/shop": "shop"} {
		place, _ := readAddress(address)
		require.Equal(t, name, proposedName(place), address)
	}
}

// The address of what Artifact Hub named can be that of its chart. A login goes there as little as below it.
func TestAStrangersSourceThatIsAChartGetsNoLogin(t *testing.T) {
	w := newWorld(t)
	require.NoError(t, w.m.store.change(func(held *stored) error {
		held.ofHub.Kept = append(held.ofHub.Kept, ownSource{Name: "app", Address: "oci://r.example/org/app", Hub: true, Charts: []string{"app"}})
		return nil
	}))
	for _, at := range []string{"oci://r.example/org/app/app", "oci://r.example/org/app"} {
		access := w.m.Access(at)
		require.Equal(t, []bool{false, true}, []bool{access.Login, access.Stranger}, at)
	}
}

// Two forms can wait for one address. The question names no login, so after the yes to one no older login takes its place.
func TestTheLoginThatWasTriedLastIsStored(t *testing.T) {
	var a attempts
	for _, name := range []string{"first", "second"} {
		_, err := a.keep(attempt{tried: connection{address: "oci://ghcr.io/team"}, given: auth.Credential{Username: name, Password: "x"}})
		require.NoError(t, err)
	}
	require.Equal(t, "second", a.last("oci://ghcr.io/team").given.Username)
	require.Nil(t, a.last("oci://ghcr.io/team"))
	place, _ := readAddress("ghcr.io/team/web:1.0.0")
	require.Equal(t, target{registryKind, "oci://ghcr.io/team/web", "ghcr.io", "team/web", "1.0.0"}, place.as(registryKind))
}

func TestANameThatLooksLikeAnother(t *testing.T) {
	require.Empty(t, imitated("bitnami", "https://charts.bitnami.com/bitnami"))
	require.Empty(t, imitated("bitnami", "https://repo.bitnami.com"))
	require.Equal(t, "bitnami", imitated("bitnami", "https://charts.example.com"))
	require.Equal(t, "bitnami", imitated("bitnarni", "https://charts.bitnami.com/bitnami"))
	require.Equal(t, "grafana", imitated("grafana", "https://grafana2.github.io/helm-charts"), "everybody can have a name under github.io")
	w := newWorld(t)
	w.repositories("repositories:\n- {name: shop, url: 'https://a.example.com'}\n- {name: sh0p, url: 'https://b.example.com'}\n")
	list := w.sources()
	require.NotEqual(t, list["repo:shop"]["imitates"] == "", list["repo:sh0p"]["imitates"] == "", "one of the two is marked")
}

// The page of the sources is read in no connection, so it asks for the list as it asks for everything else, and gets what the records say.
func TestTheListOfSourcesNeedsNoConnection(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: shop, url: 'https://a.example.com'}\n- {name: team, url: 'https://b.example.com'}\n")
	body := w.do("", listAction, map[string]any{})
	listed := map[string]map[string]any{}
	for _, one := range body["sources"].([]any) {
		facts := one.(map[string]any)
		listed[facts["id"].(string)] = facts
	}
	require.Equal(t, w.sources(), listed)
	require.Empty(t, Registration[struct{}](w.m).Actions, "no action about a source is asked of a connection")
}

func TestActionsOfASource(t *testing.T) {
	require.NoError(t, sdkaction.ValidateCatalog(actions()))
	for _, one := range actions() {
		require.False(t, one.AgentEligible(), one.ID)
		require.True(t, one.Hidden, one.ID)
		_, takes := one.ParamsSchema.Properties["password"]
		require.False(t, takes && one.Effect != sdkaction.EffectRead, "%s is recorded with its input", one.ID)
		require.False(t, takes && one.Confirmation != nil, "%s shows its input in a question", one.ID)
	}
	for id, asks := range map[string]bool{loginAction: true, logoutAction: true, removeAction: true, checkAction: false} {
		at := slices.IndexFunc(actions(), func(one sdkaction.Descriptor) bool { return one.ID == id })
		require.Equal(t, asks, actions()[at].Confirmation != nil, id)
	}
}

// A question says what a person knows a source by. Nobody types an id, and no cluster is the target.
func TestQuestionsNameTheSource(t *testing.T) {
	for id, title := range map[string]string{
		loginAction: "Store login for {params.address}: {params.store}?", allowAction: "Send login of {params.name} to {params.address}?",
		logoutAction: "Log out of {params.name}?", removeAction: "Remove chart source {params.name}?",
	} {
		one := actions()[slices.IndexFunc(actions(), func(one sdkaction.Descriptor) bool { return one.ID == id })]
		require.Equal(t, title, one.Confirmation.Title)
		require.Equal(t, []any{sdkaction.ScopePlugin, sdkaction.EffectWrite}, []any{one.Scope, one.Effect}, id)
		// The question lists what its title does not name, and nobody knows an id or a word of the plugin.
		var asked []string
		for _, name := range regexp.MustCompile(`\{params\.(\w+)\}`).FindAllStringSubmatch(title, -1) {
			require.Contains(t, one.ParamsSchema.Required, name[1], id)
			asked = append(asked, name[1])
			require.Equal(t, sdkaction.SchemaString, one.ParamsSchema.Properties[name[1]].Type)
		}
		require.ElementsMatch(t, asked, one.ParamsSchema.Required, id)
	}
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'https://a.example.com'}\n- {name: b, url: 'https://b.example.com'}\n")
	for _, action := range []string{removeAction, logoutAction} {
		_, err := w.try("repo:a", action, map[string]any{"name": "b"})
		require.Equal(t, "CONFLICT", resource.ErrorCode(err), "the question named another source")
	}
	require.Len(t, w.sources(), 2)
}

// The index is on another server that wants the login too. That one is named, and nothing calls the login wrong.
func TestALoginThatAnotherServerWants(t *testing.T) {
	w := newWorld(t)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer other.Close()
	home := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !signedIn(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		http.Redirect(w, r, other.URL+"/files/index.yaml", http.StatusFound)
	}))
	defer home.Close()
	found := w.do("", probeAction, map[string]any{"address": home.URL, "username": user, "password": secret})
	require.Equal(t, []any{"elsewhere", other.URL + "/files"}, []any{found["cause"], found["at"]})
	require.NotContains(t, found, "check")
	w.do("", addAction, map[string]any{"address": home.URL, "name": "a", "untested": true})
	checked := w.do("repo:a", checkAction, map[string]any{"username": user, "password": secret})
	require.Equal(t, []any{"elsewhere", other.URL + "/files"}, []any{checked["cause"], checked["at"]})
}

// told keeps what a follower was sent.
type told struct {
	begin chan int
	next  chan []resource.SourceChange
}

func (s told) Snapshot(_ context.Context, of []resource.SourceObservation) error {
	s.begin <- len(of)
	return nil
}
func (told) EndSnapshot(context.Context, resource.SourceCoverage, string) error { return nil }
func (s told) Changes(_ context.Context, changes []resource.SourceChange, _ *resource.SourceCoverage) error {
	s.next <- changes
	return nil
}
func (told) Reset(context.Context, string, string) error { return nil }

func TestAChangeIsToldWhoeverMadeIt(t *testing.T) {
	w := newWorld(t)
	w.repositories("repositories:\n- {name: a, url: 'https://a.example.com'}\n")
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	sent, ended := told{make(chan int, 1), make(chan []resource.SourceChange, 8)}, make(chan error, 1)
	go func() {
		ended <- Registration[struct{}](w.m).Source(ctx, nil, resource.SourceRequest{Target: resource.ReadTarget{Type: Type}}, sent)
	}()
	require.Equal(t, 1, <-sent.begin)
	w.do("", addAction, map[string]any{"address": "https://b.example.com", "name": "b", "untested": true})
	changes := <-sent.next
	require.Len(t, changes, 1)
	require.Equal(t, "repo:b", changes[0].Observation.Record.Reference.Address.ID)
	w.repositories("repositories:\n- {name: b, url: 'https://b.example.com', username: x, password: y}\n") // As the client does.
	changes = <-sent.next
	require.Len(t, changes, 2)
	require.Equal(t, resource.SourceChangeUpsert, changes[0].Kind)
	require.Equal(t, "repo:a", changes[1].Reference.Address.ID)
	stop()
	require.ErrorIs(t, <-ended, context.Canceled)
}

func TestPagesOfManySources(t *testing.T) {
	w := newWorld(t)
	var text strings.Builder
	text.WriteString("repositories:\n")
	for i := range 600 {
		fmt.Fprintf(&text, "- {name: n%04d, url: 'https://n%d.example.com'}\n", i, i)
	}
	w.repositories(text.String())
	seen, cursor := map[string]bool{}, (*string)(nil)
	for {
		page, err := Registration[struct{}](w.m).Enumerate(t.Context(), nil, resource.EnumerateRequest{Target: resource.ReadTarget{Type: Type}, PageSize: 256, Cursor: cursor})
		require.NoError(t, err)
		for _, one := range page.Records {
			seen[one.Reference.Address.ID] = true
		}
		if cursor = page.NextCursor; cursor == nil {
			break
		}
	}
	require.Len(t, seen, 600)
}
