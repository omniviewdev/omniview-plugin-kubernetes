package helmcharts

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
)

// Artifact Hub, asked with its public API (https://artifacthub.io/docs/api). It learns the words of a search that a person
// sent, and the name and the version of a chart of its own that a person opened. Nothing else asks it: no search of the
// sources, no installed chart and no refresh. Everything that it answers was written by strangers.

const (
	hubPrefix = "hub:"
	hubLabel  = "Artifact Hub"
	hubSite   = "https://artifacthub.io"

	hubTime     = 20 * time.Second
	hubPage     = 60 // The most that it answers.
	maxHubFrom  = 6000
	maxHubBytes = 4 << 20
	// The hub allows its answers to be kept for so long.
	hubFor      = 5 * time.Minute
	maxHubKept  = 32
	maxHubHeld  = 16 << 20
	hubPause    = time.Minute
	maxHubPause = time.Hour
	// maxHubAsked is how many requests all windows send in an hour. The hub states no limit, and blocks who asks too much.
	maxHubAsked  = 120
	hubKubeChart = "0"
)

var (
	hubSource = regexp.MustCompile(`^hub:[a-z0-9][a-z0-9-]{0,99}$`)
	// addressText are the signs of an address of a package.
	addressText  = regexp.MustCompile(`^[A-Za-z0-9:/._~%+@\[\]?&=#,!*()-]+$`)
	plainAddress = regexp.MustCompile(`^[A-Za-z0-9:/._~%+@\[\]-]+$`)
	hubDigest    = regexp.MustCompile(`^(sha256:)?[0-9a-f]{64}$`)
	hubLogo      = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

// hub is the client of Artifact Hub. All windows share it.
type hub struct {
	site   string
	listed func() bool
	client func() (*http.Client, error)
	fetch  func(ctx context.Context, address, version, digest, origin string) (host.Package, error)
	// turn holds one: whoever asks.
	turn chan struct{}

	mu sync.Mutex
	// until is the end of the pause that the hub asked for.
	until time.Time
	// asked are the times of the requests of the last hour.
	asked []time.Time
	kept  []hubAnswer // The newest at the end.
}

type hubAnswer struct {
	path  string
	body  []byte
	total int
	until time.Time
}

func newHub() *hub {
	return &hub{site: hubSite, listed: helm.HubListed, client: helm.PublicClient, fetch: helm.FetchPublic, turn: make(chan struct{}, 1)}
}

const (
	// paused is what the hub answers with until a pause ends.
	paused = "paused"
	// stale is what a question gets that wanted only what is held, when nothing is.
	stale = "stale"
)

// want says where an answer may come from.
type want int

const (
	anyway   want = iota // from what is held, or else from the hub
	afresh               // from the hub alone
	fromHeld             // from what is held alone
)

// hubFault says why the hub gave nothing: notFound, away, unreadable or paused.
type hubFault struct {
	state string
	left  time.Duration
}

func (f hubFault) Error() string { return "Artifact Hub: " + f.state }

func (f hubFault) seconds() int64 { return int64((f.left + time.Second - 1) / time.Second) }

func (f hubFault) refusal() error {
	switch f.state {
	case notFound:
		return refused("NOT_FOUND", "version", "Artifact Hub has no such version of the chart.")
	case paused:
		return resource.NewError("UNAVAILABLE", fmt.Sprintf("Artifact Hub paused, %d s", f.seconds()))
	case unreadable:
		return resource.NewError("UNAVAILABLE", "Artifact Hub answer not readable.")
	}
	return resource.NewError("UNAVAILABLE", "Artifact Hub is not reachable.")
}

var errHubRemoved = refused("NOT_FOUND", "source", "This source is not configured.")

// ask answers one path of the API, from what is held or from the hub: one request at a time, and none during a pause.
func (h *hub) ask(ctx context.Context, path string, from want) (hubAnswer, error) {
	if !h.listed() {
		return hubAnswer{}, errHubRemoved
	}
	if from != afresh {
		if found, ok := h.held(path); ok {
			return found, nil
		}
	}
	if from == fromHeld {
		return hubAnswer{}, hubFault{state: stale}
	}
	select {
	case h.turn <- struct{}{}:
		defer func() { <-h.turn }()
	case <-ctx.Done():
		return hubAnswer{}, ctx.Err()
	}
	if from != afresh {
		if found, ok := h.held(path); ok { // Who had the turn asked for the same.
			return found, nil
		}
	}
	h.mu.Lock()
	left := h.wait(time.Now())
	h.mu.Unlock()
	if left > 0 {
		return hubAnswer{}, hubFault{paused, left}
	}
	found, err := h.request(ctx, path)
	switch fault := (hubFault{}); {
	case errors.As(err, &fault) && fault.state == paused:
		h.mu.Lock()
		h.until = time.Now().Add(fault.left)
		h.mu.Unlock()
	case err == nil:
		h.hold(found)
	}
	return found, err
}

// wait is how long nobody may ask, and counts a request that may go. It is called with the lock held.
func (h *hub) wait(now time.Time) time.Duration {
	h.asked = slices.DeleteFunc(h.asked, func(at time.Time) bool { return now.Sub(at) >= time.Hour })
	if left := h.until.Sub(now); left > 0 {
		return left
	}
	if len(h.asked) >= maxHubAsked {
		return h.asked[0].Add(time.Hour).Sub(now)
	}
	h.asked = append(h.asked, now)
	return 0
}

func (h *hub) held(path string) (hubAnswer, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	at := slices.IndexFunc(h.kept, func(a hubAnswer) bool { return a.path == path && time.Now().Before(a.until) })
	if at < 0 {
		return hubAnswer{}, false
	}
	return h.kept[at], true
}

func (h *hub) hold(next hubAnswer) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.kept = append(slices.DeleteFunc(h.kept, func(a hubAnswer) bool { return a.path == next.path || !time.Now().Before(a.until) }), next)
	size, from := 0, len(h.kept)
	for i, a := range slices.Backward(h.kept) {
		if size += len(a.body); size > maxHubHeld || len(h.kept)-i > maxHubKept {
			break
		}
		from = i
	}
	h.kept = slices.Delete(h.kept, 0, from)
}

func (h *hub) request(ctx context.Context, path string) (hubAnswer, error) {
	asker := ctx
	ctx, cancel := context.WithTimeout(ctx, hubTime)
	defer cancel()
	away := func() (hubAnswer, error) {
		if asker.Err() != nil {
			return hubAnswer{}, asker.Err()
		}
		return hubAnswer{}, hubFault{state: away}
	}
	client, err := h.client()
	if err != nil {
		return away()
	}
	defer client.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, h.site+path, nil)
	if err != nil {
		return away()
	}
	// Whoever runs the hub can see which program asks, and nothing of the person or the machine.
	request.Header.Set("User-Agent", "Omniview-Kubernetes/"+pluginid.Version+" (+https://github.com/omniviewdev/omniview-plugin-kubernetes)")
	request.Header.Set("Accept", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return away()
	}
	defer func() { _ = response.Body.Close() }()
	switch response.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return hubAnswer{}, hubFault{state: notFound}
	case http.StatusTooManyRequests:
		return hubAnswer{}, hubFault{paused, pauseOf(response.Header.Get("Retry-After"), time.Now())}
	default:
		return away()
	}
	// It answers a path that it does not know with a page.
	if kind, _, _ := strings.Cut(response.Header.Get("Content-Type"), ";"); !strings.EqualFold(strings.TrimSpace(kind), "application/json") {
		return hubAnswer{}, hubFault{state: unreadable}
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxHubBytes+1))
	if err != nil {
		return away()
	}
	if len(body) > maxHubBytes {
		return hubAnswer{}, hubFault{state: unreadable}
	}
	total, err := strconv.Atoi(response.Header.Get("Pagination-Total-Count"))
	if err != nil || total < 0 {
		total = -1
	}
	return hubAnswer{path: path, body: body, total: total, until: time.Now().Add(hubFor)}, nil
}

// pauseOf reads the header Retry-After: seconds or a date.
func pauseOf(text string, now time.Time) time.Duration {
	pause := hubPause
	if seconds, err := strconv.Atoi(strings.TrimSpace(text)); err == nil {
		pause = time.Duration(min(max(seconds, 0), int(maxHubPause/time.Second))) * time.Second
	} else if at, err := http.ParseTime(text); err == nil {
		pause = at.Sub(now)
	}
	return min(max(pause, time.Second), maxHubPause)
}

// hubPackage is what is read of a chart in an answer.
type hubPackage struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Version     string   `json:"version"`
	App         string   `json:"app_version"`
	Deprecated  bool     `json:"deprecated"`
	Signatures  []string `json:"signatures"`
	Signed      bool     `json:"signed"`
	Stars       int64    `json:"stars"`
	Official    bool     `json:"official"`
	Category    int64    `json:"category"`
	Logo        string   `json:"logo_image_id"`
	At          int64    `json:"ts"`
	Repository  struct {
		Name             string `json:"name"`
		Display          string `json:"display_name"`
		URL              string `json:"url"`
		Verified         bool   `json:"verified_publisher"`
		Official         bool   `json:"official"`
		Organization     string `json:"organization_name"`
		OrganizationName string `json:"organization_display_name"`
		User             string `json:"user_alias"`
	} `json:"repository"`
	// Only of one chart.
	Content  string `json:"content_url"`
	Digest   string `json:"digest"`
	Versions []struct {
		Version string `json:"version"`
		App     string `json:"app_version"`
		At      int64  `json:"ts"`
	} `json:"available_versions"`
}

// publicAddress says that an address of a stranger can be the one of a repository. helm.FetchPublic looks where it leads.
// It has only signs that no shell and no reader takes for something else: people copy it.
func publicAddress(text string) bool { return plainAddress.MatchString(text) && packageAddress(text) }

// packageAddress is the same for a package, whose address can have a query.
func packageAddress(text string) bool {
	at, err := url.Parse(text)
	return err == nil && addressText.MatchString(text) && len(text) <= maxAddress && (at.Scheme == "https" || at.Scheme == "oci") && at.Hostname() != "" && at.User == nil
}

func (p hubPackage) good() bool {
	return chartName.MatchString(p.Name) && versionText.MatchString(p.Version) && hubSource.MatchString(hubPrefix+p.Repository.Name) && publicAddress(p.Repository.URL)
}

// icon is the address of the logo, which only the application fetches (facts.IconAddress).
func (p hubPackage) icon() string {
	if !hubLogo.MatchString(p.Logo) {
		return ""
	}
	return facts.IconAddress(hubSite + "/image/" + p.Logo)
}

func hostOf(address string) string {
	at, err := url.Parse(address)
	if err != nil {
		return ""
	}
	return strings.ToLower(at.Host)
}

// facts are what a page says of a chart of the hub beside what it says of any.
func (p hubPackage) facts() map[string]any {
	r := p.Repository
	return map[string]any{
		"publisher": plain(cmp.Or(r.OrganizationName, r.Organization, r.Display, r.User, r.Name), manifests.MaxText), "repository": r.Name, "host": hostOf(r.URL), "verified": r.Verified, "official": p.Official || r.Official,
		"stars": max(p.Stars, 0), "signed": p.Signed || len(p.Signatures) != 0, "icon": p.icon(),
	}
}

type hubQuery struct {
	words, sort string
	category    int
	official    bool
	offset      int
	from        want
}

func hubQueryOf(in map[string]any) (hubQuery, error) {
	q := hubQuery{category: number(in["category"], 0), offset: number(in["offset"], 0)}
	text, _ := in["query"].(string)
	if len(text) > maxQuery {
		return q, refused("INVALID_INPUT", "query", "Search with at most 100 characters.")
	}
	if q.category < 0 || q.category > 11 || q.offset < 0 || q.offset > maxHubFrom {
		return q, refused("INVALID_INPUT", "offset", "Artifact Hub has no such page.")
	}
	q.words = strings.Join(strings.Fields(text), " ")
	q.sort, _ = in["sort"].(string)
	q.official, _ = in["official"].(bool)
	switch {
	case in["fresh"] == true:
		q.from = afresh
	case in["held"] == true:
		q.from = fromHeld
	}
	return q, nil
}

func (q hubQuery) path() string {
	values := url.Values{"kind": {hubKubeChart}, "limit": {strconv.Itoa(hubPage)}, "offset": {strconv.Itoa(q.offset)}, "sort": {"stars"}}
	switch {
	case q.sort == "updated":
		values.Set("sort", "last_updated")
	case q.sort != "stars" && q.words != "":
		values.Set("sort", "relevance")
	}
	if q.words != "" {
		values.Set("ts_query_web", q.words)
	}
	if q.category != 0 {
		values.Set("category", strconv.Itoa(q.category))
	}
	if q.official {
		values.Set("official", "true")
	}
	return "/api/v1/packages/search?" + values.Encode()
}

// hubSearch asks Artifact Hub for charts. That it does not answer is an answer too: the sources of this machine go on.
func (m *Module) hubSearch(ctx context.Context, q hubQuery) (map[string]any, error) {
	answer, err := m.hub.ask(ctx, q.path(), q.from)
	var from struct {
		Packages []json.RawMessage `json:"packages"`
	}
	if err == nil && json.Unmarshal(answer.body, &from) != nil {
		err = hubFault{state: unreadable}
	}
	if fault := (hubFault{}); errors.As(err, &fault) {
		out := map[string]any{"state": fault.state}
		if fault.state == paused {
			out["seconds"] = fault.seconds()
		}
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	sources, err := m.read(ctx)
	if err != nil {
		sources = nil // Then nobody can say that a chart is in one of them.
	}
	charts := make([]any, 0, len(from.Packages))
	seen := make(map[string]bool, len(from.Packages))
	for _, body := range from.Packages[:min(len(from.Packages), hubPage)] {
		var p hubPackage
		if json.Unmarshal(body, &p) != nil {
			continue // One that cannot be read leaves the others.
		}
		id := hubPrefix + p.Repository.Name
		if !p.good() || seen[id+"/"+p.Name] {
			continue
		}
		seen[id+"/"+p.Name] = true
		one := p.facts()
		one["source"], one["name"], one["version"], one["appVersion"] = id, p.Name, p.Version, plain(p.App, manifests.MaxText)
		if number, _, _ := strings.Cut(p.Version, "+"); strings.Contains(number, "-") {
			one["version"], one["appVersion"] = "", "" // A pre-release is offered first by no source, and the hub names no other one here.
		}
		told, gaveUp := givenUp(plain(p.Description, 4*maxDescription))
		one["description"], one["deprecated"], one["created"], one["category"] = shortened(told), p.Deprecated || gaveUp, instant(max(p.At, 0)), p.Category
		if s := m.ownHome(sources, p.Repository.URL, p.Name); s != nil {
			if s.index != nil { // The page of the source says the same.
				maps.Copy(one, match{source: s, chart: s.index.find(p.Name)}.answer())
				one["source"] = id
			}
			one["own"] = map[string]any{"source": s.id, "mark": s.mark, "label": s.label}
		}
		charts = append(charts, one)
	}
	out := map[string]any{"state": ready, "charts": charts, "total": int64(max(answer.total, q.offset+len(from.Packages)))}
	if end := q.offset + hubPage; len(from.Packages) >= hubPage && end < answer.total && end <= maxHubFrom {
		out["next"] = int64(end)
	}
	return out, nil
}

// ownHome is the source of this machine that has a chart of the hub, or nil: the same repository with a chart of this name.
func (m *Module) ownHome(sources []searched, address, name string) *searched {
	for i := range sources {
		s := &sources[i]
		if s.registry() {
			if sameAddress(s.address+"/"+name, address) {
				return s
			}
		} else if s.index != nil && sameAddress(s.address, address) && s.index.find(name) != nil {
			return s
		}
	}
	return nil
}

func sameAddress(a, b string) bool {
	trim := func(text string) string {
		at, err := url.Parse(text)
		if err != nil {
			return text
		}
		return strings.ToLower(at.Scheme+"://"+at.Host) + strings.TrimRight(at.Path, "/")
	}
	return trim(a) == trim(b)
}

// chart asks for one chart, in its newest version without one.
func (h *hub) chart(ctx context.Context, s source, name, version string) (hubPackage, error) {
	// The hub names a chart in its paths in small letters and with one sign.
	base := "/api/v1/packages/helm/" + url.PathEscape(s.name) + "/" + url.PathEscape(strings.ReplaceAll(strings.ToLower(name), "_", "-"))
	read := func(answer hubAnswer) (p hubPackage, err error) {
		if json.Unmarshal(answer.body, &p) != nil {
			return p, hubFault{state: unreadable}
		}
		if !p.good() || p.Name != name || p.Repository.Name != s.name || version != "" && p.Version != version {
			return p, hubFault{state: notFound}
		}
		return p, nil
	}
	if version == "" {
		answer, err := h.ask(ctx, base, anyway)
		if err != nil {
			return hubPackage{}, err
		}
		return read(answer)
	}
	if newest, ok := h.held(base); ok && h.listed() { // A page opens a chart in its newest version, which was just asked for.
		if p, err := read(newest); err == nil {
			return p, nil
		}
	}
	answer, err := h.ask(ctx, base+"/"+url.PathEscape(version), anyway)
	if err != nil {
		return hubPackage{}, err
	}
	return read(answer)
}

func (p hubPackage) list() []version {
	type numbered struct {
		version
		number *semver.Version
	}
	all, seen := make([]numbered, 0, len(p.Versions)), make(map[string]bool, len(p.Versions))
	for _, v := range p.Versions {
		number, err := semver.NewVersion(v.Version)
		if err != nil || !versionText.MatchString(v.Version) || seen[v.Version] {
			continue
		}
		seen[v.Version] = true
		all = append(all, numbered{version{text: v.Version, app: plain(v.App, manifests.MaxText), created: max(v.At, 0), deprecated: p.Deprecated && v.Version == p.Version}, number})
	}
	slices.SortStableFunc(all, func(a, b numbered) int { return b.number.Compare(a.number) })
	out := make([]version, len(all))
	for i, v := range all {
		out[i] = v.version
	}
	return out
}

// hubPlace is where the package of a version of a chart of the hub is.
func (m *Module) hubPlace(ctx context.Context, is place) (place, error) {
	p, err := m.hub.chart(ctx, is.source, is.Name, is.Version)
	if fault := (hubFault{}); errors.As(err, &fault) {
		return is, fault.refusal()
	}
	if err != nil {
		return is, err
	}
	is.url, is.home = p.Content, repositoryOf(p.Repository.URL, p.Name)
	if strings.HasPrefix(p.Repository.URL, "oci://") {
		is.url = p.Repository.URL
	}
	// It states the digest of a package or, of a registry, that of the manifest, or none.
	if stated := strings.ToLower(p.Digest); hubDigest.MatchString(stated) || strings.HasPrefix(is.url, "oci://") {
		is.digest = strings.TrimPrefix(stated, "sha256:")
	}
	if !packageAddress(is.url) {
		return is, resource.NewError("UNSUPPORTED", "Artifact Hub names no address over https or oci for this package.")
	}
	return is, nil
}

// repositoryOf is the address of the repository of a chart. The hub lists each chart of a registry with its own.
func repositoryOf(address, name string) string {
	address = strings.TrimRight(address, "/")
	if strings.HasPrefix(address, "oci://") {
		above, ok := strings.CutSuffix(address, "/"+name)
		if !ok || above == "oci:/" {
			return ""
		}
		return above
	}
	return address
}

// hubChart answers the package of a chart of Artifact Hub, for a plan. Its repository is the one to keep when that plan starts.
func (m *Module) hubChart(ctx context.Context, r host.ChartRef) (host.Package, error) {
	is, err := m.find(ctx, ref{Source: hubPrefix + r.Repository, Name: r.Chart, Version: r.Version})
	if err != nil {
		return host.Package{}, err
	}
	found, err := m.get(ctx, is, false)
	if err != nil {
		return host.Package{}, err
	}
	if helmsources.Keepable(found.Repository) != nil {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The address of this chart cannot be kept as a source, so nothing is installed from it.")
	}
	out := found.Package
	out.Origin = r.Repository // The name that a publisher gives itself is none to trust, so its address is beside this one.
	if host := hostOf(cmp.Or(out.Repository, out.Address)); host != "" {
		out.Origin += " · " + host
	}
	return out, nil
}

// wellKnown are charts that many people use. The list is part of the plugin: nobody is asked for it.
var wellKnown = []struct{ repository, address, name, about string }{
	{"ingress-nginx", "https://kubernetes.github.io/ingress-nginx", "ingress-nginx", "Ingress controller"},
	{"cert-manager", "https://charts.jetstack.io", "cert-manager", "Certificates"},
	{"prometheus-community", "https://prometheus-community.github.io/helm-charts", "kube-prometheus-stack", "Metrics and alerts"},
	{"grafana", "https://grafana.github.io/helm-charts", "grafana", "Dashboards"},
	{"argo", "https://argoproj.github.io/argo-helm", "argo-cd", "Delivery from Git"},
	{"external-secrets-operator", "https://charts.external-secrets.io", "external-secrets", "Secrets from outside stores"},
	{"cloudnative-pg", "https://cloudnative-pg.io/charts", "cloudnative-pg", "PostgreSQL operator"},
	{"strimzi", "https://strimzi.io/charts", "strimzi-kafka-operator", "Kafka operator"},
	{"hashicorp", "https://helm.releases.hashicorp.com", "vault", "Secret store"},
	{"longhorn", "https://charts.longhorn.io", "longhorn", "Block storage"},
	{"harbor", "https://helm.goharbor.io", "harbor", "Image registry"},
	{"cilium", "https://helm.cilium.io", "cilium", "Networking and policies"},
}

// suggested are the well-known charts that no source of this machine has.
func (m *Module) suggested(sources []searched) []any {
	out := make([]any, 0, len(wellKnown))
	for _, one := range wellKnown {
		if !slices.ContainsFunc(sources, func(s searched) bool { return sameAddress(s.address, one.address) }) {
			out = append(out, map[string]any{"source": hubPrefix + one.repository, "name": one.name, "description": one.about})
		}
	}
	return out
}
