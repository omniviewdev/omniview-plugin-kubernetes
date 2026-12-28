package helmsources

import (
	"context"
	"os"
	"reflect"
	"slices"
	"time"

	"helm.sh/helm/v3/pkg/cli"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

const (
	// lookEvery is how soon a change of the Helm client is seen. Only the times of files are read for it: a watch of the
	// cache would hold every file in it open on some systems.
	lookEvery     = 2 * time.Second
	lookManyEvery = 15 * time.Second
	many          = 1000
)

// tell wakes whoever follows the list.
func (m *Manager) tell() {
	m.mu.Lock()
	defer m.mu.Unlock()
	close(m.changed)
	m.changed = make(chan struct{})
}

func (m *Manager) next() <-chan struct{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.changed
}

type stamp struct {
	at   time.Time
	size int64
}

// stamps are the times of the files that the facts of these sources come from.
func stamps(list []configured) map[string]stamp {
	settings := cli.New()
	paths := []string{settings.RepositoryConfig, settings.RegistryConfig, dockerFile()}
	for _, source := range list {
		if files, ok := cacheFiles(source.entry.Name); ok && source.kind == repositoryKind {
			paths = append(paths, files.index)
		}
	}
	out := make(map[string]stamp, len(paths))
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil {
			out[path] = stamp{info.ModTime(), info.Size()}
		}
	}
	return out
}

// follow answers every source, and then what changes, whoever changed it.
func (m *Manager) follow(ctx context.Context, request resource.SourceRequest, emit resource.SourceEmitter) error {
	target := request.Target
	covered, err := covers(target.Scope)
	if err != nil {
		return err
	}
	reference := func(id string) resource.ResourceReference {
		return resource.ResourceReference{Address: resource.ResourceAddress{Provider: target.Provider, Authority: target.Authority, Type: target.Type, ID: id, Scope: []resource.ScopeEntry{{Dimension: "domain", Value: domain}}}}
	}
	sent := map[string]map[string]any{}
	read := func() (changed []resource.SourceObservation, gone []string, list []configured, err error) {
		if !covered {
			return nil, nil, nil, nil
		}
		list, held, err := m.listed()
		if err != nil {
			return nil, nil, nil, err
		}
		by, there := m.surrounding(list, held), make(map[string]bool, len(list))
		for _, source := range list {
			body := m.facts(source, by)
			there[source.id] = true
			if reflect.DeepEqual(sent[source.id], body) {
				continue
			}
			next, err := record(reference(source.id), body)
			if err != nil {
				return nil, nil, nil, err
			}
			sent[source.id] = body
			changed = append(changed, resource.SourceObservation{Record: resource.CompactSourceRecord(next)})
		}
		for id := range sent {
			if !there[id] {
				delete(sent, id)
				gone = append(gone, id)
			}
		}
		slices.Sort(gone)
		return changed, gone, list, nil
	}
	told := m.next() // Before the first read, so that nothing is lost between them.
	first, _, list, err := read()
	if err != nil {
		return err
	}
	seen := stamps(list)
	if len(first) != 0 {
		if err := emit.Snapshot(ctx, first); err != nil {
			return err
		}
	}
	if err := emit.EndSnapshot(ctx, resource.SourceCoverage{Enumeration: resource.EnumerationExhausted, Consistency: resource.ConsistencyBestEffort, Limitations: []string{}}, resource.ContinuityBestEffort); err != nil {
		return err
	}
	for {
		pause := lookEvery
		if len(list) > many {
			pause = lookManyEvery
		}
		timer := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-told:
			timer.Stop()
			told = m.next()
		case <-timer.C:
			now := stamps(list)
			if reflect.DeepEqual(now, seen) {
				continue
			}
		}
		changed, gone, now, err := read()
		if err != nil {
			seen = stamps(list) // The client can be in the middle of writing. The page keeps what it has.
			continue
		}
		list, seen = now, stamps(now)
		changes := make([]resource.SourceChange, 0, len(changed)+len(gone))
		for i := range changed {
			changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeUpsert, Observation: &changed[i]})
		}
		for _, id := range gone {
			left := reference(id)
			changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeRemove, Reference: &left})
		}
		if len(changes) == 0 {
			continue
		}
		if err := emit.Changes(ctx, changes, nil); err != nil {
			return err
		}
	}
}

// covers says whether a scope has the sources of this machine.
func covers(scope resource.QueryScope) (bool, error) {
	if err := resource.ValidateScope(scope); err != nil {
		return false, err
	}
	for _, constraint := range scope {
		if constraint.Dimension != "domain" {
			return false, resource.NewError("INVALID_REQUEST", "The type has only the dimension domain.")
		}
		if constraint.Match == resource.ScopeOneOf && !slices.Contains(*constraint.Values, domain) {
			return false, nil
		}
	}
	return true, nil
}
