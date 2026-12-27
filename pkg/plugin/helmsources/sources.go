// Package helmsources is the one list of where charts come from: the repositories of the Helm client of this machine,
// and the plugin's own: registries that a person added, and repositories of installed charts of Artifact Hub. It reads and writes Helm's own files in Helm's format, so the client sees every
// change, and the reverse.
//
//   - files.go changes repositories.yaml, and logins.go the logins of registries.
//   - ask.go asks a server, and store.go keeps what came of it and the sources that are not in Helm's file.
//   - hub.go lists Artifact Hub and keeps what is installed from it.
//   - follow.go tells what changes, also by the client. actions.go and type.go are what the host sees. A login goes in and never comes out.
package helmsources

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"net/http"
	neturl "net/url"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"
	"oras.land/oras-go/v2/registry/remote/auth"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/state"

	"github.com/omniview/kubernetes/pkg/pluginid"
)

const (
	// staleAfter is the age at which an index is told as old.
	staleAfter = 7 * 24 * time.Hour
	atOnce     = 6
)

// Options are what the rest of the plugin gives.
type Options struct {
	// Client is the HTTP client for an entry and the address that the person chose. It refuses private and link-local
	// addresses that this address leads to, and every one when it has no host, takes no login to another host, and has the certificates of the entry.
	Client func(entry *repo.Entry, chosen *neturl.URL) (*http.Client, error)
	// Refusal names what this client refused: private, linkLocal or redirect.
	Refusal func(error) string
	// MaxIndex is the largest index in bytes that is read.
	MaxIndex int64
	// Store opens the folder of the plugin's own files. Nil: the store of the plugin.
	Store func() (*os.Root, error)
	// Listed is told that a registry answered, for each of its charts that is known by name. It can be missing.
	Listed func(ctx context.Context, reference string)
}

// Manager is the list and what is done with it.
type Manager struct {
	options Options
	store   store
	reading chan struct{}
	tried   attempts

	mu       sync.Mutex
	progress map[string]string // By the id of a source: running, ok, or a cause.
	running  int
	counts   map[string]counted
	changed  chan struct{} // Closed at the next change.
	// heldBack are the addresses that asked for a login and did not get it, by the id of a source.
	heldBack map[string]allowance
}

// noCredential asks with the login that is configured.
var noCredential = auth.EmptyCredential

// OpenStore opens the folder of the plugin's own files.
func OpenStore() (*os.Root, error) {
	root, err := state.OpenPluginRoot(pluginid.ID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	return state.OpenDirectory(root, "store", true)
}

func New(options Options) *Manager {
	if options.Store == nil {
		options.Store = OpenStore
	}
	return &Manager{options: options, store: store{open: options.Store}, reading: make(chan struct{}, 1), progress: map[string]string{}, counts: map[string]counted{}, heldBack: map[string]allowance{}, changed: make(chan struct{})}
}

// configured is one source. Its entry can hold a login: only facts makes something of it that goes out.
type configured struct {
	id, kind  string
	entry     repo.Entry
	plainHTTP bool
	// helm and own say which list has it.
	helm, own bool
	// named says that the person called it a registry. Otherwise the server has to say so.
	named bool
	// label is the name to show, when the one of the entry has more in it.
	label string
	// stranger says that Artifact Hub named the address, and no person.
	stranger bool
	// charts are those of a registry that are known by name.
	charts []string
}

// address can have a token in its path, so it goes to no window and no agent. shown does, and clear to the person alone.
func (c configured) address() string { return openAddress(c.entry.URL) }
func (c configured) shown() string   { return PublicAddress(c.entry.URL) }
func (c configured) clear() string   { return personAddress(c.entry.URL) }
func (c configured) place() string   { return strings.TrimSuffix(c.host()+"/"+c.path(), "/") }

// connection is everything that decides where a login goes, and over what.
type connection struct {
	kind, address, ca, cert, key  string
	insecure, plainHTTP, allHosts bool
}

func (c configured) connection() connection {
	return connection{c.kind, c.address(), c.entry.CAFile, c.entry.CertFile, c.entry.KeyFile, c.entry.InsecureSkipTLSverify, c.plainHTTP, c.entry.PassCredentialsAll}
}

func (c configured) host() string {
	parsed, err := neturl.Parse(c.entry.URL)
	if err != nil {
		return ""
	}
	return strings.ToLower(parsed.Host)
}
func (c configured) path() string {
	parsed, err := neturl.Parse(c.entry.URL)
	if err != nil {
		return ""
	}
	return strings.Trim(parsed.Path, "/")
}

func (c configured) hasLogin() bool {
	username, password := loginOf(c.entry)
	return username != "" || password != ""
}

// revision changes when the person or the Helm client changes the source. It is made of what is no secret.
func (c configured) revision() string {
	open := c.entry
	open.URL, open.Username, open.Password = c.address(), "", ""
	data, _ := json.Marshal([]any{open, c.plainHTTP, c.hasLogin()}) //nolint:errchkjson // Texts and booleans.
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:12])
}

// IDOf is the id of the source that an entry of Helm's file is.
func IDOf(entry *repo.Entry) string { return fromEntry(*entry).id }

func fromEntry(entry repo.Entry) configured {
	if registry.IsOCI(entry.URL) {
		out := configured{kind: registryKind, entry: entry, helm: true, named: true}
		out.id = idOfRegistry(out.place())
		out.plainHTTP = plainByDefault(out)
		return out
	}
	return configured{id: "repo:" + entry.Name, kind: repositoryKind, entry: entry, helm: true}
}

func fromOwn(held ownSource) configured {
	name, label := held.Name, ""
	if !registry.IsOCI(held.Address) {
		// Helm can have a repository of the same name. The two are never one, so this one has its address in its name.
		label = held.Name
		name += "~hub" + AddressMark(held.Address)[:12]
	}
	out := fromEntry(repo.Entry{Name: name, URL: held.Address, CAFile: held.CAFile, CertFile: held.CertFile, KeyFile: held.KeyFile, InsecureSkipTLSverify: held.Insecure})
	out.helm, out.own, out.plainHTTP, out.label, out.stranger, out.charts = false, true, held.PlainHTTP, label, held.Hub, held.Charts
	return out
}

// title is the name that a person knows.
func (c configured) title() string { return cmp.Or(c.label, c.entry.Name) }

// plainByDefault is the rule of the Docker client: a registry on this machine has no certificate, unless somebody says
// something of its certificate.
func plainByDefault(c configured) bool {
	parsed, err := neturl.Parse(c.entry.URL)
	return err == nil && onThisMachine(parsed.Hostname()) && c.entry.CAFile == "" && c.entry.CertFile == "" && !c.entry.InsecureSkipTLSverify
}

// all reads both lists. A source in both is one, with the certificates and the name that Helm has.
func (m *Manager) all() ([]configured, stored, error) {
	held, ownErr := m.store.read()
	data, err := readFile(cli.New().RepositoryConfig)
	if err != nil {
		return nil, held, errUnreadable
	}
	file, err := readRepositories(data)
	if err != nil {
		return nil, held, err
	}
	out, at := make([]configured, 0, len(file.Repositories)+len(held.Registries)), map[string]int{}
	add := func(source configured) {
		if before, ok := at[source.id]; ok {
			if source.own {
				out[before].own = true
				out[before].plainHTTP = out[before].plainHTTP || source.plainHTTP
			}
			return
		}
		at[source.id] = len(out)
		out = append(out, source)
	}
	for _, entry := range file.Repositories {
		add(fromEntry(*entry))
	}
	for _, held := range held.Registries {
		add(fromOwn(held))
	}
	for _, source := range ownBeside(held, file.Repositories) {
		add(source)
	}
	for _, one := range held.ofHub.Kept {
		if source := fromOwn(one); source.kind == registryKind {
			add(source)
		}
	}
	slices.SortStableFunc(out, func(a, b configured) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.title()), strings.ToLower(b.title())), strings.Compare(a.id, b.id))
	})
	if ownErr != nil && len(out) == 0 && !missingStore(m.options.Store) {
		return nil, held, ownErr
	}
	return out, held, nil
}

// missingStore says that the plugin has no folder of its own, as when it does not run in a host.
func missingStore(open func() (*os.Root, error)) bool {
	root, err := open()
	if err != nil {
		return true
	}
	_ = root.Close()
	return false
}

func (m *Manager) find(id string) (configured, stored, error) {
	list, held, err := m.listed()
	if err != nil {
		return configured{}, held, err
	}
	for _, source := range list {
		if source.id == id {
			return source, held, nil
		}
	}
	return configured{}, held, resource.NewError("NOT_FOUND", "This source is not configured any more.")
}

// Registry is a registry of the list. Its address is one to show. Chart is the name of the one chart that it is, where the
// address is that of a chart.
type Registry struct{ ID, Name, Address, Chart string }

// chartOf is the name of the chart that a registry source is itself, as its last answer about charts said, or nothing.
func chartOf(source configured, last check) string {
	if !last.Itself || last.Address != source.address() {
		return ""
	}
	return path.Base(source.path())
}

// KnowChart remembers that the address of a registry source is that of one chart, for who found it out. It says whether
// there is such a source.
func (m *Manager) KnowChart(id string) bool {
	source, held, err := m.find(id)
	if err != nil || source.kind != registryKind {
		return false
	}
	last := held.Checks[id]
	if last.Address != source.address() {
		last = check{Address: source.address()}
	}
	last.Itself = true
	m.store.remember(id, last)
	m.tell()
	return true
}

// Registries are those of both lists that could be read. whole says that these are all.
func (m *Manager) Registries() (out []Registry, whole bool) {
	list, _, err := m.all()
	held, own := m.store.read()
	whole = err == nil && (own == nil || missingStore(m.options.Store))
	for _, source := range list {
		if source.kind == registryKind {
			out = append(out, Registry{source.id, source.entry.Name, source.shown(), chartOf(source, held.Checks[source.id])})
		}
	}
	return out, whole
}

// Whole answers the address of a chart in a registry for one that begins with the id of a source, in which a part of the
// path can be masked. The answer goes to no window and no agent. ok is false when no source has the id.
func (m *Manager) Whole(reference string) (whole string, ok bool) {
	if !strings.Contains(reference, mask) {
		return reference, true
	}
	list, _, err := m.all()
	if err != nil {
		return "", false
	}
	for _, source := range list {
		if source.kind != registryKind {
			continue
		}
		if reference == "oci://"+strings.TrimPrefix(source.id, "oci:") { // It is itself the chart.
			return "oci://" + source.place(), true
		}
		if chart, found := strings.CutPrefix(reference, "oci://"+strings.TrimPrefix(source.id, "oci:")+"/"); found {
			return "oci://" + source.place() + "/" + chart, true
		}
	}
	return "", false
}

// speaksFor says whether a chart below the address of a registry is one of this source. Artifact Hub names a registry by the
// charts that were installed from it, and what a person has beside them is not of its choice.
func (c configured) speaksFor(chart string) bool {
	return !c.stranger || len(c.charts) == 0 || len(c.charts) >= maxCharts || slices.Contains(c.charts, chart)
}

// Access is how a chart in a registry is fetched.
type Access struct {
	// Entry has the certificates of the closest source above it. It is nil when no source has it.
	Entry     *repo.Entry
	PlainHTTP bool
	// Login says that a stored login may go along. It may not when it would go to another machine without encryption, nor to
	// a source that Artifact Hub named: what is listed there is public.
	Login bool
	// Stranger says that Artifact Hub named the address of the source, so no private one is asked.
	Stranger bool
}

func (m *Manager) Access(reference string) Access {
	parsed, err := neturl.Parse(reference)
	if err != nil {
		return Access{}
	}
	here := onThisMachine(parsed.Hostname()) // As the Docker client does: a registry on this machine has no certificate.
	out := Access{PlainHTTP: here, Login: true}
	list, _, err := m.all()
	// Without the plugin's own file nobody knows whether Artifact Hub named this address.
	if _, unread := m.store.read(); unread != nil && !missingStore(m.options.Store) {
		out.Stranger = true
	}
	if err != nil {
		return out
	}
	wanted, wrong := readAddress(reference)
	if wrong != "" {
		return out
	}
	longest := -1
	for _, source := range list {
		place := source.place()
		if source.kind != registryKind || !strings.HasPrefix(wanted.place()+"/", place+"/") || len(place) <= longest || !source.speaksFor(strings.TrimPrefix(wanted.place(), place+"/")) {
			continue
		}
		found := source.entry
		out, longest = Access{Entry: &found, PlainHTTP: source.plainHTTP, Login: !source.stranger && (here || !source.plainHTTP), Stranger: source.stranger}, len(place)
	}
	return out
}

// counted is the number of charts in one state of a file.
type counted struct {
	at    time.Time
	size  int64
	total *int
}

// count reads how many charts the index has out of the list that Helm writes beside it. A count needs no index in memory.
func (m *Manager) count(files cached, info os.FileInfo) *int {
	m.mu.Lock()
	last, ok := m.counts[files.index]
	m.mu.Unlock()
	if ok && last.at.Equal(info.ModTime()) && last.size == info.Size() {
		return last.total
	}
	next := counted{at: info.ModTime(), size: info.Size()}
	if data, err := readFile(files.charts); err == nil && data != nil {
		total := bytes.Count(data, []byte("\n"))
		next.total = &total
	} else if info.Size() <= m.options.MaxIndex {
		if names, err := m.readIndex(context.Background(), files.index); err == nil {
			total := len(names)
			next.total = &total
		}
	}
	m.mu.Lock()
	m.counts[files.index] = next
	m.mu.Unlock()
	return next.total
}

// around is what the facts of one source need of the others.
type around struct {
	checks map[string]check
	logins loginFiles
	looks  map[string]string // The first name of each look.
	hosts  map[string]int    // How many sources have the login of a registry.
	now    time.Time

	allowed  map[string][]allowance
	heldBack map[string]allowance
}

func (m *Manager) surrounding(list []configured, held stored) around {
	m.mu.Lock()
	heldBack := maps.Clone(m.heldBack)
	m.mu.Unlock()
	out := around{checks: held.Checks, allowed: held.Allowed, heldBack: heldBack, logins: openLogins(), looks: make(map[string]string, len(list)), hosts: map[string]int{}, now: time.Now()}
	for _, source := range list {
		if name := look(source.title()); out.looks[name] == "" {
			out.looks[name] = source.title()
		}
		if source.kind == registryKind && !source.hasLogin() {
			out.hosts[serverOf(source.host())]++
		}
	}
	return out
}

// placeFor says where a new login of a source goes, in the words that the host shows when it asks.
func placeFor(source configured, files loginFiles) (helper, words string) {
	if source.kind == repositoryKind || source.hasLogin() {
		return "", "Plain text in repositories.yaml"
	}
	if known := files.of(source.host()); known.next != "" {
		return known.next, "Credential helper " + known.next
	}
	return "", "Plain text in registry/config.json"
}

func instant(at time.Time) string {
	if at.IsZero() {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}

// facts are what goes to a window or an agent. No login, no user name and no path of a file is among them.
func (m *Manager) facts(source configured, by around) map[string]any {
	known := login{state: noLogin}
	switch {
	case source.hasLogin():
		known = login{state: storedLogin, place: "repositories", plain: true}
	case source.kind == registryKind:
		known = by.logins.of(source.host())
	}
	last := by.checks[source.id]
	if last.Address != source.address() {
		last = check{}
	}
	asked := !last.At.IsZero()
	state, fetched, charts := "never", time.Time{}, last.Charts
	if source.kind == repositoryKind {
		charts = nil
		if files, ok := cacheFiles(source.entry.Name); ok {
			if info, err := os.Stat(files.index); err == nil {
				fetched, charts = info.ModTime(), m.count(files, info)
				if state = "ok"; by.now.Sub(fetched) > staleAfter {
					state = "stale"
				}
			}
		}
	} else if asked {
		state = "ok"
	}
	cause := ""
	if asked && last.Cause != "" && !fetched.After(last.At) { // The Helm client can have fetched it since.
		state, cause = "failing", last.Cause
		if cause == causeRefused && known.state != noLogin {
			known.state = refusedLogin
		}
	}
	if last.Without && known.state == helperLogin {
		known.state, known.helper, known.place = noLogin, "", ""
	}
	checkedAt := last.At
	if fetched.After(checkedAt) {
		checkedAt = fetched
	}
	_, words := placeFor(source, by.logins)
	allowed := []any{}
	for _, one := range by.allowed[source.id] {
		if one.For == source.address() {
			allowed = append(allowed, PublicAddress(one.To))
		}
	}
	held := by.heldBack[source.id]
	if held.For != source.address() || known.state == noLogin {
		held = allowance{}
	}
	shared := 0
	if source.kind == registryKind && !source.hasLogin() {
		shared = by.hosts[serverOf(source.host())] - 1
	}
	imitates := imitated(source.title(), source.address())
	if first := by.looks[look(source.title())]; imitates == "" && first != source.title() {
		imitates = first
	}
	keptIn := "helm"
	if !source.helm {
		keptIn = "omniview"
	}
	out := map[string]any{
		"id": source.id, "kind": source.kind, "name": source.title(), "address": source.shown(), "host": source.host(), "keptIn": keptIn,
		"state": state, "cause": cause, "checkedAt": instant(checkedAt), "fetchedAt": instant(fetched),
		"login": map[string]any{"state": known.state, "plain": known.plain, "place": known.place, "helper": known.helper, "store": words, "storePlain": strings.HasPrefix(words, "Plain"), "shared": int64(max(shared, 0)), "docker": known.docker, "heldBack": PublicAddress(held.To), "allowed": allowed},
		"tls": map[string]any{
			"insecure": source.entry.InsecureSkipTLSverify, "plainHttp": source.plainHTTP || strings.HasPrefix(source.entry.URL, "http://"),
			"ca": source.entry.CAFile != "", "clientCertificate": source.entry.CertFile != "", "allHosts": source.entry.PassCredentialsAll,
		},
		"imitates": imitates, "revision": source.revision(), "masked": source.shown() != source.clear(),
	}
	if charts != nil {
		out["charts"] = int64(*charts)
	}
	return out
}

// keep remembers what came of a request that was not stopped.
func (m *Manager) keep(source configured, came *answer) {
	if came.cause == causeStopped {
		return
	}
	held, _ := m.store.read()
	last := held.Checks[source.id]
	// An answer that says nothing of the charts leaves what was known.
	itself := came.itself || came.charts == nil && last.Itself && last.Address == source.address()
	m.store.remember(source.id, check{Address: source.address(), At: time.Now(), Cause: came.cause, Charts: came.charts, Without: !came.used, Itself: itself})
	m.tell()
}

// Refresh fetches the index of a repository, or asks a registry, and answers the cause when that failed.
func (m *Manager) Refresh(ctx context.Context, id string) (string, error) {
	source, _, err := m.find(id)
	if err != nil {
		return "", err
	}
	return m.refresh(ctx, source), nil
}

func (m *Manager) refresh(ctx context.Context, source configured) string {
	came := m.ask(ctx, source, noCredential)
	defer came.end()
	if came.place != nil && came.place() != nil {
		came.cause = causeFiles
	}
	m.keep(source, came)
	// One that wants a login for its first address can still say the versions of a public chart.
	silent := []string{causeTimeout, causeUnreachable, causePrivate, causeLinkLocal, causeCertificate, causeStopped}
	if source.kind == registryKind && m.options.Listed != nil && !slices.Contains(silent, came.cause) {
		for _, chart := range source.charts {
			m.options.Listed(ctx, "oci://"+strings.TrimPrefix(source.id, "oci:")+"/"+chart)
		}
	}
	return came.cause
}

// refreshAll fetches some sources, or every one, and says for each how it goes.
func (m *Manager) refreshAll(ctx context.Context, wanted []string) (map[string]string, error) {
	list, _, err := m.all()
	if err != nil {
		return nil, err
	}
	if len(wanted) != 0 {
		list = slices.DeleteFunc(list, func(source configured) bool { return !slices.Contains(wanted, source.id) })
	}
	m.mu.Lock()
	if m.running == 0 {
		clear(m.progress)
	}
	m.running++
	list = slices.DeleteFunc(list, func(source configured) bool {
		going := m.progress[source.id]
		return going == "waiting" || going == "running" // Another refresh has it.
	})
	for _, source := range list {
		m.progress[source.id] = "waiting"
	}
	m.mu.Unlock()
	set := func(id, state string) { m.mu.Lock(); m.progress[id] = state; m.mu.Unlock() }
	var group sync.WaitGroup
	places := make(chan struct{}, atOnce)
	for _, source := range list {
		places <- struct{}{}
		group.Go(func() {
			defer func() { <-places }()
			if ctx.Err() != nil {
				set(source.id, causeStopped)
				return
			}
			set(source.id, "running")
			cause := m.refresh(ctx, source)
			set(source.id, cmp.Or(cause, "ok"))
		})
	}
	group.Wait()
	out := make(map[string]string, len(list))
	m.mu.Lock()
	defer m.mu.Unlock()
	m.running--
	for _, source := range list {
		out[source.id] = m.progress[source.id]
	}
	return out, nil
}
