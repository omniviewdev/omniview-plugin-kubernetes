package helmsources

import (
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v3/pkg/repo"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// Artifact Hub is a source that is listed until a person removes it. It has no index and no login, and nothing here ever
// asks it: only package helmcharts does, for a search that a person sent. What is installed from it is kept as a source of
// its own, at the address of its publisher.
const (
	hubID      = "hub"
	hubKind    = "hub"
	hubName    = "Artifact Hub"
	hubHost    = "artifacthub.io"
	hubAddress = "https://" + hubHost
	// maxCharts of a registry are known by name.
	maxCharts = 100
)

func hubSource() configured {
	return configured{id: hubID, kind: hubKind, entry: repo.Entry{Name: hubName, URL: hubAddress}, own: true}
}

// Hub says that Artifact Hub is listed. When nobody can read whether it was removed, it is not.
func (m *Manager) Hub() bool {
	held, err := m.store.read()
	return err == nil && !held.ofHub.Removed
}

func (m *Manager) listHub(listed bool) error {
	return m.store.change(func(held *stored) error { held.ofHub.Removed = !listed; return nil })
}

// listed is every source with Artifact Hub at the end.
func (m *Manager) listed() ([]configured, stored, error) {
	list, held, err := m.all()
	if err == nil && m.Hub() {
		list = append(list, hubSource())
	}
	return list, held, err
}

// Own are the repositories that installed charts of Artifact Hub came from, without those whose address Helm has too.
func (m *Manager) Own(helm []*repo.Entry) []*repo.Entry {
	held, _ := m.store.read()
	list := ownBeside(held, helm)
	out := make([]*repo.Entry, len(list))
	for i := range list {
		out[i] = &list[i].entry
	}
	return out
}

func ownBeside(held stored, helm []*repo.Entry) []configured {
	out := make([]configured, 0, len(held.ofHub.Kept))
	for _, one := range held.ofHub.Kept {
		source := fromOwn(one)
		if source.kind == repositoryKind && !slices.ContainsFunc(helm, func(entry *repo.Entry) bool {
			return entry != nil && bare(openAddress(entry.URL)) == bare(source.address())
		}) {
			out = append(out, source)
		}
	}
	return out
}

// owned is the entry of the plugin's own list that an entry was made of.
func (m *Manager) owned(entry *repo.Entry) (configured, bool) {
	held, _ := m.store.read()
	for _, one := range held.ofHub.Kept {
		if source := fromOwn(one); source.entry.Name == entry.Name && source.entry.URL == entry.URL {
			return source, true
		}
	}
	return configured{}, false
}

// Stranger says that Artifact Hub named the address of a repository, and no person.
func (m *Manager) Stranger(entry *repo.Entry) bool {
	source, _ := m.owned(entry)
	return source.stranger
}

// Title is the name of a repository that a person knows.
func (m *Manager) Title(entry *repo.Entry) string {
	if source, ok := m.owned(entry); ok {
		return source.title()
	}
	return entry.Name
}

func bare(address string) string { return strings.TrimSuffix(address, "/") }

// keepable reads an address that Artifact Hub names, when it can be the one of a source.
func keepable(address string) (target, error) {
	place, wrong := readAddress(address)
	if wrong != "" || !strings.HasPrefix(place.address, "https://") && place.kind != registryKind {
		return target{}, resource.NewError("UNSUPPORTED", "The address of this source is not one over https or oci.")
	}
	return place, nil
}

// Keepable says why Keep would refuse an address.
func Keepable(address string) error {
	_, err := keepable(address)
	return err
}

// Keep puts a source that Artifact Hub names into the plugin's own list, and never into Helm's file. It asks nobody. A
// source with this address stays as it is. name is what the source is called when nobody has the name, and chart is what
// was installed from it.
func (m *Manager) Keep(name, address, chart string) (id string, _ error) {
	place, err := keepable(address)
	if err != nil {
		return "", err
	}
	next := fromTarget(place, "")
	list, _, err := m.all()
	if err != nil {
		return "", err
	}
	if at := slices.IndexFunc(list, func(source configured) bool {
		return source.kind == next.kind && bare(source.address()) == bare(next.address())
	}); at >= 0 && (next.kind != registryKind || !list[at].own || slices.Contains(list[at].charts, chart)) {
		return list[at].id, nil
	}
	// Artifact Hub names each chart of a registry like a repository, and this is the source of them all.
	if place.kind == registryKind || nameFault(name) != "" {
		name = proposedName(place)
	}
	err = m.store.change(func(held *stored) error {
		if at := slices.IndexFunc(held.own(), func(one ownSource) bool { return bare(one.Address) == bare(next.address()) }); at >= 0 {
			one := held.own()[at] // It was there, or another window was sooner.
			if id = fromOwn(one).id; next.kind == registryKind && len(one.Charts) < maxCharts && !slices.Contains(one.Charts, chart) {
				one.Charts = append(slices.Clone(one.Charts), chart)
				held.replace(id, &one)
			}
			return nil
		}
		for _, one := range held.own() {
			list = append(list, fromOwn(one))
		}
		free := name
		for at := 2; freeName(list, free, "") != nil; at++ {
			if at > maxPage {
				return resource.NewError("CONFLICT", "Too many sources have this name.")
			}
			free = name[:min(len(name), 58)] + "-" + strconv.Itoa(at)
		}
		one := ownSource{Name: free, Address: next.address(), Hub: true}
		if next.kind == registryKind {
			one.Charts = []string{chart}
		}
		held.ofHub.Kept, id = append(held.ofHub.Kept, one), fromOwn(one).id
		return nil
	})
	if err != nil {
		return "", err
	}
	m.tell()
	return id, nil
}
