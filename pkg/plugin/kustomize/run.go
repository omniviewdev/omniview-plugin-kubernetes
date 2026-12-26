package kustomize

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// request is what the page asks of a folder.
type request struct {
	Do, Path, To string
	Object       Object
	// Step is the one entry to explain.
	Step *Entry
}

const (
	askScan    = "scan"
	askEntries = "entries"
	askSteps   = "steps"
	askResult  = "result"
	askObject  = "object"
	askCompare = "compare"
)

// ambiguous is an object that cannot be told from another one.
const ambiguous refusal = "unknown"

// outOfTime is the word of a process that is ended at its limit too.
const outOfTime refusal = confined.Time

// runConfined starts a process. Most tests do its work without one.
var runConfined = renders.Run

// session answers one request. Every render is in a process of its own, and all of them read the same files.
type session struct {
	at *folder
}

// An open request keeps its files and results in this program, so there are a few of them only. Steps take long and have
// a place of their own.
var (
	requests   = make(chan struct{}, 2)
	ofSteps    = make(chan struct{}, 1)
	errWaiting = errors.New("others are before it")
)

// busy is a request that waited for others and was not begun.
const busy refusal = "busy"

func enter(ctx context.Context, r request) (leave func(), err error) {
	room := requests
	if r.Do == askSteps {
		room = ofSteps
	}
	late := time.NewTimer(queueing)
	defer late.Stop()
	select {
	case room <- struct{}{}:
		return func() { <-room }, nil
	case <-late.C:
		return nil, errWaiting
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// run answers a request about a folder.
func run(ctx context.Context, name string, r request) (map[string]any, error) {
	return answered(inFolder(ctx, name, r, func(ctx context.Context, s *session, out *made) error { return s.answer(ctx, r, out) }))
}

func answered(out made, err error) (map[string]any, error) {
	if err != nil {
		return nil, err
	}
	return native(out)
}

// inFolder does a work with an open folder, when its turn comes and for as long as the patience lasts.
func inFolder(ctx context.Context, name string, r request, work func(context.Context, *session, *made) error) (made, error) {
	out := made{Problems: []Problem{}}
	leave, err := enter(ctx, r)
	if err == errWaiting { //nolint:errorlint // It is the one of enter.
		out.fail(busy, ".")
		return out, nil
	}
	if err != nil {
		return out, err
	}
	defer leave()
	length := patience
	if r.Do == askSteps {
		length = patienceOfSteps
	}
	within, cancel := context.WithTimeout(ctx, length)
	defer cancel()
	at, err := openFolder(within, name)
	if err != nil {
		out.fail(whyNot(err), ".")
	} else {
		defer func() { _ = at.root.Close() }()
		err = work(within, &session{at}, &out)
	}
	switch {
	case ctx.Err() != nil:
		return out, ctx.Err()
	case within.Err() != nil && len(out.Problems) == 0:
		out.fail(outOfTime, ".")
	case errors.Is(err, confined.ErrReplaced):
		return out, resource.NewError("UNAVAILABLE", "The plugin was updated on the disk. Restart Omniview, and try again.")
	case errors.Is(err, confined.ErrUnavailable):
		return out, resource.NewError("UNAVAILABLE", "Omniview cannot start the separate process that renders a kustomization.")
	case err != nil && within.Err() == nil && at != nil:
		return out, resource.NewError("INTERNAL", "The separate process gave no answer.")
	}
	return out, nil
}

func native(out made) (map[string]any, error) {
	body, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	var value map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	return value, decoder.Decode(&value)
}

func (m *made) fail(why refusal, file string) {
	m.Problems = append(m.Problems, Problem{Code: why, File: file})
}

// process has a new process do a task. A limit that ends it is why the task failed.
func (s *session) process(ctx context.Context, t task) (out came, err error) {
	input, err := json.Marshal(t)
	if err != nil {
		return out, err
	}
	body, err := runConfined(ctx, limits, input, s.at.answer)
	var ended *confined.Ended
	switch {
	case errors.As(err, &ended):
		out.Failed = refusal(ended.Why)
		return out, nil
	case err != nil:
		return out, err
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	return out, decoder.Decode(&out)
}

func (s *session) answer(ctx context.Context, r request, out *made) error {
	switch r.Do {
	case askScan:
		found, err := s.process(ctx, task{Do: doScan})
		if err != nil {
			return err
		}
		if *out = found.Answer; found.Failed != "" {
			*out = made{Problems: []Problem{}}
			out.fail(found.Failed, ".")
		}
		return nil
	case askEntries:
		k, _, err := s.open(ctx, r.Path, out)
		out.Entries = k.Entries
		return err
	case askSteps:
		return s.steps(ctx, r, out)
	case askCompare:
		from, err := s.render(ctx, r.Path, task{Keep: true}, out)
		if err != nil {
			return err
		}
		to, err := s.render(ctx, r.To, task{Differ: true, Before: from.Kept, Left: maxFields}, out)
		// Without both of them, whole and marked, there is no verdict.
		if len(out.Problems) == 0 {
			out.Change = to.Answer.Change
		}
		return err
	case askObject:
		found, err := s.render(ctx, r.Path, task{Object: &r.Object}, out)
		out.Object = found.Answer.Object
		return err
	}
	found, err := s.render(ctx, r.Path, task{List: true}, out)
	out.Objects = found.Answer.Objects
	return err
}

// open checks a kustomization. It answers false when that has a problem.
func (s *session) open(ctx context.Context, path string, out *made) (opened, bool, error) {
	found, err := s.process(ctx, task{Do: doOpen, Path: path})
	if err != nil {
		return opened{}, false, err
	}
	if out.Problems = append(out.Problems, found.Answer.Problems...); found.Failed != "" {
		out.fail(found.Failed, path)
	}
	return found.Opened, len(found.Answer.Problems) == 0 && found.Failed == "", nil
}

// render renders a whole kustomization for what the task wants of it. A failure becomes a problem with its place.
func (s *session) render(ctx context.Context, path string, t task, out *made) (came, error) {
	k, ok, err := s.open(ctx, path, out)
	if err != nil || !ok {
		return came{}, err
	}
	marks, err := s.process(ctx, task{Do: doMark, Path: k.Dir})
	if err != nil {
		return came{}, err
	}
	if marks.Failed.isLimit() {
		out.fail(marks.Failed, k.File)
		return came{}, nil
	}
	t.Do, t.Path, t.Marks = doRender, k.Dir, marks.Marks
	found, err := s.process(ctx, t)
	if err != nil {
		return came{}, err
	}
	if found.Failed != "" {
		problem, err := s.blame(ctx, k, found.Failed, 0)
		out.Problems = append(out.Problems, problem)
		return came{}, err
	}
	if marks.Failed != "" && (t.Differ || t.Keep) {
		out.fail(ambiguous, k.File) // It renders, and only the marks do not.
		return came{}, nil
	}
	out.Problems = append(out.Problems, found.Answer.Problems...)
	return found, nil
}

// steps says what the entries of a kustomization change, or one of them. It has one process at a time.
func (s *session) steps(ctx context.Context, r request, out *made) error {
	k, ok, err := s.open(ctx, r.Path, out)
	if err != nil || !ok {
		return err
	}
	if len(k.Entries) == 0 {
		return nil
	}
	e := &explainer{session: s, k: k, left: maxFields, known: map[int]outcome{}}
	from, to := 0, len(k.Entries)
	if r.Step != nil {
		at := slices.IndexFunc(k.Entries, func(e Entry) bool { return e.Field == r.Step.Field && e.Index == r.Step.Index })
		if at < 0 {
			out.fail(missing, k.File) // The file changed since its entries were listed.
			return nil
		}
		from, to = at, at+1
	}
	if err := e.explain(ctx, from, to); err != nil {
		return err
	}
	// Only the steps after the last one that was rendered can say why the whole does not render.
	if e.waiting != 0 && to == len(k.Entries) {
		first := to - e.waiting
		if e.failed.isLimit() {
			first = len(e.steps)
		}
		problem, err := s.blame(ctx, k, e.failed, first+1)
		out.Problems = append(out.Problems, problem)
		if at := first - from; at >= 0 && at < len(e.steps) {
			e.steps[at].State = stepFailed
		}
		out.Steps = e.steps
		return err
	}
	err = e.prove(ctx, from)
	if out.Steps = e.steps; err == nil && ctx.Err() != nil {
		out.fail(outOfTime, k.File)
	}
	return err
}

// outcome is what a render gave, to the last letter.
type outcome struct {
	failed  bool
	digests [][]byte
}

func (o outcome) equal(other outcome) bool {
	return o.failed == other.failed && slices.EqualFunc(o.digests, other.digests, bytes.Equal)
}

// explainer finds out what entries change.
type explainer struct {
	*session
	k     opened
	steps []Step
	left  int
	// known are the outcomes with so many entries.
	known map[int]outcome
	// waiting counts the last entries that did not render, and failed is why.
	waiting int
	failed  refusal
}

// upto renders so many entries and compares the result with another one.
func (e *explainer) upto(ctx context.Context, n int, before json.RawMessage) (came, error) {
	marks, err := e.process(ctx, task{Do: doMark, Path: e.k.Dir, Upto: n})
	if err != nil {
		return came{}, err
	}
	if marks.Failed.isLimit() {
		return came{Failed: marks.Failed}, nil
	}
	found, err := e.process(ctx, task{Do: doRender, Path: e.k.Dir, Upto: n, Marks: marks.Marks, Differ: true, Before: before, Left: e.left, Keep: true, Digests: true})
	if err == nil && !found.Failed.isLimit() {
		e.known[n] = outcome{found.Failed != "", found.Digests}
	}
	return found, err
}

// explain renders the entries from one to another, each with those before it.
func (e *explainer) explain(ctx context.Context, from, to int) error {
	var last json.RawMessage
	skipped := false
	for n := from; n > 0; n-- { // The result to begin with is the last one that there is.
		found, err := e.upto(ctx, n, nil)
		if err != nil && ctx.Err() == nil {
			return err
		}
		if err != nil || found.Failed.isLimit() {
			e.unknown(from, to, cmp.Or(found.Failed, outOfTime))
			return nil
		}
		if found.Failed == "" {
			last = found.Kept
			break
		}
		skipped = true
	}
	for i := from; i < to; i++ {
		found, err := e.upto(ctx, i+1, last)
		if err != nil && ctx.Err() == nil {
			return err
		}
		if err != nil {
			e.unknown(i, to, outOfTime)
			return nil
		}
		if found.Failed != "" {
			e.unknown(i, i+1, found.Failed)
			continue
		}
		entry := e.k.Entries[i]
		step := Step{Field: entry.Field, Index: entry.Index, Name: entry.Name, State: stepUnknown, Before: e.waiting != 0 || skipped, Change: *found.Answer.Change}
		switch {
		case step.empty():
			step.State = stepAlone
		case len(step.Added)+len(step.Removed)+len(step.Changed) != 0 || step.Order || len(step.Unknown) == 0:
			step.State = stepChanges
		}
		e.waiting, e.failed, skipped = 0, "", false
		last, e.left = found.Kept, found.Left
		e.steps = append(e.steps, step)
	}
	return nil
}

// unknown adds entries of which nothing can be said. The first one that failed is why, unless a limit came after it: then
// nobody knows whether a later entry would have helped.
func (e *explainer) unknown(from, to int, why refusal) {
	for _, entry := range e.k.Entries[from:to] {
		e.steps = append(e.steps, Step{Field: entry.Field, Index: entry.Index, Name: entry.Name, State: stepUnknown})
	}
	if e.waiting += to - from; e.failed == "" || why.isLimit() {
		e.failed = why
	}
}

// with is what so many entries give.
func (e *explainer) with(ctx context.Context, n int) (outcome, error) {
	if known, ok := e.known[n]; ok {
		return known, nil
	}
	found, err := e.digestsOf(ctx, task{Upto: n})
	if err == nil {
		e.known[n] = found
	}
	return found, err
}

func (e *explainer) digestsOf(ctx context.Context, t task) (outcome, error) {
	t.Do, t.Path, t.Digests = doRender, e.k.Dir, true
	found, err := e.process(ctx, t)
	if err == nil && found.Failed.isLimit() {
		err = found.Failed
	}
	return outcome{found.Failed != "", found.Digests}, err
}

// prove renders the whole without each entry that changed nothing in its step. Only when that gives the same does the
// entry change nothing. Otherwise it needs a later one, which it looks for.
func (e *explainer) prove(ctx context.Context, from int) error {
	for i := range e.steps {
		if e.steps[i].State != stepAlone {
			continue
		}
		err := e.proveOne(ctx, from+i, &e.steps[i])
		var limit refusal
		if err != nil && !errors.As(err, &limit) && ctx.Err() == nil {
			return err
		}
	}
	return nil
}

func (e *explainer) proveOne(ctx context.Context, i int, step *Step) error {
	differs := func(n int) (bool, error) {
		whole, err := e.with(ctx, n)
		if err != nil {
			return false, err
		}
		less, err := e.digestsOf(ctx, task{Upto: n, Lacks: i + 1})
		return !whole.equal(less), err
	}
	all := len(e.k.Entries)
	if whole, err := e.with(ctx, all); err != nil || whole.failed {
		return err
	}
	needed, err := differs(all)
	if err != nil {
		return err
	}
	if !needed {
		step.State = stepNothing
		return nil
	}
	// It makes no difference up to low, and one up to high.
	low, high := i+1, all
	for high-low > 1 {
		middle := low + (high-low)/2
		needed, err := differs(middle)
		if err != nil {
			return err
		}
		if needed {
			high = middle
		} else {
			low = middle
		}
	}
	if high > i+1 {
		step.State, step.With = stepWith, &e.k.Entries[high-1]
	}
	return nil
}

// isLimit says that no single entry is why.
func (r refusal) isLimit() bool {
	return r == outOfTime || r == manyObjects || r == largeOutput || r == confined.Memory
}

// blame finds the entry that makes a render fail, in the lowest kustomization that fails by itself. entry counts from 1,
// and is 0 when it is not known yet.
func (s *session) blame(ctx context.Context, k opened, why refusal, entry int) (Problem, error) {
	out := Problem{Code: why, File: k.File}
	fails := func(dir string, upto int) (refusal, error) {
		found, err := s.process(ctx, task{Do: doRender, Path: dir, Upto: upto})
		return found.Failed, err
	}
	if why.isLimit() {
		return out, nil
	}
	seen := map[string]bool{}
	for _, dir := range k.Bases {
		if seen[dir] {
			continue
		}
		seen[dir] = true
		below, err := fails(dir, 0)
		if err != nil {
			return out, onlyTime(ctx, err)
		}
		if below != "" {
			found, err := s.process(ctx, task{Do: doOpen, Path: dir})
			if err != nil {
				return out, onlyTime(ctx, err)
			}
			return s.blame(ctx, found.Opened, below, 0)
		}
	}
	if entry == 0 { // The first one from which on every render fails.
		for entry = len(k.Entries); entry > 1; entry-- {
			before, err := fails(k.Dir, entry-1)
			if err != nil {
				return out, onlyTime(ctx, err)
			}
			if before == "" {
				break
			}
			out.Code = before
		}
	}
	if entry > 0 && entry <= len(k.Entries) {
		e := k.Entries[entry-1]
		out.Field, out.Index, out.Name = e.Field, e.Index, e.Name
	}
	return out, nil
}

// onlyTime leaves out that the time is over: what is known by then is told.
func onlyTime(ctx context.Context, err error) error {
	if ctx.Err() == context.DeadlineExceeded {
		return nil
	}
	return err
}
