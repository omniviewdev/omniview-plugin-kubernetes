package kustomize

import (
	"bytes"
	"encoding/json"
	"net/http"
	"path"
	"slices"
	"time"

	"sigs.k8s.io/kustomize/api/types"
	kubeyaml "sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

const renders confined.Work = "kustomize"

var (
	// limits are what one process may take, which does one render.
	limits = confined.Limits{Memory: 512 << 20, Time: 10 * time.Second, Output: 32 << 20}
	// patience is how long the renders of one answer may take together. Steps are only made when somebody asks for them, and
	// one after the other, so they have more.
	patience, patienceOfSteps = 30 * time.Second, 90 * time.Second
	// queueing is how long a request waits for the ones before it.
	queueing = 20 * time.Second
)

// Worker does the work of a process that a task starts. The program calls it before anything else, and it answers false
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

// task is what a process gets. It never has the path of the folder.
type task struct {
	Do   string
	Path string
	// Upto is how many entries of the kustomization are rendered. Without it that is the file as it is.
	Upto int
	// Lacks is the entry that is left out of them, counted from 1.
	Lacks int
	// Marks say which object is which.
	Marks []marked
	// Before is another result, to compare this one with. Left is how many fields the answer has room for.
	Before json.RawMessage
	Left   int
	// Differ, List and Keep say what is wanted of the result.
	Differ, List, Keep, Digests bool
	// Whole keeps the digests of names beside the fields that have none.
	Whole bool
	// Object is the one to answer the text of.
	Object *Object
}

const (
	doScan   = "scan"
	doOpen   = "open"
	doMark   = "mark"
	doRender = "render"
)

// came is what a process answers. Only Answer goes to the page.
type came struct {
	Answer made
	// Failed is why the render failed.
	Failed refusal
	Marks  []marked
	// Kept is a result, as the next process gets it. Between them nobody reads it, which would take many times its size.
	Kept json.RawMessage
	// Digests are of each object, as it was rendered.
	Digests [][]byte
	Left    int
	Opened  opened
}

// opened is a kustomization without its content.
type opened struct {
	Dir, File string
	// Bases are those that render alone.
	Bases   []string
	Entries []Entry
}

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
	// Defaults are the places of a live object that the server filled. They are left out.
	Defaults int `json:"defaults,omitempty"`
	// Files is the text of the files beside a live object, with the names that have a digest marked in both.
	Files string `json:"files,omitempty"`
	Cut   bool   `json:"cut"`
}

// made is what the process answers, and what the page gets.
type made struct {
	// Problems are why there is no result. The rest is empty then, except for the steps before the one that failed.
	Problems       []Problem       `json:"problems"`
	Kustomizations []Kustomization `json:"kustomizations,omitempty"`
	// Cut says that the folder has more than was read.
	Cut     bool     `json:"cut,omitempty"`
	Entries []Entry  `json:"entries,omitempty"`
	Steps   []Step   `json:"steps,omitempty"`
	Objects []Object `json:"objects,omitempty"`
	Object  *Text    `json:"object,omitempty"`
	Change  *Change  `json:"change,omitempty"`
	Live    *Live    `json:"live,omitempty"`
}

func does(p program, input []byte) []byte {
	p.Note([]byte("began"))
	var t task
	if json.Unmarshal(input, &t) != nil {
		panic("no task")
	}
	w := &work{files: newFiles(p), known: map[string]*kustomization{}, whole: t.Whole}
	out := came{Answer: made{Problems: []Problem{}}}
	if t.Do == doScan {
		w.scan(&out.Answer)
	} else if k := w.ready(t.Path, &out.Answer); k != nil {
		w.one(k, &t, &out)
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(out) != nil {
		panic("no answer")
	}
	return body.Bytes()
}

// one does what is asked of one kustomization, with one render at most.
func (w *work) one(k *kustomization, t *task, out *came) {
	entries, err := entriesOf(k.spec)
	if err != nil {
		out.Failed = failedBuild
		return
	}
	if t.Do == doOpen {
		out.Opened = opened{Dir: k.dir, File: k.file}
		for _, use := range k.uses {
			if use.Field == "resources" || use.Field == "bases" {
				out.Opened.Bases = append(out.Opened.Bases, use.Path)
			}
		}
		for _, e := range entries {
			out.Opened.Entries = append(out.Opened.Entries, Entry{e.field, e.index, k.nameOf(e.field, e.index)})
		}
		return
	}
	spec := k.spec
	if t.Upto > 0 && t.Upto <= len(entries) {
		until := entries[t.Upto-1].until
		if t.Lacks > 0 && t.Lacks <= t.Upto {
			if until = without(until, entries[t.Lacks-1]); until == nil {
				return
			}
		}
		body, err := json.Marshal(until)
		if err == nil {
			spec = types.Kustomization{}
			err = spec.Unmarshal(body)
		}
		if err == nil {
			err = w.replace(k, until)
		}
		if err != nil {
			out.Failed = failedBuild
			return
		}
	}
	if t.Do == doMark {
		if out.Marks, err = w.marks(k, spec); err != nil {
			out.Marks, out.Failed = nil, whyNot(err)
		}
		return
	}
	objects, err := w.build(k.dir, t.Marks)
	if err != nil {
		out.Failed = whyNot(err)
		return
	}
	if t.List {
		for _, b := range objects {
			out.Answer.Objects = append(out.Answer.Objects, b.Object)
		}
	}
	if t.Object != nil {
		w.pick(objects, *t.Object, k, &out.Answer)
	}
	if out.Left = t.Left; t.Differ {
		var before []built
		decoder := json.NewDecoder(bytes.NewReader(t.Before))
		decoder.UseNumber() // As the objects have them that were rendered.
		if len(t.Before) != 0 && decoder.Decode(&before) != nil {
			panic("no result to compare with")
		}
		change := compare(before, objects, &out.Left)
		out.Answer.Change = &change
	}
	if t.Digests {
		for _, b := range objects {
			out.Digests = append(out.Digests, b.Raw)
		}
	}
	if t.Keep {
		if out.Kept, err = json.Marshal(objects); err != nil {
			out.Failed = failedBuild
		}
	}
}

// pick answers the text of one object. Of two that cannot be told apart it answers none.
func (w *work) pick(objects []built, wanted Object, k *kustomization, out *made) {
	var found []built
	for _, b := range objects {
		if b.is(wanted) {
			found = append(found, b)
		}
	}
	switch len(found) {
	case 0:
		out.Problems = append(out.Problems, Problem{Code: missing, File: k.file}) // The files changed since it was listed.
	case 1:
		out.Object = textOf(found[0])
	default:
		out.Problems = append(out.Problems, Problem{Code: ambiguous, File: k.file})
	}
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

const maxText = 256 << 10

func textOf(b built) *Text { return textIn(b, masker) }

func textIn(b built, masker manifests.Masker) *Text {
	out := &Text{Object: b.Object}
	body, err := kubeyaml.Marshal(masker.Mask(b.id(), b.Fields, &out.Hidden))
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
