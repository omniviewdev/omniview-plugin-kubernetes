package helmsources

import (
	"context"
	"crypto/rand"
	"errors"
	neturl "net/url"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"
	"oras.land/oras-go/v2/registry/remote/auth"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// attempt is a login that a person typed and that a server took. It waits here for the yes of the person. Without a
// login it is an address that was looked at and that has a token.
type attempt struct {
	// id is the source that was tried. It is empty for an address that was no source yet.
	id    string
	tried connection
	given auth.Credential
	until time.Time
	drop  *time.Timer
}

// attempts are kept in memory alone, each for one use. What stands for one says nothing of it.
type attempts struct {
	mu   sync.Mutex
	held map[string]*attempt
}

const (
	attemptTime = 2 * time.Minute
	maxAttempts = 64
)

func (a *attempts) keep(next attempt) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.held) >= maxAttempts {
		return "", resource.NewError("RESOURCE_LIMIT", "Too many logins are waiting. Try again in two minutes.")
	}
	if a.held == nil {
		a.held = map[string]*attempt{}
	}
	word := rand.Text()
	next.until = time.Now().Add(attemptTime)
	next.drop = time.AfterFunc(attemptTime, func() { a.take(word) })
	a.held[word] = &next
	return word, nil
}

// place is the address that a word stands for. It can be asked for again, as when the name was wrong.
func (a *attempts) place(word string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if held := a.held[word]; held != nil && held.given == auth.EmptyCredential && time.Now().Before(held.until) {
		return held.tried.address
	}
	return ""
}

// last takes the login that was tried last for an address, as it is shown. The older ones of that address are no use then.
func (a *attempts) last(shown string) *attempt {
	a.mu.Lock()
	word, until := "", time.Time{}
	for one, held := range a.held {
		if held.given != auth.EmptyCredential && PublicAddress(held.tried.address) == shown && held.until.After(until) {
			word, until = one, held.until
		}
	}
	a.mu.Unlock()
	return a.take(word)
}

func (a *attempts) take(word string) *attempt {
	a.mu.Lock()
	defer a.mu.Unlock()
	held := a.held[word]
	if held == nil {
		return nil
	}
	delete(a.held, word)
	held.drop.Stop()
	if time.Now().After(held.until) {
		return nil
	}
	return held
}

// refuse says which field of the input is wrong, and what.
func refuse(field, text string) error {
	return &resource.ResourceOperationError{Code: "INVALID_INPUT", Message: text, Fields: map[string]string{"/" + field: text}}
}

// certificates are the options of a connection. A nil text or switch keeps what is there.
type certificates struct {
	ca, cert, key                 *string
	insecure, plainHTTP, allHosts *bool
}

func (c certificates) into(source *configured) error {
	set := func(to, from *string) {
		if from != nil {
			*to = strings.TrimSpace(*from)
		}
	}
	set(&source.entry.CAFile, c.ca)
	set(&source.entry.CertFile, c.cert)
	set(&source.entry.KeyFile, c.key)
	if c.insecure != nil {
		source.entry.InsecureSkipTLSverify = *c.insecure
	}
	if c.allHosts != nil {
		if *c.allHosts && !source.entry.PassCredentialsAll {
			return refuse("allHosts", "A login goes only to its own address.")
		}
		source.entry.PassCredentialsAll = *c.allHosts
	}
	if c.plainHTTP != nil {
		source.plainHTTP = *c.plainHTTP
	}
	if c.plainHTTP == nil && !source.own && source.kind == registryKind {
		source.plainHTTP = plainByDefault(*source)
	}
	if (source.entry.CertFile == "") != (source.entry.KeyFile == "") {
		if source.entry.CertFile == "" {
			return refuse("certFile", "A key needs its certificate.")
		}
		return refuse("keyFile", "A certificate needs its key.")
	}
	for field, path := range map[string]string{"caFile": source.entry.CAFile, "certFile": source.entry.CertFile, "keyFile": source.entry.KeyFile} {
		if path == "" {
			continue
		}
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			return refuse(field, "This file cannot be read.")
		}
	}
	return nil
}

// settle looks whether a registry on this machine has a certificate after all, where the person said nothing of it.
func (c *configured) settle(ctx context.Context, options certificates) {
	if c.kind == registryKind && c.plainHTTP && options.plainHTTP == nil && encrypts(ctx, c.host()) {
		c.plainHTTP = false
	}
}

// above is the registry that a chart lies in, for an address that is that of the chart, and the name of the chart.
func (c configured) above() (_ configured, chart string) {
	place, chart := path.Split(c.path())
	c.entry.URL = strings.TrimSuffix("oci://"+c.host()+"/"+place, "/")
	c.id = idOfRegistry(c.place())
	return c, chart
}

// fromTarget is a source at an address. An address that is not said to be a registry is one of a repository.
func fromTarget(place target, name string) configured {
	if place.kind != registryKind {
		place = place.as(repositoryKind)
	}
	return fromEntry(repo.Entry{Name: name, URL: place.address})
}

// inTheClear says that a login would go to another machine without encryption.
func (c configured) inTheClear() bool {
	parsed, err := neturl.Parse(c.entry.URL)
	return err != nil || (c.plainHTTP || parsed.Scheme == "http") && !onThisMachine(parsed.Hostname())
}

func validLogin(source configured, username, password string) error {
	switch {
	case username == "":
		return refuse("username", "Enter a user name.")
	case password == "":
		return refuse("password", "Enter a password or a token.")
	case len(username) > 1024 || len(password) > 64<<10:
		return refuse("password", "This is too long.")
	case strings.ContainsAny(username, ":\r\n\x00") || strings.ContainsAny(password, "\r\n\x00"):
		return refuse("username", "A login has no colon in the user name and no line break.")
	case source.inTheClear():
		return refuse("address", "A login is not sent without encryption.")
	}
	return nil
}

// probe looks what is at an address, without storing anything.
func (m *Manager) probe(ctx context.Context, text, name string, options certificates, username, password string) (map[string]any, error) {
	place, wrong := readAddress(text)
	if wrong != "" {
		return nil, refuse("address", wrong)
	}
	if place.host == hubHost {
		out := map[string]any{"kind": hubKind, "address": hubAddress, "clear": hubAddress, "id": hubID, "name": hubName, "cause": "", "exists": ""}
		if m.Hub() {
			out["exists"] = hubID
		}
		return out, nil
	}
	list, _, err := m.all()
	if err != nil {
		return nil, err
	}
	own := strings.TrimSpace(name) == "" // Nobody typed one.
	if name = strings.TrimSpace(name); own {
		name = proposedName(place)
	}
	first := place
	if place.kind == "" && !strings.Contains(text, "://") && onThisMachine(place.hostname()) {
		first.address = "http" + strings.TrimPrefix(place.address, "https")
	}
	candidates := []configured{fromTarget(first, name)}
	if place.kind == "" && place.path == strings.ToLower(place.path) {
		second := fromTarget(place.as(registryKind), name)
		second.named = false
		candidates = append(candidates, second)
	}
	given := auth.Credential{Username: username, Password: password}
	var found configured
	var came *answer
	for _, candidate := range candidates {
		if err := options.into(&candidate); err != nil {
			return nil, err
		}
		candidate.settle(ctx, options)
		if given != auth.EmptyCredential {
			if err := validLogin(candidate, username, password); err != nil {
				return nil, err
			}
		}
		next := m.ask(ctx, candidate, given)
		next.end()
		if next.cause == causeStopped {
			return nil, ctx.Err()
		}
		// What the first answered stands, unless the second is really there.
		if came == nil || next.cause == "" || next.cause == causeLogin || next.cause == causeRefused || next.cause == causeHelper {
			found, came = candidate, next
		}
		if next.cause == "" {
			break
		}
	}
	chart := ""
	if came.itself {
		if found, chart = found.above(); own {
			name = proposedName(target{address: found.address(), host: found.host(), path: found.path()})
		}
	}
	out := map[string]any{
		"chart": chart, "kind": found.kind, "address": found.shown(), "id": found.id, "name": name, "cause": came.cause, "imitates": imitated(name, found.address()),
		"plainHttp": found.plainHTTP || strings.HasPrefix(found.entry.URL, "http://"), "exists": "", "open": came.open, "unsure": came.unsure, "at": came.at(),
	}
	for _, source := range list {
		if source.address() == found.address() {
			out["exists"] = source.id
		}
	}
	if came.charts != nil {
		out["charts"] = int64(*came.charts)
	}
	helper, words := placeFor(found, openLogins())
	out["store"], out["storePlain"] = words, helper == ""
	if came.cause == "" && given != auth.EmptyCredential && !came.open {
		if out["check"], err = m.tried.keep(attempt{tried: found.connection(), given: given}); err != nil {
			return nil, err
		}
	}
	out["clear"] = found.clear()
	if err := m.standFor(found.address(), out); err != nil {
		return nil, err
	}
	return out, nil
}

// standFor gives a word for an address that is not shown as it is. The host records what a change gets, and agents read
// that.
func (m *Manager) standFor(address string, out map[string]any) (err error) {
	if PublicAddress(address) != address {
		out["place"], err = m.tried.keep(attempt{tried: connection{address: address}})
	}
	return err
}

// whole is the address that a masked one and its word stand for.
func (m *Manager) whole(text, word string) (string, error) {
	if whole := m.tried.place(word); whole != "" && PublicAddress(whole) == text {
		return whole, nil
	}
	if word != "" || PublicAddress(text) != openAddress(text) {
		return "", refuse("address", "Check the address again.")
	}
	return text, nil
}

// stand answers an address that a person typed as an edit takes it.
func (m *Manager) stand(text string) (map[string]any, error) {
	place, wrong := readAddress(text)
	if wrong != "" {
		return nil, refuse("address", wrong)
	}
	out := map[string]any{"address": PublicAddress(place.address)}
	return out, m.standFor(place.address, out)
}

// addresses are those of which a part is masked in the records, for the person.
func (m *Manager) addresses() (map[string]any, error) {
	list, _, err := m.all()
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	for _, source := range list {
		if source.shown() != source.clear() {
			out[source.id] = source.clear()
		}
	}
	return map[string]any{"addresses": out}, nil
}

// freeName says whether another source has a name, in Helm's file or in the list of the plugin.
func freeName(list []configured, name, own string) error {
	if wrong := nameFault(name); wrong != "" {
		return refuse("name", wrong)
	}
	for _, source := range list {
		// Two names that differ only in the case have one file on many machines.
		if source.id != own && strings.EqualFold(source.title(), name) {
			return refuse("name", "Another source has this name.")
		}
	}
	return nil
}

func freeAddress(list []configured, next configured, own string) error {
	for _, source := range list {
		if source.id != own && source.address() == next.address() {
			return refuse("address", source.title()+" has this address already.")
		}
	}
	return nil
}

func ownOf(source configured) ownSource {
	return ownSource{source.title(), source.address(), source.entry.CAFile, source.entry.CertFile, source.entry.KeyFile, source.entry.InsecureSkipTLSverify, source.plainHTTP, source.stranger, source.charts}
}

// add stores a source that answers. untested stores it also when nobody asked it. word stands for an address that has a
// token, because the host records what an action gets.
func (m *Manager) add(ctx context.Context, text, word, name string, options certificates, untested bool) (string, error) {
	text, err := m.whole(text, word)
	if err != nil {
		return "", err
	}
	place, wrong := readAddress(text)
	if wrong != "" {
		return "", refuse("address", wrong)
	}
	if place.host == hubHost {
		return hubID, m.listHub(true)
	}
	name = strings.TrimSpace(name)
	next := fromTarget(place, name)
	if err := options.into(&next); err != nil {
		return "", err
	}
	next.settle(ctx, options)
	free := func() error {
		list, _, err := m.all()
		if err != nil {
			return err
		}
		if err := freeName(list, name, ""); err != nil {
			return err
		}
		return freeAddress(list, next, "")
	}
	if err := free(); err != nil {
		return "", err
	}
	var came *answer
	if !untested {
		came = m.ask(ctx, next, noCredential)
		defer came.end()
		if came.cause != "" {
			return "", failure(ctx, came.cause)
		}
		if came.itself {
			next, _ = next.above()
			if err := free(); err != nil {
				return "", err
			}
		}
	}
	if next.kind == registryKind {
		err := m.store.change(func(held *stored) error {
			if err := freeAmong(next, held); err != nil {
				return err
			}
			held.Registries = append(held.Registries, ownOf(next))
			return nil
		})
		if err != nil {
			return "", err
		}
	} else if err := m.changeHelm(ctx, func(file *repo.File, data []byte) ([]byte, error) {
		if err := free(); err != nil {
			return nil, err
		}
		if err := freeName(sourcesOf(file), name, ""); err != nil {
			return nil, err
		}
		return changeEntry(data, "", &next.entry)
	}); err != nil {
		return "", err
	}
	if came != nil {
		if came.place != nil && came.place() != nil {
			came.cause = causeFiles
		}
		m.keep(next, came)
	}
	return next.id, nil
}

func sourcesOf(file *repo.File) []configured {
	out := make([]configured, 0, len(file.Repositories))
	for _, entry := range file.Repositories {
		out = append(out, fromEntry(*entry))
	}
	return out
}

// freeAmong looks once more, with the list of the plugin held.
func freeAmong(next configured, held *stored) error {
	list := make([]configured, 0, len(held.Registries)+len(held.ofHub.Kept))
	for _, one := range held.own() {
		list = append(list, fromOwn(one))
	}
	if err := freeName(list, next.title(), ""); err != nil {
		return err
	}
	return freeAddress(list, next, "")
}

func (m *Manager) changeHelm(ctx context.Context, change func(*repo.File, []byte) ([]byte, error)) error {
	path := cli.New().RepositoryConfig
	return rewrite(ctx, path, lockOf(path), func(data []byte) ([]byte, error) {
		file, err := readRepositories(data)
		if err != nil {
			return nil, err
		}
		return change(file, data)
	})
}

// changeSource changes one entry of Helm's file, as it is at that moment. A nil change removes it.
func (m *Manager) changeSource(ctx context.Context, source configured, revision string, change func(*repo.Entry) error) error {
	return m.changeHelm(ctx, func(file *repo.File, data []byte) ([]byte, error) {
		held := file.Get(source.entry.Name)
		if held == nil || fromEntry(*held).id != source.id {
			return nil, resource.NewError("NOT_FOUND", "This source is not configured any more.")
		}
		if now := fromEntry(*held); revision != "" {
			now.plainHTTP = source.plainHTTP
			if now.revision() != revision {
				return nil, resource.NewError("CONFLICT", "Another program changed this source. Open it again.")
			}
		}
		if change == nil {
			return changeEntry(data, held.Name, nil)
		}
		next := *held
		if err := change(&next); err != nil {
			return nil, err
		}
		return changeEntry(data, held.Name, &next)
	})
}

// edit changes the name, the address and the certificates. revision is what the person saw.
func (m *Manager) edit(ctx context.Context, id, revision string, name, text *string, word string, options certificates) (string, error) {
	source, _, err := m.find(id)
	if err != nil {
		return "", err
	}
	if revision == "" || source.revision() != revision {
		return "", resource.NewError("CONFLICT", "Another program changed this source. Open it again.")
	}
	next := source
	named := source.title()
	if name != nil {
		named = strings.TrimSpace(*name)
	}
	moved := false
	if text != nil {
		whole, err := m.whole(*text, word)
		if err != nil {
			return "", err
		}
		place, wrong := readAddress(whole)
		if wrong != "" {
			return "", refuse("address", wrong)
		}
		if source.kind == registryKind && place.kind == "" {
			place = place.as(registryKind)
		} else if place.kind == "" {
			place = place.as(repositoryKind)
		}
		if place.kind != source.kind {
			return "", refuse("address", "Add another source to change the kind.")
		}
		if moved = place.address != strings.TrimSuffix(source.address(), "/"); moved {
			if source.hasLogin() {
				return "", refuse("address", "Log out before you change the address.")
			}
			next.entry.URL, next.stranger = place.address, false
		}
	}
	if err := options.into(&next); err != nil {
		return "", err
	}
	if source.hasLogin() && next.inTheClear() && !source.inTheClear() {
		return "", refuse("plainHttp", "Log out before you turn encryption off.")
	}
	if source.hasLogin() && next.entry.InsecureSkipTLSverify && !source.entry.InsecureSkipTLSverify {
		return "", refuse("insecure", "Log out before you turn verification off.")
	}
	if source.label == "" {
		next.entry.Name = named
		next.id = fromEntry(next.entry).id
	} else {
		next.label = named
		next = fromOwn(ownOf(next))
	}
	list, _, err := m.all()
	if err != nil {
		return "", err
	}
	if named != source.title() {
		if err := freeName(list, named, id); err != nil {
			return "", err
		}
	}
	if moved {
		if err := freeAddress(list, next, id); err != nil {
			return "", err
		}
	}
	if source.helm {
		err = m.changeSource(ctx, source, revision, func(entry *repo.Entry) error { *entry = next.entry; return nil })
		if err != nil {
			return "", err
		}
	}
	// Whether a registry has no encryption is nothing that Helm can keep, so the plugin does.
	if source.own || source.kind == registryKind && next.plainHTTP != source.plainHTTP {
		err = m.store.change(func(held *stored) error {
			if one := ownOf(next); !held.replace(id, &one) {
				held.Registries = append(held.Registries, one)
			}
			return nil
		})
		if err != nil {
			return "", err
		}
	}
	if source.kind == repositoryKind {
		before, one := cacheFiles(source.entry.Name)
		after, two := cacheFiles(next.entry.Name)
		switch {
		case moved && one: // It lists the charts of another place.
			dropFiles(before)
		case one && two && before != after:
			if os.Rename(before.index, after.index) == nil {
				_ = os.Rename(before.charts, after.charts)
			}
		}
	}
	_ = m.store.change(func(held *stored) error {
		if last, ok := held.Checks[id]; ok && next.id != id {
			held.Checks[next.id] = last
			delete(held.Checks, id)
		}
		if allowed, ok := held.Allowed[id]; ok && next.id != id {
			held.Allowed[next.id] = allowed
			delete(held.Allowed, id)
		}
		return nil
	})
	return next.id, nil
}

func dropFiles(files cached) {
	_ = os.Remove(files.index)
	_ = os.Remove(files.charts)
}

// remove takes a source away. kept says that a login stays, which somebody else can need.
func (m *Manager) remove(ctx context.Context, id string) (kept bool, _ error) {
	source, before, err := m.find(id)
	if err != nil {
		return false, err
	}
	if source.kind == hubKind {
		return false, m.listHub(false)
	}
	if source.helm {
		if err := m.changeSource(ctx, source, "", nil); err != nil {
			return false, err
		}
	}
	err = m.store.change(func(held *stored) error {
		held.replace(id, nil)
		delete(held.Checks, id)
		delete(held.Allowed, id)
		return nil
	})
	if source.own && err != nil {
		return false, err
	}
	if files, ok := cacheFiles(source.entry.Name); ok && source.kind == repositoryKind {
		dropFiles(files)
	}
	if source.kind != registryKind || source.hasLogin() {
		return false, nil // Its login went with its entry.
	}
	known := openLogins().of(source.host())
	if known.state == noLogin || known.state == helperLogin && before.Checks[id].Without {
		return false, nil
	}
	// Only the login that Omniview put into Helm's file goes with the last source of its registry. What a helper has can
	// be that of Docker or of any other program, and nobody can tell.
	left, _, err := m.all()
	if err != nil || known.docker || slices.ContainsFunc(left, func(other configured) bool {
		return other.kind == registryKind && serverOf(other.host()) == serverOf(source.host())
	}) {
		return true, nil
	}
	gone, err := dropOwnLogin(ctx, source.host(), before.Logins[serverOf(source.host())])
	if err != nil || !gone {
		return true, nil
	}
	m.forgetMark(source.host())
	return false, nil
}

func (m *Manager) forgetMark(host string) {
	_ = m.store.change(func(held *stored) error { delete(held.Logins, serverOf(host)); return nil })
}

// checkLogin tries a login that a person typed, and keeps it for the yes of the person.
func (m *Manager) checkLogin(ctx context.Context, id, username, password string) (map[string]any, error) {
	source, _, err := m.find(id)
	if err != nil {
		return nil, err
	}
	if source.kind == repositoryKind && !source.helm {
		return nil, resource.NewError("UNSUPPORTED", "Only a repository of the Helm client has a login.")
	}
	if err := validLogin(source, username, password); err != nil {
		return nil, err
	}
	given := auth.Credential{Username: username, Password: password}
	came := m.ask(ctx, source, given)
	came.end()
	if came.cause == causeStopped {
		return nil, ctx.Err()
	}
	if came.cause == "" && came.open {
		came.cause = causeOpen
	}
	helper, words := placeFor(source, openLogins())
	out := map[string]any{"cause": came.cause, "address": source.shown(), "store": words, "storePlain": helper == "", "at": came.at()}
	if came.cause == "" {
		if out["check"], err = m.tried.keep(attempt{id: source.id, tried: source.connection(), given: given}); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// login stores the login that was tried last for an address, where the person was told that it goes. The question lists
// what an action gets, so it gets no word that stands for the login and no id.
func (m *Manager) login(ctx context.Context, address, words string) (string, error) {
	held := m.tried.last(address)
	if held == nil {
		return "", refuse("address", "Enter the login again.")
	}
	list, _, err := m.all()
	if err != nil {
		return "", err
	}
	at := slices.IndexFunc(list, func(one configured) bool {
		return one.id == held.id || held.id == "" && one.connection() == held.tried
	})
	if at < 0 {
		return "", resource.NewError("CONFLICT", "Another program changed this source. Enter the login again.")
	}
	source, id := list[at], list[at].id
	helper, now := placeFor(source, openLogins())
	if source.connection() != held.tried || address != source.shown() || words != now || source.inTheClear() {
		return "", resource.NewError("CONFLICT", "Another program changed this source. Enter the login again.")
	}
	if source.kind == repositoryKind || source.hasLogin() {
		err = m.changeSource(ctx, source, source.revision(), func(entry *repo.Entry) error {
			entry.Username, entry.Password = held.given.Username, held.given.Password
			entry.URL = withoutLogin(entry.URL)
			return nil
		})
	} else {
		err = storeLogin(ctx, source.host(), held.given.Username, held.given.Password, helper)
		if err == nil {
			_ = m.store.change(func(kept *stored) error {
				for id, last := range kept.Checks { // Every source of this registry has it now.
					if place, _ := readAddress(last.Address); last.Without && serverOf(place.host) == serverOf(source.host()) {
						last.Without = false
						kept.Checks[id] = last
					}
				}
				if helper != "" {
					return nil
				}
				// Without this mark the login stays when the source is removed.
				if kept.Logins == nil {
					kept.Logins = map[string]ownLogin{}
				}
				kept.Logins[serverOf(source.host())] = markOf(basic(held.given.Username, held.given.Password), rand.Text())
				return nil
			})
		}
	}
	if err == nil && source.stranger { // Who gives it a login trusts its address.
		err = m.store.change(func(kept *stored) error {
			trusted := ownOf(source)
			trusted.Hub = false
			kept.replace(source.id, &trusted)
			return nil
		})
	}
	if err != nil {
		return "", err
	}
	return m.Refresh(ctx, id)
}

func (m *Manager) logout(ctx context.Context, id string) error {
	source, _, err := m.find(id)
	if err != nil {
		return err
	}
	if source.hasLogin() {
		err = m.changeSource(ctx, source, "", func(entry *repo.Entry) error {
			entry.Username, entry.Password, entry.URL = "", "", withoutLogin(entry.URL)
			return nil
		})
	} else {
		if source.kind != registryKind {
			return nil
		}
		if known := openLogins().of(source.host()); known.place == "docker" {
			return resource.NewError("UNSUPPORTED", "Docker keeps this login. Log out with Docker.")
		}
		if err = dropLogin(ctx, source.host()); err == nil {
			m.forgetMark(source.host())
		}
	}
	if err != nil {
		return err
	}
	var without []configured
	if !source.hasLogin() { // A helper is asked once: nobody else knows that it has none now.
		left, err := loginFor(ctx, source.host())
		if list, _, unread := m.all(); err == nil && left == auth.EmptyCredential && unread == nil {
			without = slices.DeleteFunc(list, func(other configured) bool {
				return other.kind != registryKind || other.hasLogin() || serverOf(other.host()) != serverOf(source.host())
			})
		}
	}
	_ = m.store.change(func(held *stored) error {
		delete(held.Checks, id)
		delete(held.Allowed, id)
		for _, one := range without {
			last := held.Checks[one.id]
			if last.Address != one.address() {
				last = check{Address: one.address()}
			}
			last.Without = true
			held.Checks[one.id] = last
		}
		return nil
	})
	return nil
}

// Carries says that the login of a repository may go to an address: its own and what is below, or one that the person
// allowed for it.
func (m *Manager) Carries(entry *repo.Entry, to *neturl.URL) bool {
	home, err := neturl.Parse(entry.URL)
	if err != nil {
		return false
	}
	if Within(home, to) {
		return true
	}
	held, _ := m.store.read()
	return slices.ContainsFunc(held.Allowed[IDOf(entry)], func(one allowance) bool {
		allowed, err := neturl.Parse(one.To)
		return err == nil && one.For == openAddress(entry.URL) && Within(allowed, to)
	})
}

// HoldBack remembers that an address asked for the login of a repository and did not get it, for the person to decide.
func (m *Manager) HoldBack(entry *repo.Entry, from *neturl.URL) {
	home, err := neturl.Parse(entry.URL)
	if err != nil || from.Scheme != "https" && !onThisMachine(from.Hostname()) {
		return
	}
	m.mu.Lock()
	m.heldBack[IDOf(entry)] = allowance{openAddress(entry.URL), aroundPackage(home, from)}
	m.mu.Unlock()
	m.tell()
}

// aroundPackage is the address to ask the person about. Artifactory has the packages of /api/helm/<name> in /<name>.
func aroundPackage(home, from *neturl.URL) string {
	out := neturl.URL{Scheme: from.Scheme, Host: from.Host, Path: path.Dir(path.Clean("/" + from.Path))}
	if above, name, ok := strings.Cut(strings.TrimSuffix(home.Path, "/"), "/api/helm/"); ok && sameOrigin(home, from) && !strings.Contains(name, "/") {
		if place := above + "/" + name; strings.HasPrefix(path.Clean("/"+from.Path), place+"/") {
			out.Path = place
		}
	}
	return strings.TrimSuffix(out.String(), "/")
}

// allow lets the login of a source go to the address that asked for it.
func (m *Manager) allow(id, address string) error {
	source, _, err := m.find(id)
	if err != nil {
		return err
	}
	m.mu.Lock()
	asked := m.heldBack[id]
	m.mu.Unlock()
	if asked.To == "" || asked.For != source.address() || PublicAddress(asked.To) != address {
		return resource.NewError("CONFLICT", "This address did not ask for the login of the source. Fetch the chart again.")
	}
	err = m.store.change(func(held *stored) error {
		if held.Allowed == nil {
			held.Allowed = map[string][]allowance{}
		}
		held.Allowed[id] = append(held.Allowed[id], asked)
		return nil
	})
	if err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.heldBack, id)
	m.mu.Unlock()
	return nil
}

const loginField = "/login"

// NoLogin is for a source that got no login: none was refused. The host has a text of its own for every UNAUTHORIZED and
// drops this one, so the code is another.
func NoLogin(text string) error {
	return &resource.ResourceOperationError{Code: "UNAVAILABLE", Message: text, Fields: map[string]string{loginField: text}}
}

// LoginNeeded is NoLogin where the source has none.
func LoginNeeded() error { return NoLogin("Login needed") }

// NeedsLogin says that an error is of a source that got no login.
func NeedsLogin(err error) bool {
	var refused *resource.ResourceOperationError
	return errors.As(err, &refused) && refused.Fields[loginField] != ""
}

// failure is a cause as an error, for a caller that has no place for a cause.
func failure(ctx context.Context, cause string) error {
	switch cause {
	case causeStopped:
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return context.Canceled
	case causeLogin:
		return LoginNeeded()
	case causeRefused, causeHelper:
		return resource.NewError("UNAUTHORIZED", "The source refuses the login.")
	case causeTimeout:
		return resource.NewError("TIMEOUT", "The source did not answer in time.")
	case causePrivate, causeLinkLocal, causeRedirect:
		return resource.NewError("UNSUPPORTED", "The source leads to an address where it may not go, so nothing was fetched.")
	case causeBrowser:
		return resource.NewError("UNAUTHORIZED", "The source needs a login in a browser.")
	case causePlain:
		return resource.NewError("UNSUPPORTED", "The source needs a login, and a login is not sent without encryption.")
	case causeTooLarge:
		return resource.NewError("RESOURCE_LIMIT", "The index is too large.")
	case causeNotFound, causeNotSource:
		return resource.NewError("NOT_FOUND", "There is no chart source at this address.")
	case causeCertificate, causeOwnFiles:
		return resource.NewError("UNAVAILABLE", "The certificate of the source is not trusted, or a file of its certificates cannot be read.")
	case causeFiles:
		return resource.NewError("UNAVAILABLE", "The cache of Helm cannot be written.")
	}
	return resource.NewError("UNAVAILABLE", "The source could not be reached, or it failed.")
}

// Fetch is Refresh for a caller that takes an error.
func (m *Manager) Fetch(ctx context.Context, id string) error {
	cause, err := m.Refresh(ctx, id)
	if err != nil || cause == "" {
		return err
	}
	return failure(ctx, cause)
}
