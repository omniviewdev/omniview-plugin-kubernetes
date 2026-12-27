package helmcharts

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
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
)

// hubLab is a module whose Artifact Hub is a server of the test. It remembers whatever reaches it.
type hubLab struct {
	*lab
	mu      sync.Mutex
	asked   []string
	answer  func(http.ResponseWriter, *http.Request)
	removed bool
	pack    map[string]host.Package
}

func newHubLab(t *testing.T) *hubLab {
	l := &hubLab{lab: newLab(t), pack: map[string]host.Package{}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.mu.Lock()
		l.asked = append(l.asked, r.URL.RequestURI())
		answer := l.answer
		l.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		answer(w, r)
	}))
	t.Cleanup(server.Close)
	l.module.hub.site = server.URL
	l.module.hub.listed = func() bool { return !l.removed }
	l.module.hub.client = func() (*http.Client, error) { return &http.Client{Transport: &http.Transport{}}, nil }
	l.module.hub.fetch = func(_ context.Context, address, version, digest, origin string) (host.Package, error) {
		found, ok := l.pack[address+" "+version]
		if !ok {
			return host.Package{}, resource.NewError("NOT_FOUND", "no package at "+address)
		}
		found.Origin = origin
		if digest != "" && !strings.HasPrefix(address, "oci:") {
			found.Digest = "sha256:" + digest
		}
		return found, nil
	}
	return l
}

func (l *hubLab) requests() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string{}, l.asked...)
}

// plugin asks the action of the plugin itself, as a page without a connection does.
func (l *hubLab) plugin(ctx context.Context, action string, in map[string]any) (map[string]any, error) {
	l.t.Helper()
	input, err := resource.ValueFromNative(in)
	require.NoError(l.t, err)
	value, err := l.module.PluginActions().Action(ctx, resource.ActionRequest{Action: action, Input: input})
	if err != nil {
		return nil, err
	}
	native, err := resource.NativeFromValue(value)
	require.NoError(l.t, err)
	return native.(map[string]any), nil
}

func (l *hubLab) find(in map[string]any) map[string]any {
	l.t.Helper()
	out, err := l.plugin(l.t.Context(), hubAction, in)
	require.NoError(l.t, err)
	return out
}

func hubChart(repository, address, name, version string, more map[string]any) map[string]any {
	out := map[string]any{"name": name, "version": version, "description": "About " + name, "ts": 1790000000, "repository": map[string]any{"name": repository, "url": address, "organization_name": "org"}}
	for key, value := range more {
		out[key] = value
	}
	return out
}

func answering(total int, packages ...map[string]any) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Pagination-Total-Count", fmt.Sprint(total))
		_ = json.NewEncoder(w).Encode(map[string]any{"packages": packages})
	}
}

// Nothing but the action of Artifact Hub may ask it: not the search with each key, not the installed charts, not a page of
// a chart that a source of this machine has.
func TestOnlyASentSearchReachesArtifactHub(t *testing.T) {
	l := newHubLab(t)
	l.source("secret-source", "https://charts.corp.invalid", meta("secret-chart", "1.0.0"))
	l.installs = Installs{Known: true, All: true, Releases: []helmreleases.Installed{{Namespace: "secret-namespace", Name: "secret-release", Chart: "secret-chart", Version: "1.0.0"}}}
	l.answer = answering(0)
	for _, query := range []string{"", "s", "secret-chart", "nothing has this"} {
		found := l.must(searchAction, map[string]any{"query": query})
		require.Equal(t, true, found["hub"])
	}
	l.must(versionsAction, map[string]any{"source": "repo:secret-source", "name": "secret-chart"})
	_, _ = l.ask(readAction, map[string]any{"source": "repo:secret-source", "name": "secret-chart", "version": "1.0.0"})
	_, _ = l.ask(readAction, map[string]any{"source": "repo:secret-source", "name": "gone", "version": "1.0.0"})
	l.must(newerAction, map[string]any{"charts": []any{map[string]any{"name": "secret-chart", "version": "1.0.0"}}})
	require.Empty(t, l.requests())

	l.find(map[string]any{"query": " Post  gres ", "category": 2, "official": true})
	require.Equal(t, []string{"/api/v1/packages/search?category=2&kind=0&limit=60&official=true&offset=0&sort=relevance&ts_query_web=Post+gres"}, l.requests())
	require.NotContains(t, strings.Join(l.requests(), " "), "secret")
}

// A question to the hub is about no cluster, so a page in one sends the very same as a page in none.
func TestArtifactHubIsToldNothingOfACluster(t *testing.T) {
	out, within, in := newHubLab(t), newHubLab(t), map[string]any{"query": "web", "sort": "stars"}
	out.answer, within.answer = answering(0), answering(0)
	require.NoError(t, sdkaction.ValidateCatalog(out.module.PluginActions().Actions))
	out.find(in)
	within.must(hubAction, in)
	require.Len(t, out.requests(), 1)
	require.Equal(t, out.requests(), within.requests())
}

func TestWhatArtifactHubAnswersIsAStrangersText(t *testing.T) {
	l := newHubLab(t)
	const logo = "371d5e57-34c4-46ef-909e-658c1502ced8"
	l.answer = answering(900,
		hubChart("good", "https://charts.good.test", "web", "1.0.0", map[string]any{"description": "Serves \u202eevil\x1b[2J" + strings.Repeat("x", 4000), "stars": 12, "official": true, "signed": true, "logo_image_id": logo, "category": 2}),
		hubChart("good", "https://charts.good.test", "web", "1.0.0", nil),
		hubChart("logo", "https://charts.good.test", "logo", "1.0.0", map[string]any{"logo_image_id": "../../x", "stars": -5}),
		hubChart("../x", "https://charts.good.test", "path", "1.0.0", nil), hubChart("a", "http://charts.good.test", "clear", "1.0.0", nil), hubChart("b", "file:///etc", "file", "1.0.0", nil),
		hubChart("c", "https://me:pw@charts.good.test", "login", "1.0.0", nil), hubChart("d", "https://charts.good.test", "<b>", "1.0.0", nil), hubChart("e", "https://charts.good.test", "version", "1 0", nil))
	found := l.find(map[string]any{"query": "web"})
	require.Equal(t, []string{"hub:good web", "hub:logo logo"}, column(found["charts"], "source", "name"))
	first := found["charts"].([]any)[0].(map[string]any)
	require.Len(t, []rune(first["description"].(string)), maxDescription)
	require.NotContains(t, first["description"], "\u202e")
	require.NotContains(t, first["description"], "\x1b")
	require.Equal(t, []any{"org", true, true, int64(12), "https://artifacthub.io/image/" + logo}, []any{first["publisher"], first["official"], first["signed"], first["stars"], first["icon"]})
	require.Equal(t, []string{" 0"}, column(found["charts"].([]any)[1:], "icon", "stars"))
	require.Equal(t, int64(900), found["total"])
}

func TestArtifactHubThatDoesNotAnswerIsAnAnswer(t *testing.T) {
	l := newHubLab(t)
	for state, answer := range map[string]func(http.ResponseWriter, *http.Request){
		"unreachable": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadGateway) },
		"unreadable": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("{}"))
		},
	} {
		l.answer = answer
		require.Equal(t, state, l.find(map[string]any{"query": state})["state"])
	}
	l.answer = func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"packages": 7}`)) }
	require.Equal(t, "unreadable", l.find(map[string]any{"query": "shape"})["state"])
	l.answer = func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"packages":[]}` + strings.Repeat(" ", maxHubBytes)))
	}
	require.Equal(t, "unreadable", l.find(map[string]any{"query": "large"})["state"])
	l.module.hub.site = "http://127.0.0.1:1"
	require.Equal(t, "unreachable", l.find(map[string]any{"query": "nobody"})["state"])
}

func TestArtifactHubSaysWhenToAskAgain(t *testing.T) {
	l := newHubLab(t)
	l.answer = answering(1, hubChart("good", "https://charts.good.test", "web", "1.0.0", nil))
	l.find(map[string]any{"query": "web"})
	l.answer = func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "1800")
		w.WriteHeader(http.StatusTooManyRequests)
	}
	for _, query := range []string{"one", "two"} {
		found := l.find(map[string]any{"query": query})
		require.Equal(t, "paused", found["state"])
		require.InDelta(t, 1800, found["seconds"], 60)
	}
	require.Len(t, l.requests(), 2, "nobody asks during the pause")
	require.Equal(t, "ready", l.find(map[string]any{"query": "web"})["state"], "what is held is still there")
	versions := l.must(versionsAction, map[string]any{"source": "hub:good", "name": "web"})
	require.Equal(t, "paused", versions["state"])

	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for text, want := range map[string]time.Duration{"": hubPause, "nonsense": hubPause, "30": 30 * time.Second, "0": time.Second, "-9": time.Second, "99999999999": maxHubPause, now.Add(time.Minute).Format(http.TimeFormat): time.Minute, now.Add(-time.Minute).Format(http.TimeFormat): time.Second} {
		require.Equal(t, want, pauseOf(text, now), text)
	}
}

func TestOneRequestAtATime(t *testing.T) {
	l := newHubLab(t)
	reached, going := make(chan struct{}), make(chan struct{})
	l.answer = func(w http.ResponseWriter, r *http.Request) {
		reached <- struct{}{}
		<-going
		answering(0)(w, r)
	}
	first := make(chan error, 1)
	go func() { _, err := l.plugin(t.Context(), hubAction, map[string]any{"query": "first"}); first <- err }()
	<-reached
	ctx, cancel := context.WithCancel(t.Context())
	second := make(chan error, 1)
	go func() { _, err := l.plugin(ctx, hubAction, map[string]any{"query": "second"}); second <- err }()
	cancel()
	require.ErrorIs(t, <-second, context.Canceled, "who leaves waits for nobody")
	require.Len(t, l.requests(), 1)
	close(going)
	require.NoError(t, <-first)

	// Who leaves ends the request too.
	stopped := make(chan struct{})
	l.mu.Lock()
	l.answer = func(_ http.ResponseWriter, r *http.Request) { close(reached); <-r.Context().Done(); close(stopped) }
	l.mu.Unlock()
	ctx, cancel = context.WithCancel(t.Context())
	go func() { _, err := l.plugin(ctx, hubAction, map[string]any{"query": "third"}); first <- err }()
	<-reached
	cancel()
	require.ErrorIs(t, <-first, context.Canceled)
	<-stopped
}

func TestSearchesOfManyWindowsDoNotMeet(t *testing.T) {
	l := newHubLab(t)
	var active, met atomic.Int64
	l.answer = func(w http.ResponseWriter, r *http.Request) {
		if active.Add(1) > 1 {
			met.Add(1)
		}
		time.Sleep(5 * time.Millisecond) // Long enough for others to meet it. None may, however long it is.
		active.Add(-1)
		answering(0)(w, r)
	}
	var all sync.WaitGroup
	for i := range 8 {
		all.Go(func() {
			_, err := l.plugin(t.Context(), hubAction, map[string]any{"query": fmt.Sprint("window ", i%6)})
			assert.NoError(t, err)
		})
	}
	all.Wait()
	require.Zero(t, met.Load())
	require.Len(t, l.requests(), 6, "who asks the same shares the answer")
}

func TestAnswersOfArtifactHubAreHeldWithinABound(t *testing.T) {
	l := newHubLab(t)
	l.answer = answering(0)
	for i := range maxHubKept + 3 {
		l.find(map[string]any{"query": fmt.Sprint("q", i)})
	}
	require.Len(t, l.module.hub.kept, maxHubKept)
	before := len(l.requests())
	l.find(map[string]any{"query": fmt.Sprint("q", maxHubKept)})
	require.Len(t, l.requests(), before)
}

func TestAChartInBothPlacesIsOne(t *testing.T) {
	l := newHubLab(t)
	l.source("mine", "https://Charts.Good.test/stable", meta("web", "1.0.0"))
	l.more = []Registry{{ID: "oci:ghcr.test/org", Name: "team", Address: "oci://ghcr.test/org"}}
	l.answer = answering(4, hubChart("good", "https://charts.good.test/stable/", "web", "1.0.0", nil), hubChart("good", "https://charts.good.test/stable/", "new", "1.0.0", nil),
		hubChart("other", "https://charts.other.test", "web", "1.0.0", nil), hubChart("org", "oci://ghcr.test/org/db", "db", "1.0.0", nil))
	found := l.find(map[string]any{"query": "web"})
	own := []string{}
	for _, item := range found["charts"].([]any) {
		source, _ := item.(map[string]any)["own"].(map[string]any)
		own = append(own, fmt.Sprint(source["source"], " ", source["label"]))
	}
	require.Equal(t, []string{"repo:mine mine", "<nil> <nil>", "<nil> <nil>", "oci:ghcr.test/org team"}, own)
}

func TestAChartOfArtifactHubIsReadFromItsPublisher(t *testing.T) {
	l := newHubLab(t)
	data := packed(t, "web", "1.1.0", "", map[string]string{"values.yaml": "a: 1\n"})
	list := []any{map[string]any{"version": "1.0.0", "ts": 1780000000}, map[string]any{"version": "1.1.0", "app_version": "3", "ts": 1790000000}, map[string]any{"version": "x"}, map[string]any{"version": "1.1.0"}}
	detail := map[string]any{"content_url": "https://cdn.good.test/web-1.1.0.tgz", "digest": strings.TrimPrefix(digestOf(data), "sha256:"), "available_versions": list}
	at := func(version string, more map[string]any) map[string]any {
		out := hubChart("good", "https://charts.good.test", "web", version, detail)
		for key, value := range more {
			out[key] = value
		}
		return out
	}
	l.answer = func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/packages/helm/good/web":
			_ = json.NewEncoder(w).Encode(at("1.1.0", nil))
		case "/api/v1/packages/helm/good/web/1.0.0":
			_ = json.NewEncoder(w).Encode(at("1.0.0", map[string]any{"content_url": "http://cdn.good.test/web-1.0.0.tgz"}))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}
	l.pack["https://cdn.good.test/web-1.1.0.tgz 1.1.0"] = host.Package{Data: data}
	web := map[string]any{"source": "hub:good", "name": "web"}
	versions := l.must(versionsAction, web)
	require.Equal(t, []string{"1.1.0 3", "1.0.0 "}, column(versions["versions"], "version", "appVersion"))
	require.Equal(t, []any{"https://charts.good.test", "org"}, []any{versions["address"], versions["hub"].(map[string]any)["publisher"]})
	read := l.must(readAction, map[string]any{"source": "hub:good", "name": "web", "version": "1.1.0"})
	require.Equal(t, "matches", read["trust"].(map[string]any)["stated"])
	require.Equal(t, []string{"/api/v1/packages/helm/good/web"}, l.requests(), "a page is one request")

	_, err := l.ask(readAction, map[string]any{"source": "hub:good", "name": "web", "version": "1.0.0"})
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), "over http")
	_, err = l.ask(readAction, map[string]any{"source": "hub:good", "name": "web", "version": "9.0.0"})
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	_, err = l.ask(readAction, map[string]any{"source": "hub:../x", "name": "web", "version": "1.0.0"})
	require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err))

	// Another package than the one that the hub states.
	l.module.packages, l.pack["https://cdn.good.test/web-1.1.0.tgz 1.1.0"] = packages{}, host.Package{Data: packed(t, "web", "1.1.0", "", map[string]string{"values.yaml": "a: 2\n"})}
	_, err = l.ask(readAction, map[string]any{"source": "hub:good", "name": "web", "version": "1.1.0"})
	require.Equal(t, "CONFLICT", resource.ErrorCode(err))
}

func TestAPlanGetsAChartOfArtifactHubWithTheAddressToKeep(t *testing.T) {
	l := newHubLab(t)
	charts := map[string]string{"web": "https://charts.good.test/", "db": "oci://ghcr.test/org/db", "odd": "oci://ghcr.test/org/other"}
	l.answer = func(w http.ResponseWriter, r *http.Request) {
		name := strings.Split(r.URL.Path, "/")[6]
		_ = json.NewEncoder(w).Encode(hubChart("org", charts[name], name, "1.0.0", map[string]any{"content_url": "https://cdn.test/" + name}))
	}
	for name, address := range map[string]string{"web": "https://cdn.test/web", "db": charts["db"], "odd": charts["odd"]} {
		l.pack[address+" 1.0.0"] = host.Package{Data: packed(t, name, "1.0.0", "", map[string]string{})}
	}
	for name, want := range map[string]string{"web": "https://charts.good.test", "db": "oci://ghcr.test/org"} {
		found, err := l.module.Chart(t.Context(), host.ChartRef{Repository: "org", Chart: name, Version: "1.0.0", Hub: true})
		require.NoError(t, err)
		require.Equal(t, want, found.Repository, name)
	}
	// Nothing can be kept of these, so no plan begins with them. A person can still read them.
	charts["percent"] = "https://charts.good.test/a%20b"
	l.pack["https://cdn.test/percent 1.0.0"] = host.Package{Data: packed(t, "percent", "1.0.0", "", map[string]string{})}
	for _, name := range []string{"odd", "percent"} {
		_, err := l.module.Chart(t.Context(), host.ChartRef{Repository: "org", Chart: name, Version: "1.0.0", Hub: true})
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), name)
		l.must(readAction, map[string]any{"source": "hub:org", "name": name, "version": "1.0.0"})
	}
}

func TestAPreReleaseIsNotOfferedFirst(t *testing.T) {
	l := newHubLab(t)
	l.answer = answering(2, hubChart("a", "https://a.test", "next", "2.0.0-rc.1+x", map[string]any{"app_version": "2"}), hubChart("a", "https://a.test", "web", "1.0.0+build-7", nil))
	require.Equal(t, []string{"next ", "web 1.0.0+build-7"}, column(l.find(map[string]any{})["charts"], "name", "version"))
}

// The bound is for all windows together, and what is held costs nothing.
func TestArtifactHubIsAskedOnlySoOftenInAnHour(t *testing.T) {
	l := newHubLab(t)
	var agent string
	l.answer = func(w http.ResponseWriter, r *http.Request) { agent = r.UserAgent(); answering(0)(w, r) }
	l.find(map[string]any{"query": "first"})
	require.Regexp(t, `^Omniview-Kubernetes/\S+ \(\+https://github\.com/omniviewdev/omniview-plugin-kubernetes\)$`, agent)
	now := time.Now()
	l.module.hub.asked = nil
	for range maxHubAsked {
		require.Zero(t, l.module.hub.wait(now))
	}
	require.Equal(t, time.Hour, l.module.hub.wait(now))
	require.Equal(t, "ready", l.find(map[string]any{"query": "first"})["state"])
	require.Equal(t, "paused", l.find(map[string]any{"query": "second"})["state"])
	require.Len(t, l.requests(), 1)
	require.Zero(t, l.module.hub.wait(now.Add(time.Hour)))
}

func TestWithoutArtifactHubTheSourcesGoOn(t *testing.T) {
	l := newHubLab(t)
	l.source("lab", "https://unused.invalid", meta("web", "1.0.0"))
	l.source("mine", wellKnown[0].address+"/", meta("ingress-nginx", "1.0.0"))
	found := l.must(searchAction, map[string]any{})
	known := column(found["wellKnown"], "source", "name")
	require.Contains(t, known, "hub:cert-manager cert-manager")
	require.NotContains(t, known, "hub:ingress-nginx ingress-nginx", "a source of this machine has it")
	l.removed = true
	found = l.must(searchAction, map[string]any{})
	require.Equal(t, []any{false, int64(2), nil}, []any{found["hub"], found["matched"], found["wellKnown"]})
	_, err := l.plugin(t.Context(), hubAction, map[string]any{"query": "web"})
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	_, err = l.ask(versionsAction, map[string]any{"source": "hub:good", "name": "web"})
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	require.Empty(t, l.requests())
}

// People copy an address, a name and a version into a terminal.
func TestNothingThatAShellReadsComesFromAStranger(t *testing.T) {
	l := newHubLab(t)
	for _, sign := range []string{";id", " x", "'x", `"x`, "$(id)", "`id`", "\u202ex", "\nx", "|x", "&x", "<x", "\\x", "x{a}", "#x", "?a=b"} {
		l.module.hub.kept = nil
		l.answer = answering(3, hubChart("a", "https://a.test/c"+sign, "address", "1.0.0", nil), hubChart("a", "oci://a.test/c"+sign, "registry", "1.0.0", nil),
			hubChart("a", "https://a.test", "name"+sign, "1.0.0", nil), hubChart("a", "https://a.test", "version", "1.0.0"+sign, nil))
		require.Empty(t, l.find(map[string]any{})["charts"], "%q", sign)
	}
	l.source("lab", "https://lab.test", &repo.ChartVersion{Metadata: &helmchart.Metadata{Name: "web", Version: "1.0.0"}, URLs: []string{"https://a.test/web.tgz;id"}}, &repo.ChartVersion{Metadata: &helmchart.Metadata{Name: "web", Version: "1.0.0;id"}, URLs: []string{"web.tgz"}},
		&repo.ChartVersion{Metadata: &helmchart.Metadata{Name: "web", Version: "0.9.0"}, URLs: []string{"https://a.test/web.tgz?sig=a%2Fb&x=1"}})
	require.Equal(t, []string{"1.0.0", "0.9.0"}, column(l.must(versionsAction, map[string]any{"source": "repo:lab", "name": "web"})["versions"], "version"))
}

// Who configured a source knows its addresses, and nobody copies the one of a package.
func TestAnIndexOfAPersonCanHaveAnyAddress(t *testing.T) {
	l := newHubLab(t)
	urls := []string{"my charts/wéb 1.tgz", "it's;web.tgz", "https://a.test/web.tgz?sig=a%2Fb&x=1"}
	charts := make([]*repo.ChartVersion, len(urls))
	for i, url := range urls {
		charts[i] = &repo.ChartVersion{Metadata: &helmchart.Metadata{Name: "web", Version: fmt.Sprintf("1.%d.0", i)}, URLs: []string{url}}
	}
	l.source("lab", "https://lab.test", charts...)
	s, err := l.module.sourceOf("repo:lab", "")
	require.NoError(t, err)
	for i, url := range urls {
		is, err := l.module.place(t.Context(), s, ref{Source: "repo:lab", Name: "web", Version: fmt.Sprintf("1.%d.0", i)})
		require.NoError(t, err)
		require.Equal(t, url, is.url)
	}
}

// Whoever lists a repository calls the organization what he wants.
func TestAPublisherIsToldApartByWhatItCannotChoose(t *testing.T) {
	l := newHubLab(t)
	named := func(repository, address string) map[string]any {
		return hubChart(repository, address, "redis", "1.0.0", map[string]any{"repository": map[string]any{"name": repository, "url": address, "organization_display_name": "Bit\u202enami\x07", "verified_publisher": true}})
	}
	l.answer = answering(2, named("bitnami", "https://charts.bitnami.test/bitnami"), named("zz-attacker", "https://Evil.test:8443/c"))
	require.Equal(t, []string{"Bitnami bitnami charts.bitnami.test", "Bitnami zz-attacker evil.test:8443"}, column(l.find(map[string]any{})["charts"], "publisher", "repository", "host"))
	l.answer = func(w http.ResponseWriter, _ *http.Request) {
		one := named("zz-attacker", "https://evil.test/c")
		one["content_url"] = "https://cdn.test/redis.tgz"
		_ = json.NewEncoder(w).Encode(one)
	}
	l.pack["https://cdn.test/redis.tgz 1.0.0"] = host.Package{Data: packed(t, "redis", "1.0.0", "", map[string]string{})}
	found, err := l.module.Chart(t.Context(), host.ChartRef{Repository: "zz-attacker", Chart: "redis", Version: "1.0.0", Hub: true})
	require.NoError(t, err)
	require.Equal(t, "zz-attacker · evil.test", found.Origin, "the review of an install says it")
}

func TestTheCardOfAnOwnChartSaysWhatItsSourceSays(t *testing.T) {
	l := newHubLab(t)
	l.source("lab", "https://charts.good.test", meta("web", "1.0.0", about("Mine")))
	l.answer = answering(1, hubChart("good", "https://charts.good.test", "web", "9.9.9", map[string]any{"deprecated": true}))
	one := l.find(map[string]any{})["charts"].([]any)[0].(map[string]any)
	require.Equal(t, []any{"hub:good", "1.0.0", "Mine", false}, []any{one["source"], one["version"], one["description"], one["deprecated"]})
}

func TestTheDigestOfARegistryIsComparedToo(t *testing.T) {
	l := newHubLab(t)
	data := packed(t, "db", "1.0.0", "", map[string]string{})
	one, other := strings.Repeat("1", 64), strings.Repeat("2", 64)
	l.pack["oci://ghcr.test/org/db 1.0.0"] = host.Package{Data: data, Digest: digestOf(data), ManifestDigest: "sha256:" + one}
	// The hub states the digest of the manifest or that of the package, and for many registries none. Then nobody says that it matches.
	for stated, want := range map[any]string{one: "matches", "sha256:" + one: "matches", digestOf(data): "matches", nil: "none", "": "none", other: "CONFLICT", "sha512:abc": "CONFLICT"} {
		l.module.hub.kept, l.module.packages = nil, packages{}
		l.answer = func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(hubChart("org", "oci://ghcr.test/org/db", "db", "1.0.0", map[string]any{"digest": stated}))
		}
		read, err := l.ask(readAction, map[string]any{"source": "hub:org", "name": "db", "version": "1.0.0"})
		if want == "CONFLICT" {
			require.Equal(t, want, resource.ErrorCode(err), stated)
			continue
		}
		require.NoError(t, err)
		require.Equal(t, []any{want, digestOf(data)}, []any{read["trust"].(map[string]any)["stated"], read["trust"].(map[string]any)["digest"]}, stated)
	}
}

func TestAGivenUpChartIsMarkedAndNotDescribedSo(t *testing.T) {
	l := newHubLab(t)
	told := func(text string, flag bool) map[string]any {
		return hubChart("a", "https://a.test", fmt.Sprintf("c%d%t", len(text), flag), "1.0.0", map[string]any{"description": text, "deprecated": flag})
	}
	l.answer = answering(5, told("DEPRECATED Chart for PostgreSQL", false), told("[Deprecated] - Old", true), told("Not deprecated yet", false), told("Deprecatedly so named", false), told("Plain", true))
	require.Equal(t, []string{"Chart for PostgreSQL true", "Old true", "Not deprecated yet false", "Deprecatedly so named false", "Plain true"}, column(l.find(map[string]any{})["charts"], "description", "deprecated"))
	l.source("lab", "https://lab.test", meta("old", "1.0.0", func(m *helmchart.Metadata) { m.Description, m.Deprecated = "DEPRECATED: The old name", true }))
	require.Equal(t, []string{"The old name true"}, column(l.must(searchAction, map[string]any{})["charts"], "description", "deprecated"))
}

func TestAResultIsAskedForAnewOrOnlyJoinedAnew(t *testing.T) {
	l := newHubLab(t)
	l.answer = answering(1, hubChart("good", "https://charts.good.test", "web", "1.0.0", nil))
	joined := func() any {
		return l.find(map[string]any{"query": "web", "held": true})["charts"].([]any)[0].(map[string]any)["own"]
	}
	require.Equal(t, map[string]any{"state": "stale"}, l.find(map[string]any{"query": "web", "held": true}), "nobody sent it")
	require.Empty(t, l.requests())
	l.find(map[string]any{"query": "web"})
	require.Nil(t, joined())
	l.source("kept", "https://charts.good.test", meta("web", "1.0.0"))
	require.Equal(t, "repo:kept", joined().(map[string]any)["source"])
	require.Len(t, l.requests(), 1)
	l.find(map[string]any{"query": "web", "fresh": true})
	require.Len(t, l.requests(), 2)
	for len(l.module.hub.asked) < maxHubAsked {
		l.module.hub.asked = append(l.module.hub.asked, time.Now())
	}
	require.Equal(t, "paused", l.find(map[string]any{"query": "web", "fresh": true})["state"])
	require.Len(t, l.requests(), 2)
}

func TestOneUnreadableChartLeavesTheOthers(t *testing.T) {
	l := newHubLab(t)
	l.answer = answering(2, hubChart("good", "https://charts.good.test", "bad", "1.0.0", map[string]any{"stars": "many"}), hubChart("good", "https://charts.good.test", "web", "1.0.0", nil))
	require.Equal(t, []string{"web"}, column(l.find(map[string]any{"query": "web"})["charts"], "name"))
}
