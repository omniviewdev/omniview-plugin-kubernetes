package kustomize

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// request is what the page asks of a folder.
type request struct {
	Do, Path, To string
	Object       Object
}

const (
	askScan    = "scan"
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

// run answers a request about a folder.
func run(ctx context.Context, name string, r request) (map[string]any, error) {
	within, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	out := made{Problems: []Problem{}}
	at, err := openFolder(within, name)
	if err != nil {
		out.fail(whyNot(err), ".")
	} else {
		defer func() { _ = at.root.Close() }()
		err = (&session{at}).answer(within, r, &out)
	}
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case within.Err() != nil && len(out.Problems) == 0:
		out.fail(outOfTime, ".")
	case errors.Is(err, confined.ErrReplaced):
		return nil, resource.NewError("UNAVAILABLE", "The plugin was updated on the disk. Restart Omniview, and try again.")
	case errors.Is(err, confined.ErrUnavailable):
		return nil, resource.NewError("UNAVAILABLE", "Omniview cannot start the separate process that renders a kustomization.")
	case err != nil && within.Err() == nil && at != nil:
		return nil, resource.NewError("INTERNAL", "The separate process gave no answer.")
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	var native map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	return native, decoder.Decode(&native)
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
	case askSteps:
		return s.steps(ctx, r.Path, out)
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

// steps renders a kustomization once for each entry, with those before it.
func (s *session) steps(ctx context.Context, path string, out *made) error {
	k, ok, err := s.open(ctx, path, out)
	if err != nil || !ok {
		return err
	}
	// The marks of the next step are made while this one is rendered.
	type result struct {
		marks []marked
		err   error
	}
	ahead, stop := context.WithCancel(ctx)
	marks := make(chan result, 1)
	defer func() {
		stop()
		for range marks { //nolint:revive // Until its process has ended.
		}
	}()
	go func() {
		defer close(marks)
		for i := range k.Entries {
			found, err := s.process(ahead, task{Do: doMark, Path: k.Dir, Upto: i + 1})
			select {
			case marks <- result{found.Marks, err}:
			case <-ahead.Done():
				return
			}
		}
	}()
	left := maxFields
	var last []built
	outcomes := make([]outcome, len(k.Entries))
	waiting := 0
	var failed refusal
	for i, e := range k.Entries {
		step := Step{Field: e.Field, Index: e.Index, Name: e.Name, State: stepUnknown}
		var found came
		err := ctx.Err()
		if err == nil {
			next := <-marks
			if err = next.err; err == nil {
				found, err = s.process(ctx, task{Do: doRender, Path: k.Dir, Upto: i + 1, Marks: next.marks, Differ: true, Before: last, Left: left, Keep: true})
			}
		}
		if err != nil && ctx.Err() == nil {
			return err
		}
		if err != nil {
			found.Failed = outOfTime
		}
		if found.Failed != "" {
			if waiting++; waiting == 1 {
				failed = found.Failed
			}
			outcomes[i].failed = true
			out.Steps = append(out.Steps, step)
			continue
		}
		step.Before = waiting != 0
		waiting, failed = 0, ""
		step.Change = *found.Answer.Change
		switch {
		case step.empty():
			step.State = stepNothing
		case len(step.Added)+len(step.Removed)+len(step.Changed) != 0 || step.Order || len(step.Unknown) == 0:
			step.State = stepChanges
		}
		last, left = found.Kept, found.Left
		for _, b := range last {
			outcomes[i].digests = append(outcomes[i].digests, b.Raw)
		}
		out.Steps = append(out.Steps, step)
	}
	if err := s.prove(ctx, k, outcomes, out.Steps); err != nil {
		return err
	}
	if waiting == 0 {
		if ctx.Err() != nil {
			out.fail(outOfTime, k.File)
		}
		return nil
	}
	// The whole kustomization does not render, and the first of the last ones that failed is why.
	at := len(out.Steps) - waiting
	if !failed.isLimit() {
		out.Steps[at].State = stepFailed
	}
	problem, err := s.blame(ctx, k, failed, at+1)
	out.Problems = append(out.Problems, problem)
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

// prove renders the whole without each entry that changed nothing in its step. Only when that gives the same does the
// entry change nothing. Otherwise it needs a later one, which it looks for.
func (s *session) prove(ctx context.Context, k opened, outcomes []outcome, steps []Step) error {
	whole := len(outcomes)
	var idle []int
	for i := range steps {
		if steps[i].State == stepNothing {
			steps[i].State = stepUnknown
			idle = append(idle, i)
		}
	}
	if whole == 0 || outcomes[whole-1].failed {
		return nil
	}
	differs := func(i, upto int) (bool, error) {
		found, err := s.process(ctx, task{Do: doRender, Path: k.Dir, Upto: upto, Lacks: i + 1, Digests: true})
		if err == nil && found.Failed.isLimit() {
			err = found.Failed
		}
		return !outcomes[upto-1].equal(outcome{found.Failed != "", found.Digests}), err
	}
	one := func(i int) error {
		needed, err := differs(i, whole)
		if err != nil {
			return err
		}
		if !needed {
			steps[i].State = stepNothing
			return nil
		}
		// It makes no difference up to low, and one up to high.
		low, high := i+1, whole
		for high-low > 1 {
			middle := low + (high-low)/2
			needed, err := differs(i, middle)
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
			steps[i].State, steps[i].With = stepWith, &k.Entries[high-1]
		}
		return nil
	}
	next := make(chan int)
	failed := make(chan error, 2)
	for range cap(failed) {
		go func() {
			var first error
			for i := range next {
				var limit refusal
				if err := one(i); err != nil && !errors.As(err, &limit) && ctx.Err() == nil && first == nil {
					first = err
				}
			}
			failed <- first
		}()
	}
	for _, i := range idle {
		next <- i
	}
	close(next)
	return errors.Join(<-failed, <-failed)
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
