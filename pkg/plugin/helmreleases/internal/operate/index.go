package operate

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	chart "helm.sh/helm/v4/pkg/chart/v2"
	repository "helm.sh/helm/v4/pkg/repo/v1"
	"sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// An index is the text of a stranger too. A text that is named once and repeated by aliases can take gigabytes out of a
// few KiB, and so can millions of empty members, so the process that opens charts opens the file. It answers only what a
// list of charts shows, each part with a limit.

const (
	toIndex = "index"
	toNames = "names"

	maxIndexFile = 32 << 20
	// maxVersions is the bound that the Helm client has.
	maxVersions = 100_000
	// An honest index takes about thirty times its size in memory.
	indexBase, indexFactor, indexMemory = 256 << 20, 40, 1536 << 20
	// The largest public index makes about 6 MiB.
	maxIndexAnswer = 16 << 20

	maxVersionText = 128 // bytes
	maxShortText   = 256 // bytes
	maxAddressText = 2048
	maxAbout       = 300 // characters
	maxKeywords    = 64
	maxMaintainers = 16
)

var (
	// ErrNoIndex says that a file is not the index of a repository.
	ErrNoIndex = errors.New("this is no index of a repository")
	// ErrIndexLimit says that an index took more than it may.
	ErrIndexLimit = errors.New("the index takes too much to read")
	errIndexFile  = errors.New("the index cannot be read")
)

// ReadIndex answers the short form of the index in a file, as JSON with the names that Helm has and the newest version
// first. What describes a chart stands only at its first version and at its newest one that is no pre-release.
func ReadIndex(ctx context.Context, path string) ([]byte, error) {
	out, err := indexed(ctx, toIndex, path)
	if err != nil {
		return nil, err
	}
	return out.Index, nil
}

// ReadIndexNames answers the names of the charts in the index in a file.
func ReadIndexNames(ctx context.Context, path string) ([]string, error) {
	out, err := indexed(ctx, toNames, path)
	if err != nil {
		return nil, err
	}
	return out.Names, nil
}

func indexed(ctx context.Context, do, path string) (*made, error) {
	path, err := filepath.Abs(path) // The process works in another folder.
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(path)
	switch {
	case err != nil:
		return nil, err
	case !info.Mode().IsRegular():
		return nil, errIndexFile
	case info.Size() > maxIndexFile:
		return nil, ErrIndexLimit
	}
	limits := confined.Limits{Memory: min(indexBase+indexFactor*uint64(info.Size()), indexMemory), Time: 30 * time.Second, Output: maxIndexAnswer} //nolint:gosec // A size is not negative.
	out, _, at, err := confineWithin(ctx, limits, &task{Do: do, File: path}, func(context.Context, []byte) ([]byte, error) { return nil, beyond("An index asks for nothing.") })
	switch {
	case err != nil:
		return nil, err
	case at != nil, out.Refused == "limit":
		return nil, ErrIndexLimit
	case out.Refused == "file":
		return nil, errIndexFile
	case out.Refused != "":
		return nil, ErrNoIndex
	}
	return out, nil
}

// indexText is the short form.
type indexText struct {
	APIVersion string                    `json:"apiVersion"`
	Entries    map[string][]indexVersion `json:"entries"`
}

type indexVersion struct {
	Name        string           `json:"name"`
	Version     string           `json:"version"`
	AppVersion  string           `json:"appVersion,omitempty"`
	KubeVersion string           `json:"kubeVersion,omitempty"`
	Type        string           `json:"type,omitempty"`
	Digest      string           `json:"digest,omitempty"`
	Created     time.Time        `json:"created,omitzero"`
	Deprecated  bool             `json:"deprecated,omitempty"`
	URLs        []string         `json:"urls,omitempty"`
	Description string           `json:"description,omitempty"`
	Icon        string           `json:"icon,omitempty"`
	Home        string           `json:"home,omitempty"`
	Keywords    []string         `json:"keywords,omitempty"`
	Sources     []string         `json:"sources,omitempty"`
	Maintainers []indexMaintains `json:"maintainers,omitempty"`
}

type indexMaintains struct {
	Name  string `json:"name,omitempty"`
	Email string `json:"email,omitempty"`
	URL   string `json:"url,omitempty"`
}

// clipped cuts a text at a whole character.
func clipped(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}

// address leaves out one that is too long, because a part of it leads elsewhere.
func address(text string) string {
	if len(text) > maxAddressText {
		return ""
	}
	return text
}

func shortVersion(v *repository.ChartVersion) indexVersion {
	out := indexVersion{
		Name: v.Name, Version: v.Version, AppVersion: clipped(v.AppVersion, maxShortText), KubeVersion: clipped(v.KubeVersion, maxShortText),
		Type: clipped(v.Type, maxShortText), Digest: clipped(v.Digest, maxShortText), Created: v.Created, Deprecated: v.Deprecated,
	}
	if len(v.URLs) != 0 {
		if first := address(v.URLs[0]); first != "" {
			out.URLs = []string{first}
		}
	}
	return out
}

func (out *indexVersion) describe(v *repository.ChartVersion) {
	about := clipped(v.Description, 4*maxAbout)
	if characters := []rune(about); len(characters) > maxAbout {
		about = string(characters[:maxAbout-1]) + "…"
	}
	out.Description, out.Icon, out.Home = about, address(v.Icon), address(v.Home)
	for _, word := range v.Keywords[:min(len(v.Keywords), maxKeywords)] {
		out.Keywords = append(out.Keywords, clipped(word, maxShortText))
	}
	for _, source := range v.Sources[:min(len(v.Sources), maxKeywords)] {
		if len(source) <= maxShortText {
			out.Sources = append(out.Sources, source)
		}
	}
	for _, person := range v.Maintainers[:min(len(v.Maintainers), maxMaintainers)] {
		if person != nil {
			out.Maintainers = append(out.Maintainers, indexMaintains{clipped(person.Name, maxShortText), clipped(person.Email, maxShortText), address(person.URL)})
		}
	}
}

// openIndex reads the file, or says why not.
func openIndex(path string) (*repository.IndexFile, string) {
	file, err := os.Open(path) //nolint:gosec // The program names it.
	if err != nil {
		return nil, "file"
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxIndexFile+1))
	switch {
	case err != nil:
		return nil, "file"
	case len(data) > maxIndexFile:
		return nil, "limit"
	}
	read := new(repository.IndexFile)
	if json.Valid(data) {
		err = json.Unmarshal(data, read)
	} else {
		err = yaml.UnmarshalStrict(data, read)
	}
	if err != nil || read.APIVersion == "" {
		return nil, "form"
	}
	return read, ""
}

// index is the work in the process.
func (m *maker) index() {
	read, wrong := openIndex(m.File)
	if wrong != "" {
		m.Refused = wrong
		return
	}
	total := 0
	for name, versions := range read.Entries {
		if total += len(versions); total > maxVersions {
			m.Refused = "limit"
			return
		}
		if name == "" || len(name) > maxShortText || strings.ContainsFunc(name, func(r rune) bool { return !unicode.IsPrint(r) }) {
			delete(read.Entries, name) // It would be printed by every shell that completes it.
			continue
		}
		read.Entries[name] = slices.DeleteFunc(versions, func(v *repository.ChartVersion) bool { return !validVersion(v) || v.Name != name })
	}
	if m.Do == toNames {
		for name := range read.Entries {
			m.Names = append(m.Names, name)
		}
		return
	}
	read.SortEntries()
	out := indexText{APIVersion: read.APIVersion, Entries: make(map[string][]indexVersion, len(read.Entries))}
	for name, versions := range read.Entries {
		short := make([]indexVersion, len(versions))
		for i, version := range versions {
			short[i] = shortVersion(version)
		}
		if len(versions) != 0 {
			short[0].describe(versions[0])
			if at := slices.IndexFunc(versions, func(v *repository.ChartVersion) bool { return Stable(v.Version) }); at > 0 {
				short[at].describe(versions[at])
			}
		}
		out.Entries[name] = short
	}
	var err error
	if m.Index, err = json.Marshal(out); err != nil {
		m.Refused = "form"
	}
}

// Stable says that a version is no pre-release. What stands after a plus sign can have a hyphen too.
func Stable(version string) bool {
	number, _, _ := strings.Cut(version, "+")
	return !strings.Contains(number, "-")
}

// validVersion takes what the Helm client takes, and gives a version the same defaults.
func validVersion(v *repository.ChartVersion) bool {
	if v == nil {
		return false
	}
	if v.Metadata == nil {
		v.Metadata = &chart.Metadata{}
	}
	v.APIVersion = cmp.Or(v.APIVersion, chart.APIVersionV1)
	if err := v.Validate(); err != nil && !strings.HasPrefix(err.Error(), "validation: more than one dependency with name or alias") {
		return false
	}
	return len(v.Name) <= maxShortText && len(v.Version) <= maxVersionText
}
