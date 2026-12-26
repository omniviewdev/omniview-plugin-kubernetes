package kustomize

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"

	"sigs.k8s.io/kustomize/api/konfig"
)

const (
	maxLinks = 40
	maxFile  = 8 << 20
	// What one task may read, and how many names of folders it may see.
	maxRead  = 64 << 20
	maxNames = 200_000
)

// question is what the process asks of the folder. Path is below the folder, with slashes.
type question struct {
	Do   string
	Path string
}

const (
	toLook = "look"
	toRead = "read"
	toList = "list"
)

// answer is what the folder has at a place. Refused says why there is none.
type answer struct {
	// Path is where it really is, after every link.
	Path    string
	Dir     bool
	Body    []byte
	Folders []string
	Files   []string
	Refused refusal
}

// folder reads what a person added, and nothing outside of it. The process that renders has no other way to a file.
type folder struct {
	root        *os.Root
	read, names int
	mu          sync.Mutex
	// said are the answers so far. All renders of a task have the same files, also when somebody edits one meanwhile.
	said map[question][]byte
	// spelled are the names in a folder, for a disk to which two spellings are one name.
	spelled map[string][]string
}

// refusal is why something cannot be read or rendered. The page has a text for each.
type refusal string

func (r refusal) Error() string { return string(r) }

const (
	missing    refusal = "missing"
	outside    refusal = "outside"
	unreadable refusal = "unreadable"
	tooLarge   refusal = "large"
)

// within ends the wait for a disk that does not answer. Go cannot end the call itself.
func within[T any](ctx context.Context, do func() (T, error)) (T, error) {
	type result struct {
		value T
		err   error
	}
	came := make(chan result, 1)
	go func() {
		value, err := do()
		came <- result{value, err}
	}()
	select {
	case r := <-came:
		return r.value, r.err
	case <-ctx.Done():
		var none T
		return none, ctx.Err()
	}
}

func openFolder(ctx context.Context, name string) (*folder, error) {
	root, err := within(ctx, func() (*os.Root, error) { return os.OpenRoot(name) })
	if err != nil {
		return nil, err
	}
	return &folder{root: root, said: map[question][]byte{}, spelled: map[string][]string{}}, nil
}

// answer answers one question of the process.
func (f *folder) answer(ctx context.Context, body []byte) ([]byte, error) {
	var q question
	if err := json.Unmarshal(body, &q); err != nil {
		return nil, err
	}
	return within(ctx, func() ([]byte, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if known := f.said[q]; known != nil {
			return known, nil
		}
		out, err := f.find(q)
		if err != nil {
			out = answer{Refused: whyNot(err)}
		}
		body, err := json.Marshal(out)
		f.said[q] = body
		return body, err
	})
}

func whyNot(err error) refusal {
	var known refusal
	switch {
	case errors.As(err, &known):
		return known
	case errors.Is(err, fs.ErrNotExist):
		return missing
	}
	return unreadable
}

func (f *folder) find(q question) (answer, error) {
	place, info, err := f.resolve(q.Path)
	if err != nil {
		return answer{}, err
	}
	out := answer{Path: place, Dir: info.IsDir()}
	switch {
	case !info.IsDir() && !info.Mode().IsRegular():
		return out, unreadable // A pipe or a device can wait for ever.
	case q.Do == toList:
		return out, f.list(&out)
	case q.Do == toRead:
		return out, f.load(&out)
	}
	return out, nil
}

// resolve follows every link by itself, so that a place has one name, and one that leaves the folder is known as such.
func (f *folder) resolve(name string) (string, fs.FileInfo, error) {
	if path.IsAbs(name) || filepath.IsAbs(filepath.FromSlash(name)) {
		return "", nil, outside
	}
	place, links := ".", 0
	info, err := f.root.Lstat(place)
	for left := strings.Split(name, "/"); err == nil && len(left) != 0; {
		part := left[0]
		left = left[1:]
		switch part {
		case "", ".":
			continue
		case "..":
			if place == "." {
				return "", nil, outside
			}
			place = path.Dir(place)
			info, err = f.root.Lstat(filepath.FromSlash(place))
			continue
		}
		if !info.IsDir() {
			return "", nil, missing
		}
		next := path.Join(place, part)
		if info, err = f.root.Lstat(filepath.FromSlash(next)); err != nil {
			break
		}
		if info.Mode()&fs.ModeSymlink == 0 {
			place = path.Join(place, f.spelling(place, part, info))
			continue
		}
		if links++; links > maxLinks {
			return "", nil, unreadable
		}
		to, err := f.root.Readlink(filepath.FromSlash(next))
		if err != nil {
			return "", nil, err
		}
		if filepath.IsAbs(to) || strings.HasPrefix(filepath.ToSlash(to), "/") {
			return "", nil, outside
		}
		left = append(strings.Split(filepath.ToSlash(to), "/"), left...)
		if info, err = f.root.Lstat(filepath.FromSlash(place)); err != nil {
			return "", nil, err
		}
	}
	return place, info, err
}

// spelling is the name of a file as its folder has it, so that a place has one name also when an entry writes it in
// other letters.
func (f *folder) spelling(place, name string, info fs.FileInfo) string {
	names, known := f.spelled[place]
	if !known {
		if dir, err := f.root.Open(filepath.FromSlash(place)); err == nil {
			names, _ = dir.Readdirnames(maxNames)
			_ = dir.Close()
		}
		slices.Sort(names)
		f.spelled[place] = names
	}
	if _, ok := slices.BinarySearch(names, name); ok {
		return name
	}
	for _, other := range names {
		if strings.EqualFold(other, name) {
			if same, err := f.root.Lstat(filepath.FromSlash(path.Join(place, other))); err == nil && os.SameFile(info, same) {
				return other
			}
		}
	}
	return name
}

func (f *folder) load(out *answer) error {
	if out.Dir {
		return missing
	}
	// Another program can put a pipe there since it was looked at. Opening one waits, and this does not.
	file, err := f.root.OpenFile(filepath.FromSlash(out.Path), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return unreadable
	}
	body, err := io.ReadAll(io.LimitReader(file, maxFile+1))
	if err != nil {
		return err
	}
	if f.read += len(body); len(body) > maxFile || f.read > maxRead {
		return tooLarge
	}
	out.Body = body
	return nil
}

// list answers the folders and the kustomization files. Folders that a tool keeps for itself are left out.
func (f *folder) list(out *answer) error {
	if !out.Dir {
		return missing
	}
	dir, err := f.root.Open(filepath.FromSlash(out.Path))
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	entries, err := dir.ReadDir(maxNames - f.names + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if f.names += len(entries); f.names > maxNames {
		return tooLarge
	}
	for _, e := range entries {
		switch name := e.Name(); {
		case e.IsDir() && !strings.HasPrefix(name, ".") && name != "node_modules":
			out.Folders = append(out.Folders, name)
		case !e.IsDir() && slices.Contains(konfig.RecognizedKustomizationFileNames(), name):
			out.Files = append(out.Files, name)
		}
	}
	slices.Sort(out.Folders)
	return nil
}
