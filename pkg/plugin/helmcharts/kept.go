package helmcharts

import (
	"encoding/json"
	"io"
	"maps"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/omniviewdev/plugin-sdk/pkg/state"
)

const (
	keptVersion = 1
	maxKeptFile = 4 << 20
)

// dated is something that was true at a time.
type dated interface{ at() time.Time }

// kept is a small list that is also in a file of the plugin, so that it is there after a restart. Another window can have a
// plugin of its own with the same file: what is newer counts, key by key.
type kept[T dated] struct {
	name string
	most int
	open func() (*os.Root, error) // Nil: nothing is written.

	mu     sync.Mutex
	loaded bool
	known  map[string]T
}

func (k *kept[T]) find(key string) (T, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.load()
	found, ok := k.known[key]
	return found, ok
}

// change writes what it does to the newest list. What cannot be written is known for as long as the plugin runs.
func (k *kept[T]) change(do func(known map[string]T)) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.load()
	for key, one := range k.read() {
		if own, ok := k.known[key]; !ok || own.at().Before(one.at()) {
			k.known[key] = one
		}
	}
	do(k.known)
	for len(k.known) > k.most {
		oldest := ""
		for key, one := range k.known {
			if oldest == "" || one.at().Before(k.known[oldest].at()) {
				oldest = key
			}
		}
		delete(k.known, oldest)
	}
	_ = k.write()
}

// drop leaves out what a rule names, and writes only when there is some.
func (k *kept[T]) drop(rule func(key string, one T) bool) {
	k.mu.Lock()
	k.load()
	some := false
	for key, one := range k.known {
		some = some || rule(key, one)
	}
	k.mu.Unlock()
	if some {
		k.change(func(known map[string]T) { maps.DeleteFunc(known, rule) })
	}
}

func (k *kept[T]) load() {
	if !k.loaded {
		k.loaded, k.known = true, k.read()
	}
}

// read answers what the file has. One that is damaged or of another version has nothing, and so has an entry of the future.
func (k *kept[T]) read() map[string]T {
	out := make(map[string]T)
	if k.open == nil {
		return out
	}
	root, err := k.open()
	if err != nil {
		return out
	}
	defer func() { _ = root.Close() }()
	if state.RejectSymlink(root, k.name) != nil {
		return out
	}
	file, err := root.Open(k.name)
	if err != nil {
		return out
	}
	defer func() { _ = file.Close() }()
	var held struct {
		Version int          `json:"version"`
		Items   map[string]T `json:"items"`
	}
	if json.NewDecoder(io.LimitReader(file, maxKeptFile)).Decode(&held) != nil || held.Version != keptVersion {
		return out
	}
	soon := time.Now().Add(time.Minute)
	for key, one := range held.Items {
		if len(out) < k.most && !one.at().IsZero() && one.at().Before(soon) {
			out[key] = one
		}
	}
	return out
}

func (k *kept[T]) write() error {
	if k.open == nil {
		return nil
	}
	data, err := json.Marshal(map[string]any{"version": keptVersion, "items": k.known})
	if err != nil {
		return err
	}
	root, err := k.open()
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	staged := k.name + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	if err = root.WriteFile(staged, data, 0o600); err == nil {
		err = root.Rename(staged, k.name)
	}
	if err != nil {
		_ = root.Remove(staged)
	}
	return err
}
