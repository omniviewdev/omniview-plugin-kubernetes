package helmcharts

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	helmchart "helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
)

// The process that opens a chart runs from this binary.
func TestMain(m *testing.M) {
	if helmreleases.Worker() {
		return
	}
	patience = time.Minute // A loaded machine can take long to begin a process.
	os.Exit(m.Run())
}

type client struct{}

// lab is a Helm client of its own with the module before nothing.
type lab struct {
	t        testing.TB
	dir      string
	file     *repo.File
	installs Installs
	cluster  string
	more     []Registry
	// part: the list of registries could not be read to the end.
	part   bool
	module *Module
	run    func(context.Context, *client, resource.ActionRequest) (resource.Value, error)
}

func newLab(t testing.TB) *lab {
	l := &lab{t: t, dir: t.TempDir(), file: repo.NewFile(), cluster: "v1.35.0"}
	for name, value := range map[string]string{
		"HELM_REPOSITORY_CONFIG": filepath.Join(l.dir, "repositories.yaml"), "HELM_REPOSITORY_CACHE": l.dir, "HELM_REGISTRY_CONFIG": filepath.Join(l.dir, "registry.json"), "DOCKER_CONFIG": l.dir, "PATH": l.dir,
	} {
		t.Setenv(name, value)
	}
	l.module = New(func() ([]Registry, bool) { return l.more, !l.part }, nil)
	l.run = Registration(resource.Registration[client]{}, l.module, Options[client]{
		Installs: func(context.Context, *client, resource.AccessRoute) Installs { return l.installs },
	}).Action
	return l
}

func (l *lab) source(name, url string, charts ...*repo.ChartVersion) {
	l.t.Helper()
	l.file.Update(&repo.Entry{Name: name, URL: url})
	require.NoError(l.t, l.file.WriteFile(filepath.Join(l.dir, "repositories.yaml"), 0o600))
	if charts == nil {
		return
	}
	index := repo.NewIndexFile()
	for _, c := range charts {
		c.APIVersion = "v2"
		index.Entries[c.Name] = append(index.Entries[c.Name], c)
	}
	require.NoError(l.t, index.WriteFile(filepath.Join(l.dir, name+"-index.yaml"), 0o600))
}

func (l *lab) ask(action string, in map[string]any) (map[string]any, error) {
	l.t.Helper()
	if _, says := in["kubeVersion"]; !says && l.cluster != "" && (action == versionsAction || action == readAction || action == renderAction) {
		in = maps.Clone(in)
		in["kubeVersion"] = l.cluster
	}
	input, err := resource.ValueFromNative(in)
	require.NoError(l.t, err)
	value, err := l.run(l.t.Context(), nil, resource.ActionRequest{TypeTarget: &resource.TypeActionTarget{Type: "helm:charts"}, Action: action, Input: input})
	if err != nil {
		return nil, err
	}
	native, err := resource.NativeFromValue(value)
	require.NoError(l.t, err)
	return native.(map[string]any), nil
}

func (l *lab) must(action string, in map[string]any) map[string]any {
	l.t.Helper()
	out, err := l.ask(action, in)
	require.NoError(l.t, err)
	return out
}

func column(list any, names ...string) []string {
	out := []string{}
	for _, item := range list.([]any) {
		var texts []string
		for _, name := range names {
			texts = append(texts, fmt.Sprint(item.(map[string]any)[name]))
		}
		out = append(out, strings.Join(texts, " "))
	}
	return out
}

func meta(name, version string, more ...func(*helmchart.Metadata)) *repo.ChartVersion {
	m := &helmchart.Metadata{Name: name, Version: version}
	for _, change := range more {
		change(m)
	}
	return &repo.ChartVersion{Metadata: m, URLs: []string{name + "-" + version + ".tgz"}, Created: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func about(text string, keywords ...string) func(*helmchart.Metadata) {
	return func(m *helmchart.Metadata) { m.Description, m.Keywords = text, keywords }
}

func TestAChartSaysWhichIconItHas(t *testing.T) {
	l := newLab(t)
	look := func(icon string, sources ...string) func(*helmchart.Metadata) {
		return func(m *helmchart.Metadata) { m.Icon, m.Sources = icon, sources }
	}
	l.source("lab", "https://unused.invalid",
		meta("web", "2.0.0", look("https://icons.dev/new.svg", "https://github.com/a/b", "http://github.com/a/b")), meta("web", "1.0.0", look("https://icons.dev/old.svg")),
		meta("odd", "1.0.0", look("https://user:word@icons.dev/a.svg")), meta("plain", "1.0.0"))
	found := l.must("helm.charts.search", map[string]any{})
	require.Equal(t, []string{"odd  []", "plain  []", "web https://icons.dev/new.svg [https://github.com/a/b]"}, column(found["charts"], "name", "icon", "sources"))
	listed := l.must("helm.charts.versions", map[string]any{"source": "repo:lab", "name": "web"})
	require.Equal(t, "https://icons.dev/new.svg", listed["icon"])
	require.Equal(t, []any{"https://github.com/a/b"}, listed["sources"])
}

func TestOneSearchFindsTheChartsOfAllSources(t *testing.T) {
	l := newLab(t)
	l.source("lab", "https://unused.invalid",
		meta("redis", "2.0.0-rc.1"), meta("redis", "1.0.0"), meta("redis-cluster", "1.0.0"), meta("my-redis", "1.0.0"),
		meta("cache", "1.0.0", about("Keeps things", "redis")), meta("proxy", "1.0.0", about("Stands before \u202eRedis\x1b[2J")),
		meta("redis-old", "1.0.0", func(m *helmchart.Metadata) { m.Deprecated = true }), meta("common", "1.0.0", func(m *helmchart.Metadata) { m.Type = "library" }))
	l.source("other", "https://unused.invalid", meta("redis", "9.0.0"))
	l.source("bare", "https://unused.invalid")
	l.source("team", "oci://Registry.Test:5000/charts/")
	l.more = []Registry{{ID: "oci:registry.test:5000/charts", Address: "oci://registry.test:5000/charts"}, {ID: "oci:ghcr.test/org", Address: "oci://ghcr.test/org"}}

	found := l.must(searchAction, map[string]any{"query": " Redis "})
	require.Equal(t, []string{"repo:lab redis 1.0.0", "repo:other redis 9.0.0", "repo:lab redis-cluster 1.0.0", "repo:lab redis-old 1.0.0", "repo:lab my-redis 1.0.0", "repo:lab cache 1.0.0", "repo:lab proxy 1.0.0"}, column(found["charts"], "source", "name", "version"))
	require.Equal(t, "Stands before Redis[2J", found["charts"].([]any)[6].(map[string]any)["description"])
	require.Equal(t, []any{int64(7), int64(8)}, []any{found["matched"], found["total"]})
	require.NotContains(t, found, "next")
	require.Equal(t, []string{"repo:lab repository ready 7 6", "repo:other repository ready 1 1", "repo:bare repository notFetched 0 0", "oci:registry.test:5000/charts registry notListed 0 0", "oci:ghcr.test/org registry notListed 0 0"},
		column(found["sources"], "id", "kind", "state", "charts", "matched"), "a registry has one id, and nobody can list its charts")

	names := func(in map[string]any) []string { return column(l.must(searchAction, in)["charts"], "name") }
	require.Equal(t, []string{"proxy"}, names(map[string]any{"query": "before redis"}))
	require.Equal(t, []string{"redis"}, names(map[string]any{"query": "redis", "sources": []any{"repo:other"}}))
	require.Equal(t, []string{"redis-old"}, names(map[string]any{"deprecated": "only"}))
	require.NotContains(t, names(map[string]any{"deprecated": "no"}), "redis-old")
	require.Empty(t, names(map[string]any{"query": "nothing"}))

	first := l.must(searchAction, map[string]any{"sort": "name", "limit": 5})
	second := l.must(searchAction, map[string]any{"sort": "name", "limit": 5, "offset": first["next"]})
	require.Equal(t, []string{"cache", "common", "my-redis", "proxy", "redis", "redis", "redis-cluster", "redis-old"}, append(column(first["charts"], "name"), column(second["charts"], "name")...))
	require.Equal(t, first["snapshot"], second["snapshot"])
	l.source("other", "https://unused.invalid", meta("redis", "9.0.0"), meta("new", "1.0.0"))
	require.NotEqual(t, first["snapshot"], l.must(searchAction, map[string]any{})["snapshot"], "a page of another index must be told from this one")

	for _, in := range []map[string]any{{"query": strings.Repeat("a", 101)}, {"limit": 0}, {"limit": 201}, {"offset": -1}} {
		_, err := l.ask(searchAction, in)
		require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err), in)
	}
}

func TestADamagedIndexIsToldAndTheOthersAreSearched(t *testing.T) {
	l := newLab(t)
	l.source("good", "https://unused.invalid", meta("web", "1.0.0"))
	l.source("text", "https://unused.invalid")
	l.source("large", "https://unused.invalid")
	l.source("mixed", "https://unused.invalid")
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "text-index.yaml"), []byte("<html>"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "large-index.yaml"), nil, 0o600))
	require.NoError(t, os.Truncate(filepath.Join(l.dir, "large-index.yaml"), 32<<20+1))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "mixed-index.yaml"), []byte(`
apiVersion: v1
entries:
  web:
  - {name: web, version: 1.10.0, appVersion: "1.5", urls: [a.tgz]}
  - {name: other, version: 3.0.0}
  - {name: web, version: "../../etc"}
  - {name: web, version: 1.9.0}
  -
  ../up:
  - {name: ../up, version: 1.0.0}
  none: []
`), 0o600))
	found := l.must(searchAction, map[string]any{})
	require.Equal(t, []string{"repo:good web 1.0.0  1", "repo:mixed web 1.10.0 1.5 2"}, column(found["charts"], "source", "name", "version", "appVersion", "versions"))
	require.Equal(t, []string{"ready", "unreadable", "tooLarge", "ready"}, column(found["sources"], "state"))
}

func TestInstalledChartsAreMarkedFromWhatIsHeld(t *testing.T) {
	l := newLab(t)
	l.source("lab", "https://unused.invalid", meta("web", "2.1.0-rc.1"), meta("web", "2.0.0"), meta("web", "1.0.0", func(m *helmchart.Metadata) { m.KubeVersion = ">=1.99.0" }), meta("db", "1.0.0"), meta("early", "0.2.0-a"), meta("early", "0.1.0-a"))
	l.source("mirror", "https://unused.invalid", meta("web", "5.0.0"))
	unknown := l.must(searchAction, map[string]any{"installed": true})
	require.Equal(t, []any{"unknown", int64(0)}, []any{unknown["installs"], unknown["matched"]})

	l.installs = Installs{Known: true, Releases: []helmreleases.Installed{
		{Namespace: "a", Name: "one", Chart: "web", Version: "1.0.0"}, {Namespace: "b", Name: "two", Chart: "web", Version: "2.0.0"}, {Namespace: "c", Name: "other", Chart: "web", Version: "7.7.7"},
		{Namespace: "a", Name: "db", Chart: "db", Version: "1.0.0"}, {Namespace: "a", Name: "early", Chart: "early", Version: "0.1.0-a"},
	}}
	found := l.must(searchAction, map[string]any{"installed": true})
	require.Equal(t, []string{"repo:lab db 1 false", "repo:lab early 1 false", "repo:lab web 2 true"}, column(found["charts"], "source", "name", "installed", "update"), "the same name alone is no installed chart, and a pre-release no update")
	require.Equal(t, "partial", found["installs"])
	l.installs.All = true
	require.Equal(t, []string{"web"}, column(l.must(searchAction, map[string]any{"updates": true})["charts"], "name"))

	// Two sources have the installed version, so nobody knows whose update it is.
	l.source("copy", "https://unused.invalid", meta("web", "9.0.0"), meta("web", "1.0.0"), meta("web", "2.0.0"))
	require.Empty(t, l.must(searchAction, map[string]any{"updates": true})["charts"])
	require.Equal(t, []string{"repo:copy 2 false", "repo:lab 2 false"}, column(l.must(searchAction, map[string]any{"query": "web", "installed": true, "sort": "name"})["charts"], "source", "installed", "update"))

	versions := l.must(versionsAction, map[string]any{"source": "repo:lab", "name": "web"})
	require.Equal(t, "lab", versions["label"])
	require.Equal(t, []string{"2.1.0-rc.1 0 unstated", "2.0.0 1 unstated", "1.0.0 1 no"}, column(versions["versions"], "version", "installed", "fits"))
	require.Equal(t, []string{"one 1.0.0", "two 2.0.0", "other 7.7.7"}, column(versions["releases"], "name", "version"))
	require.Equal(t, []any{"known", "ready"}, []any{versions["installs"], versions["state"]})
	require.Equal(t, "notFound", l.must(versionsAction, map[string]any{"source": "repo:lab", "name": "gone"})["state"])
	for _, id := range []string{"repo:gone", "lab", "oci:Upper.test/x", "oci:a.test/x/../y", "oci:user@a.test/x"} {
		_, err := l.ask(versionsAction, map[string]any{"source": id, "name": "web"})
		require.Contains(t, []string{"NOT_FOUND", "INVALID_INPUT"}, resource.ErrorCode(err), id)
	}
}

func TestARegistryTellsTheVersionsOfOneChartOrWhyNot(t *testing.T) {
	var mu sync.Mutex
	code, asked := 200, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if asked++; code != 200 {
			w.WriteHeader(code)
			return
		}
		tags := []string{"latest", "1.0.0", "v1.10.0", "1.2.0_build.1"}
		if r.URL.Query().Get("last") == "" {
			w.Header().Set("Link", `</v2/charts/web/tags/list?last=x>; rel="next"`)
		} else {
			tags = []string{"1.9.0", "sha256-aa.sig", "2.0"}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"name": "charts/web", "tags": tags})
	}))
	defer server.Close()
	l := newLab(t)
	l.file = repo.NewFile()
	l.source("unused", "https://unused.invalid")
	id := "oci:" + strings.TrimPrefix(server.URL, "http://") + "/charts"
	in := func(name string) map[string]any { return map[string]any{"source": id, "name": name} }
	found := l.must(versionsAction, in("web"))
	require.Equal(t, []string{"v1.10.0 unknown ", "1.9.0 unknown ", "1.2.0+build.1 unknown ", "1.0.0 unknown "}, column(found["versions"], "version", "fits", "created"))
	require.Equal(t, "ready", found["state"])
	l.must(versionsAction, in("web"))
	require.Equal(t, 2, asked, "a page that opens again asks no registry again")
	// Who asks only for the releases asks no registry, whatever anybody knows of the chart.
	l.installs = Installs{Known: true, Releases: []helmreleases.Installed{{Namespace: "shop", Name: "front", Chart: "never-seen", Version: "1.0.0"}, {Namespace: "shop", Name: "other", Chart: "web", Version: "1.0.0"}}}
	only := in("never-seen")
	only["releasesOnly"] = true
	told := l.must(versionsAction, only)
	require.Equal(t, 2, asked)
	require.Equal(t, "partial", told["installs"])
	require.Equal(t, []string{"front 1.0.0"}, column(told["releases"], "name", "version"))
	require.NotContains(t, told, "versions")
	for i, want := range []struct {
		code  int
		state string
	}{{401, "login"}, {403, "login"}, {404, "notFound"}, {405, "notListed"}, {400, "notListed"}} {
		mu.Lock()
		code = want.code
		mu.Unlock()
		found := l.must(versionsAction, in(fmt.Sprintf("web%d", i)))
		require.Equal(t, []any{want.state, []any{}}, []any{found["state"], found["versions"]}, want.code)
	}
	server.Close()
	require.Equal(t, "unreachable", l.must(versionsAction, in("away"))["state"])
}

// A person can write down the address of one chart as a source. Its name is not put behind it again.
func TestASourceThatIsItselfAChart(t *testing.T) {
	var asked []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.Path)
		_ = json.NewEncoder(w).Encode(map[string]any{"name": "x", "tags": []string{"1.0.0"}})
	}))
	defer server.Close()
	at := strings.TrimPrefix(server.URL, "http://")
	l := newLab(t)
	l.file = repo.NewFile()
	l.source("unused", "https://unused.invalid")
	l.more = []Registry{{ID: "oci:" + at + "/charts/web", Name: "mine", Address: "oci://" + at + "/charts/web", Chart: "web"}}
	found := l.must(versionsAction, map[string]any{"source": l.more[0].ID, "name": "web"})
	require.Equal(t, []any{"ready", "web"}, []any{found["state"], found["chart"]})
	l.must(versionsAction, map[string]any{"source": l.more[0].ID, "name": "other"})
	require.Equal(t, []string{"/v2/charts/web/tags/list", "/v2/charts/web/other/tags/list"}, asked)
	require.Equal(t, l.more[0].ID, l.module.Home(host.ChartRef{Reference: l.more[0].Address, Version: "1.0.0"}, "").ID)
}

// One that was added before anybody read it is found out when its chart is opened, with one look at its own address.
func TestAChartOpenedSaysWhatItsSourceIs(t *testing.T) {
	for name, code := range map[string]int{"not there": 404, "told to nobody": 403} {
		t.Run(name, func(t *testing.T) {
			var asked []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				asked = append(asked, r.URL.Path)
				if r.URL.Path != "/v2/charts/web/tags/list" {
					w.WriteHeader(code)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"name": "x", "tags": []string{"1.0.0"}})
			}))
			defer server.Close()
			l := newLab(t)
			l.file = repo.NewFile()
			l.source("unused", "https://unused.invalid")
			id := "oci:" + strings.TrimPrefix(server.URL, "http://") + "/charts/web"
			l.more = []Registry{{ID: id, Name: "mine", Address: strings.Replace(id, "oci:", "oci://", 1)}}
			former := knowChart
			t.Cleanup(func() { knowChart = former })
			is := false
			knowChart = func(_ context.Context, of string) bool {
				require.Equal(t, id, of)
				if is {
					l.more[0].Chart = "web"
				}
				return is
			}
			open := func(name string) []any {
				found := l.must(versionsAction, map[string]any{"source": id, "name": name})
				return []any{found["state"], found["chart"]}
			}
			require.NotEqual(t, "ready", open("other")[0])
			require.Len(t, asked, 1, "another name is no reason to look")
			require.NotEqual(t, "ready", open("web")[0], "an image has versions too")
			is, asked = true, nil
			require.Equal(t, []any{"ready", "web"}, open("web"))
			require.Equal(t, []any{"ready", "web"}, open("web"))
			require.Equal(t, []string{"/v2/charts/web/web/tags/list", "/v2/charts/web/tags/list"}, asked)
		})
	}
}

func TestAChartIsReadOnceForAllItsTabs(t *testing.T) {
	const values = `# How many Pods answer.
replicas: 1
image:
  registry: quay.test
  # -- Where it comes from.
  repository: org/web
  tag: 1.27
sidecar:
  image: busybox:1.36
command: "echo {{ .Release.Name }}"
## @param limits.cpu [string] The most that it takes
limits:
  cpu: 100m
sub:
  image: {repository: org/sub, tag: ""}
controller:
  image:
    # registry: other.test
    image: org/controller
    tag: v2
`
	schema := `{"type":"object","required":["replicas"],"properties":{"replicas":{"type":"integer","description":"Pods","default":1},"mode":{"enum":["a","b"]},"loop":{"$ref":"#/definitions/loop"},"away":{"$ref":"https://elsewhere.test/s.json"}},
	"definitions":{"loop":{"type":"object","properties":{"again":{"$ref":"#/definitions/loop"}}}}}`
	files := map[string]string{
		"values.yaml": values, "values.schema.json": schema, "README.md": "# web\u202e", "LICENSE": "Apache License", "templates/NOTES.txt": "{{ fail \"no template runs\" }}", "templates/a.yaml": "{{ fail \"no template runs\" }}",
		"crds/w.yaml": "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: ws.x.test}\nspec: {names: {kind: W}, versions: [{name: v1}, {name: v1alpha1}]}\n",
		"logo.png":    "\x89PNG\x00", "charts/sub/Chart.yaml": "apiVersion: v2\nname: sub\nversion: 1.0.0\n", "charts/sub/values.yaml": "image: {repository: org/ignored, tag: \"3\"}\n",
	}
	data := packed(t, "web", "1.0.0", "kubeVersion: '>=1.30.0'\nhome: javascript:alert(1)\nsources: ['https://code.test/web', 'https://a:b@code.test']\nmaintainers: [{name: Ann, url: 'https://ann.test'}]\ndependencies: [{name: sub, version: 1.x, repository: 'https://bob:hunter2@charts.test'}, {name: gone, version: 2.0.0, condition: gone.on}]\nannotations: {artifacthub.io/license: Apache-2.0}\n", files)
	next := packed(t, "web", "1.1.0", "dependencies: [{name: sub, version: 2.x}]\n", map[string]string{
		"values.yaml": strings.ReplaceAll(strings.ReplaceAll(values, "tag: 1.27", "tag: 1.28"), "replicas: 1", "replicas: 2\nadded: true"), "values.schema.json": strings.Replace(schema, `"integer"`, `"number"`, 1),
		"templates/a.yaml": "changed", "templates/b.yaml": "new", "charts/sub/Chart.yaml": "apiVersion: v2\nname: sub\nversion: 2.0.0\n",
	})
	var mu sync.Mutex
	asked := []string{}
	served := map[string][]byte{"/web-1.0.0.tgz": data, "/web-1.1.0.tgz": next, "/web-1.2.0.tgz": packed(t, "web", "1.2.0", "", map[string]string{}), "/web-1.3.0.tgz": data}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if served[r.URL.Path] == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		mu.Lock()
		asked = append(asked, r.URL.Path)
		mu.Unlock()
		_, _ = w.Write(served[r.URL.Path])
	}))
	defer server.Close()
	l := newLab(t)
	good, wrong := meta("web", "1.0.0"), meta("web", "1.2.0")
	good.Digest, wrong.Digest = digestOf(data), digestOf([]byte("another"))
	l.source("lab", server.URL, wrong, meta("web", "1.3.0"), meta("web", "1.1.0"), good)
	in := func(version string, more ...string) map[string]any {
		out := map[string]any{"source": "repo:lab", "name": "web", "version": version}
		for i := 0; i < len(more); i += 2 {
			out[more[i]] = more[i+1]
		}
		return out
	}

	read := l.must(readAction, in("1.0.0"))
	require.Equal(t, []any{"yes", "v1.35.0", "", []any{"https://code.test/web"}}, []any{read["fits"], read["cluster"], read["home"], read["sources"]})
	require.Equal(t, map[string]any{"digest": digestOf(data), "stated": "matches", "manifestDigest": "", "provenance": "unsigned"}, read["trust"])
	require.Equal(t, map[string]any{"text": "Apache-2.0", "path": "LICENSE"}, read["licence"])
	require.Equal(t, []string{"sub https://charts.test true", "gone  false"}, column(read["dependencies"], "name", "repository", "included"))
	require.Equal(t, []string{"ws.x.test W [v1 v1alpha1] crds/w.yaml"}, column(read["crds"], "name", "kind", "versions", "path"))
	require.Equal(t, []string{"controller.image org/controller:v2", "image quay.test/org/web:1.27", "sidecar.image busybox:1.36", "sub.image org/sub"}, column(read["images"], "path", "image"), "a value of the chart comes before that of its subchart, and no tag is made up")
	require.True(t, read["remoteSchema"].(bool))
	fields := column(read["fields"], "path", "type", "line", "from", "required", "description")
	for _, want := range []string{"replicas integer 2 schema true Pods", "image.repository string 6 values false Where it comes from.", "limits.cpu string 13 values false The most that it takes", "mode  0 schema false ", "loop.again object 0 schema false ", "controller.image.image string 19 values false "} {
		require.Contains(t, fields, want)
	}
	require.NotContains(t, strings.Join(fields, "\n"), "again.again")
	require.Equal(t, []string{"Chart.yaml chart text", "LICENSE licence text", "README.md readme text", "charts/sub/Chart.yaml subchart text", "charts/sub/values.yaml subchart text", "crds/w.yaml crd text", "logo.png other binary", "templates/NOTES.txt notes text", "templates/a.yaml template text", "values.schema.json schema text", "values.yaml values text"}, column(read["files"], "path", "kind", "state"))
	require.Equal(t, values, l.must(fileAction, in("1.0.0", "path", "values.yaml"))["text"])
	require.Equal(t, "# web", l.must(fileAction, in("1.0.0", "path", "README.md"))["text"])
	require.Equal(t, map[string]any{"path": "logo.png", "state": "binary", "text": ""}, l.must(fileAction, in("1.0.0", "path", "logo.png")))
	l.must(readAction, in("1.0.0", "digest", digestOf(data)))

	changes := l.must(compareAction, map[string]any{"source": "repo:lab", "name": "web", "from": "1.0.0", "to": "1.1.0"})
	part := func(name string) any { return changes[name].(map[string]any)["items"] }
	require.Equal(t, []string{"added added  true", "image.tag changed 1.27 1.28", "replicas changed 1 2"}, column(part("values"), "path", "change", "before", "after"))
	require.Equal(t, []string{"replicas changed integer, required number, required"}, column(part("schema"), "path", "change", "before", "after"))
	require.Equal(t, []string{"crds/w.yaml removed", "templates/NOTES.txt removed", "templates/a.yaml changed", "templates/b.yaml added"}, column(part("templates"), "path", "change"))
	require.Contains(t, column(part("images"), "path", "change", "before", "after"), "quay.test/org/web changed 1.27 1.28")
	require.Equal(t, []string{"gone removed", "sub changed"}, column(part("dependencies"), "path", "change"))
	require.Equal(t, []string{"/web-1.0.0.tgz", "/web-1.1.0.tgz"}, asked, "each package is fetched once")

	for version, code := range map[string]string{"1.2.0": "CONFLICT", "1.3.0": "CONFLICT", "8.0.0": "NOT_FOUND", ">=1": "INVALID_INPUT"} {
		_, err := l.ask(readAction, in(version))
		require.Equal(t, code, resource.ErrorCode(err), version)
	}
	_, err := l.ask(readAction, in("1.0.0", "digest", digestOf([]byte("other"))))
	require.Equal(t, "CONFLICT", resource.ErrorCode(err))
	_, err = l.ask(fileAction, in("1.0.0", "path", "../values.yaml"))
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
}

// The page of a chart, its values, the review and the install want one package.
func TestOnePackageServesThePageAndThePlans(t *testing.T) {
	data, other := packed(t, "web", "1.0.0", "", map[string]string{"values.yaml": "a: 1\n"}), packed(t, "web", "1.0.0", "", map[string]string{"values.yaml": "a: 2\n"})
	var asked atomic.Int64
	var served atomic.Pointer[[]byte]
	served.Store(&data)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/web-1.0.0.tgz" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		asked.Add(1)
		_, _ = w.Write(*served.Load())
	}))
	defer server.Close()
	l := newLab(t)
	stated := func(digest string) *repo.ChartVersion {
		out := meta("web", "1.0.0")
		out.Digest = digest
		return out
	}
	l.source("lab", server.URL, stated(digestOf(data)))
	in, plan := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"}, host.ChartRef{Repository: "lab", Chart: "web", Version: "1.0.0", Mark: helmsources.AddressMark(server.URL)}
	var all sync.WaitGroup
	for range 4 {
		all.Go(func() {
			found, err := l.module.Chart(t.Context(), plan)
			assert.NoError(t, err)
			assert.Equal(t, []any{data, "lab · " + strings.TrimPrefix(server.URL, "http://"), digestOf(data)}, []any{found.Data, found.Origin, found.Digest})
		})
		all.Go(func() { _, err := l.ask(readAction, in); assert.NoError(t, err) })
	}
	all.Wait()
	require.EqualValues(t, 1, asked.Load())

	// Another index names another package under the same version. Nobody gets the one of before for it, and wrong bytes are not held.
	l.source("lab", server.URL, stated(digestOf(other)))
	for range 2 {
		found, err := l.module.Chart(t.Context(), plan)
		require.NoError(t, err)
		require.NotEqual(t, found.Digest, digestOf(found.Data), "the plan refuses it")
	}
	require.EqualValues(t, 3, asked.Load())
	served.Store(&other)
	require.Equal(t, digestOf(other), l.must(readAction, in)["trust"].(map[string]any)["digest"])

	_, err := l.module.Chart(t.Context(), host.ChartRef{Repository: "lab", Chart: "web", Version: "9.0.0"})
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
}

// A chart that is built and pushed again under the same version is another one. A source that states no digest does not say so.
func TestAPlanGetsWhatTheSourceHasNow(t *testing.T) {
	first, second := packed(t, "web", "1.0.0", "", map[string]string{"values.yaml": "a: 1\n"}), packed(t, "web", "1.0.0", "", map[string]string{"values.yaml": "a: 2\n"})
	var asked atomic.Int64
	var served atomic.Pointer[[]byte]
	served.Store(&first)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/web-1.0.0.tgz" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		asked.Add(1)
		_, _ = w.Write(*served.Load())
	}))
	defer server.Close()
	l := newLab(t)
	l.source("lab", server.URL, meta("web", "1.0.0"))
	plan := host.ChartRef{Repository: "lab", Chart: "web", Version: "1.0.0", Mark: helmsources.AddressMark(server.URL)}
	digest := func(ref host.ChartRef) string {
		found, err := l.module.Chart(t.Context(), ref)
		require.NoError(t, err)
		return digestOf(found.Data)
	}
	in := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"}
	require.Equal(t, digestOf(first), l.must(readAction, in)["trust"].(map[string]any)["digest"])
	named := plan
	named.Digest = digestOf(first)
	require.Equal(t, digestOf(first), digest(named))
	require.EqualValues(t, 1, asked.Load(), "the page showed the package that the plan names")

	served.Store(&second)
	require.Equal(t, digestOf(first), digest(named), "what a person looked at is what the plan is of")
	require.Equal(t, digestOf(second), digest(plan))
	require.Equal(t, digestOf(second), l.must(readAction, in)["trust"].(map[string]any)["digest"])
	require.EqualValues(t, 2, asked.Load())
	require.Equal(t, digestOf(second), digest(named), "the plan refuses it by its digest")

	// Whoever opens the page later sees what is there then. What an open page shows stays as long as it is held.
	shown := l.must(readAction, in)["trust"].(map[string]any)["digest"]
	served.Store(&first)
	l.module.packages.opened[0].at = time.Now().Add(-2 * unnamedFor)
	in["digest"] = shown
	require.Equal(t, shown, l.must(readAction, in)["trust"].(map[string]any)["digest"])
	delete(in, "digest")
	require.Equal(t, digestOf(first), l.must(readAction, in)["trust"].(map[string]any)["digest"])
}

func TestAChartSaysWhatItMakes(t *testing.T) {
	data := packed(t, "web", "1.0.0", "", map[string]string{
		"values.yaml": "word: canary-value\n", "templates/a.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: a}\nstringData: {a: '{{ .Values.word }}', b: '{{ .Capabilities.KubeVersion }}'}\n",
	})
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/web-1.0.0.tgz" {
			asked.Add(1)
			_, _ = w.Write(data)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	l := newLab(t)
	l.source("lab", server.URL, meta("web", "1.0.0"))
	in := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"}
	l.must(readAction, in)
	first := l.must(renderAction, in)
	require.Equal(t, []any{"ready", "v1.35.0", int64(1)}, []any{first["state"], first["kube"], first["objects"]})
	require.Equal(t, []string{"Secret 1 false templates/a.yaml"}, column(first["kinds"], "kind", "count", "cluster", "file"))
	require.NotContains(t, fmt.Sprint(first), "canary")
	require.Equal(t, first, l.must(renderAction, in))
	require.Len(t, l.module.outlines.held, 1)
	l.cluster = "v1.30.0"
	require.Equal(t, "v1.30.0", l.must(renderAction, in)["kube"])
	require.EqualValues(t, 1, asked.Load(), "the page and its card share one package")
}

// With the version that a release has, a chart is rendered as an upgrade does it, and the answer says what that does.
func TestAChartSaysWhatAnUpgradeToItDoes(t *testing.T) {
	const claim = "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		text := claim
		if strings.Contains(r.URL.Path, "2.0.0") {
			text = "{{ if .Release.IsInstall }}\n" + claim + "{{ end }}"
		}
		version := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/web-"), ".tgz")
		_, _ = w.Write(packed(t, "web", version, "", map[string]string{"templates/a.yaml": text}))
	}))
	defer server.Close()
	l := newLab(t)
	l.source("lab", server.URL, meta("web", "1.0.0"), meta("web", "2.0.0"))
	to := map[string]any{"source": "repo:lab", "name": "web", "version": "2.0.0"}
	alone := l.must(renderAction, to)
	require.EqualValues(t, 1, alone["objects"])
	require.NotContains(t, alone, "change")
	to["from"] = "1.0.0"
	after := l.must(renderAction, to)
	require.EqualValues(t, 0, after["objects"])
	change, _ := after["change"].(map[string]any)
	deleted, _ := change["deleted"].(map[string]any)
	require.Equal(t, []string{"PersistentVolumeClaim data"}, column(deleted["items"], "kind", "name"))
}

func TestOnlyWhatStaysTrueIsHeldOfAnOutline(t *testing.T) {
	for limit, held := range map[string]int{"size": 1, "time": 0, "": 0} {
		var o outlines
		o.keep(heldOutline{chartOutline: &chartOutline{State: "failed", Limit: limit}})
		require.Len(t, o.held, held, limit)
	}
}

func TestPackagesAreHeldWithinABound(t *testing.T) {
	var p packages
	for i := range maxPackages + 5 {
		s := p.slot(place{url: fmt.Sprint(i)})
		s.opened = &opened{size: 1}
	}
	require.Len(t, p.opened, maxPackages)
	p.slot(place{url: "big"}).opened = &opened{size: maxPackageBytes + 1}
	p.trim()
	require.Len(t, p.opened, 1, "the one in use stays, however large it is")
	require.False(t, slices.ContainsFunc(p.opened, func(s *slot) bool { return s.is.url != "big" }))
}

// many is a source of ten thousand charts with ten versions each.
func many(b testing.TB) *lab {
	l := newLab(b)
	charts := make([]*repo.ChartVersion, 0, 100_000)
	for i := range 10_000 {
		for v := range 10 {
			charts = append(charts, meta(fmt.Sprintf("chart-%05d", i), fmt.Sprintf("1.%d.0", v), about("A service that answers requests of many clients and keeps what they say", "web", "service", "database")))
		}
	}
	half := len(charts) / 2
	for n, part := range [][]*repo.ChartVersion{charts[:half], charts[half:]} {
		name := fmt.Sprintf("many%d", n)
		l.source(name, "https://unused.invalid")
		index := repo.NewIndexFile()
		for _, c := range part {
			index.Entries[c.Name] = append(index.Entries[c.Name], c)
		}
		body, err := json.Marshal(index)
		require.NoError(b, err)
		require.NoError(b, os.WriteFile(filepath.Join(l.dir, name+"-index.yaml"), body, 0o600))
	}
	return l
}

func BenchmarkSearchTenThousandCharts(b *testing.B) {
	l := many(b)
	require.Equal(b, int64(10_000), l.must(searchAction, map[string]any{})["total"])
	for _, text := range []string{"", "chart-09", "database clients", "nothing"} {
		b.Run("query="+text, func(b *testing.B) {
			for b.Loop() {
				l.must(searchAction, map[string]any{"query": text})
			}
		})
	}
}

// A page that is read in no connection asks the same of the plugin itself. It learns nothing of a cluster, and is not told that there is no release.
func TestChartsAreReadWithNoConnection(t *testing.T) {
	l := newLab(t)
	l.cluster = "" // Nobody knows one.
	l.installs = Installs{Known: true, All: true}
	l.source("lab", "https://lab.test", &repo.ChartVersion{Metadata: &helmchart.Metadata{Name: "web", Version: "1.0.0", KubeVersion: ">=1.30.0"}})
	own := l.module.PluginActions()
	require.NoError(t, sdkaction.ValidateCatalog(own.Actions))
	require.Len(t, own.Actions, len(descriptors(sdkaction.ScopeType))+len(hubDescriptors(sdkaction.ScopePlugin)))
	l.run = func(ctx context.Context, _ *client, request resource.ActionRequest) (resource.Value, error) {
		request.TypeTarget = nil
		return own.Action(ctx, request)
	}
	require.Eventually(t, func() bool {
		found := l.must(searchAction, map[string]any{})
		require.Equal(t, "unknown", found["installs"])
		return len(found["charts"].([]any)) == 1
	}, 5*time.Second, 10*time.Millisecond)
	versions := l.must(versionsAction, map[string]any{"source": "repo:lab", "name": "web"})
	require.Equal(t, "unknown", versions["installs"])
	require.Equal(t, []string{"unknown"}, column(versions["versions"], "fits"))
}
