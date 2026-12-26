package helmsources

import (
	"context"
	"os"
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
)

func hubSource() configured {
	return configured{id: hubID, kind: hubKind, entry: repo.Entry{Name: hubName, URL: hubAddress}, own: true}
}

// Hub says that Artifact Hub is listed. When nobody can read whether it was removed, it is not.
func (m *Manager) Hub() bool {
	held, err := m.store.read()
	return err == nil && !held.HubRemoved
}

func (m *Manager) listHub(listed bool) error {
	return m.store.change(func(held *stored) error { held.HubRemoved = !listed; return nil })
}

// listed is every source with Artifact Hub at the end.
func (m *Manager) listed() ([]configured, stored, error) {
	list, held, err := m.all()
	if err == nil && m.Hub() {
		list = append(list, hubSource())
	}
	return list, held, err
}

// Own are the repositories of the plugin's own list, without those that Helm has too, by their name or their address.
func (m *Manager) Own(helm []*repo.Entry) []*repo.Entry {
	held, _ := m.store.read()
	return ownBeside(held, helm)
}

// Owns says that a repository is in the plugin's own list. No person chose its address.
func (m *Manager) Owns(entry *repo.Entry) bool {
	held, _ := m.store.read()
	return slices.ContainsFunc(held.Repositories, func(one ownSource) bool { return one.Name == entry.Name && one.Address == entry.URL })
}

func ownBeside(held stored, helm []*repo.Entry) []*repo.Entry {
	var out []*repo.Entry
	for _, one := range held.Repositories {
		source := fromOwn(one)
		if !slices.ContainsFunc(helm, func(entry *repo.Entry) bool {
			return entry != nil && (entry.Name == one.Name || bare(openAddress(entry.URL)) == bare(source.address()))
		}) {
			out = append(out, &source.entry)
		}
	}
	return out
}

// fetched fetches the index of a repository that has none yet.
func (m *Manager) fetched(ctx context.Context, id string) error {
	source, _, err := m.find(id)
	if err != nil || source.kind != repositoryKind {
		return err
	}
	if files, ok := cacheFiles(source.entry.Name); ok {
		if _, err := os.Stat(files.index); err == nil {
			return nil
		}
	}
	return m.Fetch(ctx, id)
}

func bare(address string) string { return strings.TrimSuffix(address, "/") }

// Keep puts a source into the plugin's own list, and never into Helm's file. A source with this address stays as it is.
// It answers the id of the source and the mark of its address. name is what the source is called when nobody has the name.
func (m *Manager) Keep(ctx context.Context, name, address string) (id, mark string, _ error) {
	place, wrong := readAddress(address)
	if wrong != "" || !strings.HasPrefix(place.address, "https://") && place.kind != registryKind {
		return "", "", resource.NewError("UNSUPPORTED", "The address of this source is not one over https or oci.")
	}
	next := fromTarget(place, "")
	known := func() (string, string, []configured, error) {
		list, _, err := m.all()
		at := slices.IndexFunc(list, func(source configured) bool {
			return source.kind == next.kind && bare(source.address()) == bare(next.address())
		})
		if err != nil || at < 0 {
			return "", "", list, err
		}
		return list[at].id, AddressMark(list[at].entry.URL), nil, nil
	}
	id, mark, list, err := known()
	if err != nil {
		return "", "", err
	}
	if id != "" {
		return id, mark, m.fetched(ctx, id)
	}
	if nameFault(name) != "" {
		name = proposedName(place)
	}
	next.entry.Name = name
	for at := 2; freeName(list, next.entry.Name, "") != nil; at++ {
		if at > maxPage {
			return "", "", resource.NewError("CONFLICT", "Too many sources have this name.")
		}
		next.entry.Name = name[:min(len(name), 58)] + "-" + strconv.Itoa(at)
	}
	next = fromEntry(next.entry)
	next.helm, next.own = false, true
	came := new(answer)
	if next.kind == repositoryKind {
		came = m.ask(ctx, next, noCredential)
		defer came.end()
		if came.cause != "" {
			return "", "", failure(ctx, came.cause)
		}
	}
	err = m.store.change(func(held *stored) error {
		if err := freeAmong(next, held); err != nil {
			return err
		}
		list := held.list(next.kind)
		*list = append(*list, ownOf(next))
		return nil
	})
	if err != nil {
		if id, mark, _, again := known(); again == nil && id != "" { // Another window was sooner.
			return id, mark, nil
		}
		return "", "", err
	}
	if came.place != nil {
		if came.place() != nil {
			came.cause = causeFiles
		}
		m.keep(next, came)
	}
	m.tell()
	return next.id, AddressMark(next.entry.URL), nil
}
