package kustomize

import (
	"encoding/json"
	"errors"
	"path"
	"path/filepath"
	"strings"

	"sigs.k8s.io/kustomize/kyaml/filesys"
)

// program is what the process knows of the one that started it.
type program interface {
	Note(body []byte)
	Ask(question []byte) []byte
}

// mount is where Kustomize finds the folder. It is no root: a path that leaves the folder has to leave it here too, and
// not end at the root of what is inside.
const mount = "/~"

// files is the folder as Kustomize reads it in the process, which itself opens none.
type files struct {
	program program
	looked  map[string]answer
	loaded  map[string]answer
	// instead has the text of a file that is rendered in place of its own.
	instead map[string][]byte
	// failed is why a file that is there could not be read. Kustomize takes it for a folder then, and says that.
	failed refusal
}

func newFiles(p program) *files {
	return &files{program: p, looked: map[string]answer{}, loaded: map[string]answer{}, instead: map[string][]byte{}}
}

func (f *files) ask(do, place string) (out answer, err error) {
	body, err := json.Marshal(question{do, place})
	if err != nil {
		return out, err
	}
	if err = json.Unmarshal(f.program.Ask(body), &out); err == nil && out.Refused != "" {
		err = out.Refused
	}
	return out, err
}

// look says what is at a place in the folder.
func (f *files) look(place string) (answer, error) {
	out, known := f.looked[place]
	if !known {
		var err error
		if out, err = f.ask(toLook, place); err != nil && out.Refused == "" {
			return out, err
		}
		f.looked[place] = out
	}
	if out.Refused != "" {
		return out, out.Refused
	}
	return out, nil
}

func (f *files) read(place string) ([]byte, error) {
	if body, ok := f.instead[place]; ok {
		return body, nil
	}
	out, known := f.loaded[place]
	if !known {
		var err error
		if out, err = f.ask(toRead, place); err != nil && out.Refused == "" {
			return nil, err
		}
		f.loaded[place] = out
	}
	if out.Refused != "" {
		f.failed = out.Refused
		return nil, out.Refused
	}
	return out.Body, nil
}

func mounted(place string) string { return filepath.FromSlash(path.Join(mount, place)) }

// unmounted is the place in the folder of a path of Kustomize.
func unmounted(name string) (string, error) {
	name = path.Clean(filepath.ToSlash(name))
	if name == mount {
		return ".", nil
	}
	place, ok := strings.CutPrefix(name, mount+"/")
	if !ok {
		return "", outside
	}
	return place, nil
}

func (f *files) at(name string) (answer, error) {
	place, err := unmounted(name)
	if err != nil {
		return answer{}, err
	}
	return f.look(place)
}

func (f *files) CleanedAbs(name string) (filesys.ConfirmedDir, string, error) {
	out, err := f.at(name)
	if err != nil {
		return "", "", err
	}
	if out.Dir {
		return filesys.ConfirmedDir(mounted(out.Path)), "", nil
	}
	return filesys.ConfirmedDir(mounted(path.Dir(out.Path))), path.Base(out.Path), nil
}

func (f *files) ReadFile(name string) ([]byte, error) {
	out, err := f.at(name)
	if err != nil {
		return nil, err
	}
	return f.read(out.Path)
}

func (f *files) IsDir(name string) bool {
	out, err := f.at(name)
	return err == nil && out.Dir
}

func (f *files) Exists(name string) bool {
	_, err := f.at(name)
	return err == nil
}

// Kustomize needs none of these for a build.
var errUnused = errors.New("a build does not do this")

func (f *files) Create(string) (filesys.File, error)  { return nil, errUnused }
func (f *files) Open(string) (filesys.File, error)    { return nil, errUnused }
func (f *files) Mkdir(string) error                   { return errUnused }
func (f *files) MkdirAll(string) error                { return errUnused }
func (f *files) RemoveAll(string) error               { return errUnused }
func (f *files) WriteFile(string, []byte) error       { return errUnused }
func (f *files) ReadDir(string) ([]string, error)     { return nil, errUnused }
func (f *files) Glob(string) ([]string, error)        { return nil, errUnused }
func (f *files) Walk(string, filepath.WalkFunc) error { return errUnused }
