package kustomize

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"slices"
	"time"

	"sigs.k8s.io/kustomize/api/types"
	kubeyaml "sigs.k8s.io/yaml"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

const renders confined.Work = "kustomize"

// limits are what one task may take, with every render of it.
var limits = confined.Limits{Memory: 512 << 20, Time: 10 * time.Second, Output: 32 << 20}

// Worker does the work of the process that a task starts. The program calls it before anything else, and it answers false
// when this is the program itself.
func Worker() bool {
	return renders.Main(func(p *confined.Process, input []byte) []byte { seal(); return does(p, input) })
}

// seal takes the network, the files and the programs from the process. Every entry that needs one is refused by name
// before. This is for what a name does not show.
func seal() {
	http.DefaultTransport = noNetwork{}
	if confined.Seal() != nil {
		panic("no seal")
	}
}

// task is what the process gets. It never has the path of the folder.
type task struct {
	Do   string
	Path string
	// To is the second one of a comparison.
	To string
	// Object is the one to answer the text of.
	Object Object
}

const (
	doScan    = "scan"
	doSteps   = "steps"
	doResult  = "result"
	doObject  = "object"
	doCompare = "compare"
)

// Kustomization is one of a folder.
type Kustomization struct {
	Path string `json:"path"`
	File string `json:"file"`
	// Role is component, base for one that others use and that itself uses none but components, and overlay.
	Role   string   `json:"role"`
	Uses   []Use    `json:"uses"`
	UsedBy []string `json:"usedBy"`
	// Broken says that it or one that it uses has a problem.
	Broken   bool      `json:"broken"`
	Problems []Problem `json:"problems"`
}

// Text is one object as YAML, with what may not be told replaced.
type Text struct {
	Object
	Text   string `json:"text"`
	Hidden int    `json:"hidden"`
	Cut    bool   `json:"cut"`
}

// made is what the process answers, and what the page gets.
type made struct {
	// Problems are why there is no result. The rest is empty then, except for the steps before the one that failed.
	Problems       []Problem       `json:"problems"`
	Kustomizations []Kustomization `json:"kustomizations,omitempty"`
	// Cut says that the folder has more than was read.
	Cut     bool     `json:"cut,omitempty"`
	Steps   []Step   `json:"steps,omitempty"`
	Objects []Object `json:"objects,omitempty"`
	Object  *Text    `json:"object,omitempty"`
	Change  *Change  `json:"change,omitempty"`
}

func does(p program, input []byte) []byte {
	p.Note([]byte("began"))
	var t task
	if json.Unmarshal(input, &t) != nil {
		panic("no task")
	}
	w := &work{files: newFiles(p), known: map[string]*kustomization{}}
	until := time.Now().Add(limits.Time / 2)
	out := made{Problems: []Problem{}}
	switch t.Do {
	case doScan:
		w.scan(&out)
	case doSteps:
		if k := w.ready(t.Path, &out); k != nil {
			var why refusal
			if out.Steps, why = w.steps(k, until); why != "" {
				out.Problems = append(out.Problems, w.culprit(k, why, until))
			}
		}
	case doResult:
		for _, b := range w.result(t.Path, &out, until) {
			out.Objects = append(out.Objects, b.Object)
		}
	case doObject:
		objects := w.result(t.Path, &out, until)
		if i := slices.IndexFunc(objects, func(b built) bool { return b.id() == t.Object.id() }); i >= 0 {
			out.Object = textOf(objects[i])
		} else if len(out.Problems) == 0 {
			out.Problems = append(out.Problems, Problem{Code: missing, File: named(t.Path)}) // The files changed since it was listed.
		}
	case doCompare:
		from, to := w.result(t.Path, &out, until), w.result(t.To, &out, until)
		if len(out.Problems) == 0 {
			left := maxFields
			change := compare(from, to, false, &left)
			out.Change = &change
		}
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(out) != nil {
		panic("no answer")
	}
	return body.Bytes()
}

// ready checks a kustomization with all that it uses. It answers nothing when that has a problem.
func (w *work) ready(name string, out *made) *kustomization {
	at, err := w.files.look(name)
	if err == nil && !at.Dir {
		err = none
	}
	if err != nil {
		out.Problems = append(out.Problems, Problem{Code: whyNot(err), File: named(name)})
		return nil
	}
	if found := w.check(at.Path); len(found) != 0 {
		out.Problems = append(out.Problems, found...)
		return nil
	}
	k := w.open(at.Path)
	if k.kind == types.ComponentKind {
		out.Problems = append(out.Problems, Problem{Code: wrongKind, File: k.file}) // It is a part of what uses it.
		return nil
	}
	return k
}

func (w *work) result(name string, out *made, until time.Time) []built {
	k := w.ready(name, out)
	if k == nil {
		return nil
	}
	began := time.Now()
	objects, err := w.build(k.dir)
	if err != nil {
		out.Problems = append(out.Problems, w.culprit(k, whyNot(err), until))
		return nil
	}
	// The files are worth less than the result, so a slow one goes without them.
	if now := time.Now(); now.Add(5 * now.Sub(began)).Before(until) {
		w.origins(k, objects)
	}
	return objects
}

const maxText = 256 << 10

func textOf(b built) *Text {
	out := &Text{Object: b.Object}
	body, err := kubeyaml.Marshal(manifests.Masker{}.Mask(b.id(), b.entry.Fields, &out.Hidden))
	if err != nil {
		return nil
	}
	if out.Cut = len(body) > maxText; out.Cut {
		body = body[:bytes.LastIndexByte(body[:maxText], '\n')+1]
	}
	out.Text = string(body)
	return out
}

const maxKustomizations = 1000

// scan finds every kustomization of the folder. One can also be used and lie where no scan looks.
func (w *work) scan(out *made) {
	var found []string
	seen := map[string]bool{}
	add := func(dir string) {
		if !seen[dir] {
			seen[dir] = true
			found = append(found, dir)
		}
	}
	for left := []string{"."}; len(left) != 0 && !out.Cut; {
		dir := left[0]
		left = left[1:]
		at, err := w.files.ask(toList, dir)
		if err != nil {
			if why := whyNot(err); why == tooLarge {
				out.Cut = true
			} else {
				out.Problems = append(out.Problems, Problem{Code: why, File: dir})
			}
			continue
		}
		if len(at.Files) != 0 {
			add(dir)
		}
		for _, name := range at.Folders {
			left = append(left, path.Join(dir, name))
		}
		out.Cut = len(found) >= maxKustomizations
	}
	done, users := map[string]bool{}, map[string][]string{}
	for i := 0; i < len(found) && i < maxKustomizations; i++ {
		w.descend(found[i], nil, done)
		for _, use := range w.open(found[i]).uses {
			add(use.Path)
			if !slices.Contains(users[use.Path], found[i]) {
				users[use.Path] = append(users[use.Path], found[i])
			}
		}
	}
	found = found[:min(len(found), maxKustomizations)]
	slices.Sort(found)
	out.Problems = out.Problems[:min(len(out.Problems), maxProblems)]
	left := maxProblems
	for _, dir := range found {
		k := w.open(dir)
		one := Kustomization{Path: dir, File: k.file, Role: roleOf(k, len(users[dir]) != 0), Uses: append([]Use{}, k.uses...), UsedBy: append([]string{}, users[dir]...)}
		w.each(dir, map[string]bool{}, func(k *kustomization) { one.Broken = one.Broken || len(k.problems) != 0 })
		one.Problems = append([]Problem{}, k.problems[:min(len(k.problems), left)]...)
		left -= len(one.Problems)
		out.Kustomizations = append(out.Kustomizations, one)
	}
}

func roleOf(k *kustomization, used bool) string {
	switch {
	case k.kind == types.ComponentKind:
		return "component"
	case used && !slices.ContainsFunc(k.uses, func(u Use) bool { return u.Field != "components" }):
		return "base"
	}
	return "overlay"
}

// runConfined starts the process. Most tests do its work without one.
var runConfined = renders.Run

// run has a process do a task in a folder.
func run(ctx context.Context, name string, t task) (map[string]any, error) {
	input, err := json.Marshal(t)
	if err != nil {
		return nil, err
	}
	opening, cancel := context.WithTimeout(ctx, limits.Time)
	defer cancel()
	at, err := openFolder(opening, name)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return refused(whyNot(err)), nil
	}
	defer func() { _ = at.root.Close() }()
	body, err := runConfined(ctx, limits, input, at.answer)
	var ended *confined.Ended
	switch {
	case errors.As(err, &ended):
		return refused(refusal(ended.Why)), nil
	case errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		return refused(confined.Time), nil
	case errors.Is(err, confined.ErrReplaced):
		return nil, resource.NewError("UNAVAILABLE", "The plugin was updated on the disk. Restart Omniview, and try again.")
	case errors.Is(err, confined.ErrUnavailable):
		return nil, resource.NewError("UNAVAILABLE", "Omniview cannot start the separate process that renders a kustomization.")
	case err != nil:
		return nil, err
	}
	var out map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if decoder.Decode(&out) != nil {
		return nil, resource.NewError("INTERNAL", "The separate process gave no answer.")
	}
	return out, nil
}

func refused(why refusal) map[string]any {
	return map[string]any{"problems": []any{map[string]any{"code": string(why), "file": ".", "index": 0}}}
}
