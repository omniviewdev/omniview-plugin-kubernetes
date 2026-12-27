package helmsources

import (
	"cmp"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"reflect"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/state"
)

const (
	storeName    = "helm-sources.json"
	hubStoreName = "helm-hub.json"
	storeVersion = 1
)

// ownSource is a source of the plugin alone: a registry that a person added, because Helm keeps no list of them, or a
// repository that a chart of Artifact Hub came from. A login is never in it.
type ownSource struct {
	Name      string `json:"name"`
	Address   string `json:"address"`
	CAFile    string `json:"caFile,omitempty"`
	CertFile  string `json:"certFile,omitempty"`
	KeyFile   string `json:"keyFile,omitempty"`
	Insecure  bool   `json:"insecure,omitempty"`
	PlainHTTP bool   `json:"plainHttp,omitempty"`
	// Hub says that Artifact Hub named the address. No person chose it, so it never leads to a private one.
	Hub bool `json:"hub,omitempty"`
	// Charts are those that were installed from a registry, which does not say itself what it has.
	Charts []string `json:"charts,omitempty"`
}

// check is what came of the last request to a source.
type check struct {
	// Address is where it went. The same name can stand for another place since.
	Address string `json:"address"`
	// At is zero where only its login was asked for, and not the source.
	At     time.Time `json:"at"`
	Cause  string    `json:"cause,omitempty"`
	Charts *int      `json:"charts,omitempty"`
	// Without says that no login was found, also not by the helper.
	Without bool `json:"without,omitempty"`
	// Itself says that the address is that of one chart.
	Itself bool `json:"itself,omitempty"`
}

type stored struct {
	Version    int         `json:"version"`
	Registries []ownSource `json:"registries"`
	// ofHub is a file of its own: a version of the plugin that does not know it would drop it with its next change.
	ofHub  hubStored
	Checks map[string]check `json:"checks"`
	// Logins are those that Omniview put into Helm's file of logins, by their server.
	Logins map[string]ownLogin `json:"logins,omitempty"`
	// Allowed are the other addresses that get the login of a source, by its id.
	Allowed map[string][]allowance `json:"allowed,omitempty"`
}

// hubStored is what the plugin keeps of Artifact Hub.
type hubStored struct {
	Version int `json:"version"`
	// Removed says that a person removed Artifact Hub.
	Removed bool `json:"removed,omitempty"`
	// Kept are the repositories and the registries that installed charts came from.
	Kept []ownSource `json:"kept,omitempty"`
}

// own are the sources of the plugin alone.
func (s *stored) own() []ownSource { return slices.Concat(s.Registries, s.ofHub.Kept) }

// replace puts another source in the place of one, or removes it for nil. It says whether there was one.
func (s *stored) replace(id string, next *ownSource) (found bool) {
	for _, list := range []*[]ownSource{&s.Registries, &s.ofHub.Kept} {
		for i, one := range *list {
			if fromOwn(one).id != id {
				continue
			}
			if next == nil {
				*list = slices.Delete(*list, i, i+1)
			} else {
				(*list)[i] = *next
			}
			return true
		}
	}
	return false
}

// allowance is the yes of a person to one more address for a login. It ends when the source has another address.
type allowance struct {
	For string `json:"for"`
	To  string `json:"to"`
}

// store is the plugin's own file. What came of a request is also kept without it, for as long as the plugin runs.
type store struct {
	open func() (*os.Root, error)
	mu   sync.Mutex
	// checks are those that could not be written.
	checks map[string]check
}

var errStore = resource.NewError("UNAVAILABLE", "Omniview's list of sources cannot be read or written.")

func (s *store) read() (stored, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readLocked()
}

func (s *store) readLocked() (stored, error) {
	out := stored{Version: storeVersion, Checks: map[string]check{}, ofHub: hubStored{Version: storeVersion}}
	err := func() error {
		root, err := s.open()
		if err != nil {
			return err
		}
		defer func() { _ = root.Close() }()
		return cmp.Or(readFrom(root, storeName, &out), readFrom(root, hubStoreName, &out.ofHub))
	}()
	if out.Checks == nil {
		out.Checks = map[string]check{}
	}
	for id, held := range s.checks {
		if last, ok := out.Checks[id]; !ok || held.At.After(last.At) {
			out.Checks[id] = held
		}
	}
	if err == nil && (out.Version != storeVersion || out.ofHub.Version != storeVersion) {
		err = errors.New("the file is of another version")
	}
	if err != nil {
		return out, errStore
	}
	return out, nil
}

// readFrom leaves what is there when the file is not.
func readFrom(root *os.Root, name string, into any) error {
	if err := state.RejectSymlink(root, name); err != nil {
		return err
	}
	file, err := root.Open(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	return json.NewDecoder(io.LimitReader(file, maxFile)).Decode(into)
}

// change writes what the function makes of the file, unless it refuses.
func (s *store) change(change func(*stored) error) error {
	return s.alter(change, writeoutcome.Elsewhere)
}

// alter calls written after each of the files that it wrote.
func (s *store) alter(change func(*stored) error, written func()) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	held, err := s.readLocked()
	if err != nil {
		return err
	}
	before, kept := held.ofHub, slices.Clone(held.ofHub.Kept)
	if err := change(&held); err != nil {
		return err
	}
	if before.Removed != held.ofHub.Removed || !reflect.DeepEqual(kept, held.ofHub.Kept) {
		if s.writeLocked(hubStoreName, held.ofHub) != nil {
			return errStore
		}
		written()
	}
	if s.writeLocked(storeName, held) != nil {
		return errStore
	}
	written()
	s.checks = nil
	return nil
}

func (s *store) writeLocked(name string, held any) error {
	data, err := json.MarshalIndent(held, "", "  ")
	if err != nil {
		return err
	}
	root, err := s.open()
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	staged := name + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	if err := root.WriteFile(staged, data, 0o600); err != nil {
		return err
	}
	if err := root.Rename(staged, name); err != nil {
		_ = root.Remove(staged)
		return err
	}
	return nil
}

func (s *store) remember(id string, last check) {
	// What a look at a source found is no change that somebody asked for.
	if s.alter(func(held *stored) error { held.Checks[id] = last; return nil }, func() {}) == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.checks == nil {
		s.checks = map[string]check{}
	}
	s.checks[id] = last
}
