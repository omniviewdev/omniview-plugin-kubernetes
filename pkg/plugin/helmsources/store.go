package helmsources

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"strconv"
	"sync"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/state"
)

const (
	storeName    = "helm-sources.json"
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
}

// check is what came of the last request to a source.
type check struct {
	// Address is where it went. The same name can stand for another place since.
	Address string    `json:"address"`
	At      time.Time `json:"at"`
	Cause   string    `json:"cause,omitempty"`
	Charts  *int      `json:"charts,omitempty"`
	// Without says that no login was found, also not by the helper.
	Without bool `json:"without,omitempty"`
}

type stored struct {
	Version    int         `json:"version"`
	Registries []ownSource `json:"registries"`
	// Repositories are those that are not in Helm's file.
	Repositories []ownSource `json:"repositories,omitempty"`
	// HubRemoved says that a person removed Artifact Hub.
	HubRemoved bool             `json:"hubRemoved,omitempty"`
	Checks     map[string]check `json:"checks"`
	// Logins are those that Omniview put into Helm's file of logins, by their server.
	Logins map[string]ownLogin `json:"logins,omitempty"`
	// Allowed are the other addresses that get the login of a source, by its id.
	Allowed map[string][]allowance `json:"allowed,omitempty"`
}

// list is that of a kind.
func (s *stored) list(kind string) *[]ownSource {
	if kind == registryKind {
		return &s.Registries
	}
	return &s.Repositories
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
	out := stored{Version: storeVersion, Checks: map[string]check{}}
	err := func() error {
		root, err := s.open()
		if err != nil {
			return err
		}
		defer func() { _ = root.Close() }()
		if err := state.RejectSymlink(root, storeName); err != nil {
			return err
		}
		file, err := root.Open(storeName)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer func() { _ = file.Close() }()
		return json.NewDecoder(io.LimitReader(file, maxFile)).Decode(&out)
	}()
	if out.Checks == nil {
		out.Checks = map[string]check{}
	}
	for id, held := range s.checks {
		if last, ok := out.Checks[id]; !ok || held.At.After(last.At) {
			out.Checks[id] = held
		}
	}
	if err == nil && out.Version != storeVersion {
		err = errors.New("the file is of another version")
	}
	if err != nil {
		return out, errStore
	}
	return out, nil
}

// change writes what the function makes of the file, unless it refuses.
func (s *store) change(change func(*stored) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	held, err := s.readLocked()
	if err != nil {
		return err
	}
	if err := change(&held); err != nil {
		return err
	}
	if s.writeLocked(held) != nil {
		return errStore
	}
	s.checks = nil
	return nil
}

func (s *store) writeLocked(held stored) error {
	data, err := json.MarshalIndent(held, "", "  ")
	if err != nil {
		return err
	}
	root, err := s.open()
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	staged := storeName + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	if err := root.WriteFile(staged, data, 0o600); err != nil {
		return err
	}
	if err := root.Rename(staged, storeName); err != nil {
		_ = root.Remove(staged)
		return err
	}
	return nil
}

func (s *store) remember(id string, last check) {
	if s.change(func(held *stored) error { held.Checks[id] = last; return nil }) == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.checks == nil {
		s.checks = map[string]check{}
	}
	s.checks[id] = last
}
