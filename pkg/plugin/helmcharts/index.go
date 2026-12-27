package helmcharts

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
)

const (
	maxDescription = 300 // characters
	maxMatched     = 2048
	maxAddress     = 2048
)

// chart is what is held of a chart of an index. A parsed index of Helm takes several times as much.
type chart struct {
	name, lower string
	// keywords and about are in small letters, to be searched.
	keywords, about string
	description     string
	library         bool
	// icon and sources are what the newest version says of itself (facts.IconAddress, facts.SourceLocations).
	icon    string
	sources []string
	// newest is the place of the newest version that is no pre-release. Without one it is 0, and stable is false.
	newest   int
	stable   bool
	versions []version // the newest first
}

type version struct {
	text, app, kube, url string
	digest               [32]byte
	stated               bool // the index states a digest
	deprecated           bool
	created              int64 // in seconds, or 0
}

func (c *chart) latest() *version { return &c.versions[c.newest] }

func (c *chart) place(text string) int {
	return slices.IndexFunc(c.versions, func(v version) bool { return v.text == text })
}

// index is one index as it was parsed. Nobody changes it.
type index struct {
	charts []chart // by name
	mark   string
	at     time.Time
}

func (x *index) find(name string) *chart {
	if at, ok := slices.BinarySearchFunc(x.charts, name, func(c chart, name string) int { return strings.Compare(c.name, name) }); ok {
		return &x.charts[at]
	}
	return nil
}

// What can be known of an index.
const (
	ready      = "ready"
	reading    = "reading"
	notFetched = "notFetched"
	unreadable = "unreadable"
	tooLarge   = "tooLarge"
	notListed  = "notListed"
	notFound   = "notFound"
	denied     = "denied"
	needsLogin = "login" // None was sent.
	away       = "unreachable"
)

// indexes holds each index parsed, for as long as its file stays as it is and its repository is configured.
type indexes struct {
	mu    sync.Mutex
	files map[string]*held
}

type held struct {
	mu    sync.Mutex
	state string
	mark  string
	index *index
	// until is when an index that nobody could read is tried again.
	until time.Time
	// done is closed when the reading that goes on now ends.
	done chan struct{}
}

const (
	smallIndex = 4 << 20
	tryAgain   = 10 * time.Second
)

// Reading an index takes a process and many times its size, so few are read at once. The small ones do not wait for the large.
var smallReads, largeReads = make(chan struct{}, 2), make(chan struct{}, 1)

func (x *indexes) slot(path string) *held {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.files == nil {
		x.files = make(map[string]*held)
	}
	if x.files[path] == nil {
		x.files[path] = &held{}
	}
	return x.files[path]
}

// keep forgets the indexes of repositories that are gone.
func (x *indexes) keep(paths []string) {
	x.mu.Lock()
	defer x.mu.Unlock()
	for path := range x.files {
		if !slices.Contains(paths, path) {
			delete(x.files, path)
		}
	}
}

// now answers what is held of the index of a file, and begins to read one that is new. While that goes on the state is
// reading, the index is the former one or nil, and done is closed at its end.
func (x *indexes) now(path string) (_ *index, state string, done <-chan struct{}) {
	h := x.slot(path)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.done != nil {
		return h.index, reading, h.done
	}
	info, err := os.Stat(path)
	if err != nil {
		h.index, h.mark = nil, ""
		if errors.Is(err, fs.ErrNotExist) {
			return nil, notFetched, nil
		}
		return nil, unreadable, nil
	}
	mark := info.ModTime().UTC().Format(time.RFC3339Nano) + " " + info.Mode().String() + " " + hexSize(info.Size())
	if h.mark == mark && (h.until.IsZero() || time.Now().Before(h.until)) {
		return h.index, h.state, nil
	}
	h.done = make(chan struct{})
	go h.read(path, mark, info)
	return h.index, reading, h.done
}

// read belongs to nobody who asks: with each key of a search the former one is gone, and the next needs the index too.
func (h *held) read(path, mark string, info fs.FileInfo) {
	places := smallReads
	if info.Size() > smallIndex {
		places = largeReads
	}
	places <- struct{}{}
	index, err := parse(context.Background(), path)
	<-places
	h.mu.Lock()
	defer h.mu.Unlock()
	h.index, h.mark, h.until = index, mark, time.Time{}
	switch {
	case errors.Is(err, helmreleases.ErrIndexLimit):
		h.state = tooLarge
	case errors.Is(err, helmreleases.ErrNoIndex):
		h.state = unreadable
	case err != nil: // The file or the process.
		h.state, h.until = unreadable, time.Now().Add(tryAgain)
	default:
		h.state, index.mark, index.at = ready, mark, info.ModTime().UTC()
	}
	close(h.done)
	h.done = nil
}

// load answers the index of a file as it is now, and waits for it.
func (x *indexes) load(ctx context.Context, path string) (*index, string, error) {
	for {
		index, state, done := x.now(path)
		if done == nil {
			return index, state, nil
		}
		select {
		case <-done:
		case <-ctx.Done():
			return nil, "", ctx.Err()
		}
	}
}

func hexSize(size int64) string {
	return hex.EncodeToString([]byte{byte(size >> 24), byte(size >> 16), byte(size >> 8), byte(size)})
}

// written is what is held of an index, by the names that Helm writes.
type written struct {
	Entries map[string][]struct {
		Name, Version, Description, Type, Created, Digest, AppVersion, KubeVersion, Icon string
		Keywords, URLs, Sources                                                          []string
		Deprecated                                                                       bool
	}
}

// parse reads an index in a process of its own, and makes it small. An entry that is wrong is left out, as Helm does.
func parse(ctx context.Context, path string) (*index, error) {
	body, err := helmreleases.ReadIndex(ctx, path)
	if err != nil {
		return nil, err
	}
	var from written
	if json.Unmarshal(body, &from) != nil {
		return nil, helmreleases.ErrNoIndex
	}
	out := &index{charts: make([]chart, 0, len(from.Entries))}
	for name, entries := range from.Entries {
		if !chartName.MatchString(name) {
			continue
		}
		c := chart{name: name, lower: strings.ToLower(name)}
		type numbered struct {
			version
			number *semver.Version
			entry  int
		}
		read, seen := make([]numbered, 0, len(entries)), make(map[string]bool, len(entries))
		same := make(map[string]string) // Versions share most of their texts.
		once := func(text string) string {
			text = plain(text, manifests.MaxText)
			if known, ok := same[text]; ok {
				return known
			}
			same[text] = text
			return text
		}
		for i, e := range entries {
			if e.Name != name || !versionText.MatchString(e.Version) {
				continue
			}
			number, err := semver.NewVersion(e.Version)
			if err != nil || seen[e.Version] {
				continue
			}
			seen[e.Version] = true
			v := version{text: e.Version, app: once(e.AppVersion), kube: once(e.KubeVersion), deprecated: e.Deprecated}
			if len(e.URLs) != 0 && len(e.URLs[0]) <= maxAddress {
				v.url = e.URLs[0]
			}
			if sum, err := hex.DecodeString(strings.TrimPrefix(strings.ToLower(e.Digest), "sha256:")); err == nil && len(sum) == len(v.digest) {
				v.digest, v.stated = [32]byte(sum), true
			}
			if at, err := time.Parse(time.RFC3339Nano, e.Created); err == nil && at.Unix() > 0 {
				v.created = at.Unix()
			}
			read = append(read, numbered{v, number, i})
		}
		if len(read) == 0 {
			continue
		}
		slices.SortStableFunc(read, func(a, b numbered) int { return b.number.Compare(a.number) })
		if at := slices.IndexFunc(read, func(v numbered) bool { return v.number.Prerelease() == "" }); at >= 0 {
			c.newest, c.stable = at, true
		}
		c.versions = make([]version, len(read))
		for i, v := range read {
			c.versions[i] = v.version
		}
		newest := entries[read[c.newest].entry]
		c.description, c.library = plain(newest.Description, 4*maxDescription), newest.Type == "library"
		c.icon, c.sources = facts.IconAddress(newest.Icon), facts.SourceLocations(newest.Sources)
		c.about, c.keywords = strings.ToLower(c.description), strings.ToLower(plain(strings.Join(newest.Keywords, "\n"), maxMatched))
		out.charts = append(out.charts, c)
	}
	slices.SortFunc(out.charts, func(a, b chart) int { return strings.Compare(a.name, b.name) })
	return out, nil
}

// plain is a text on one line that moves no cursor.
func plain(text string, limit int) string {
	if text == "" {
		return ""
	}
	return strings.Clone(manifests.Clip(strings.Join(strings.Fields(manifests.Plain(text)), " "), limit))
}
