// Package nodewait joins a terminal that waits for a Node shell to the host's question about it. A page opens the terminal
// first, in the person's own press, and then asks for `node-shell-start`: the host asks the person, and only the action's
// run lets the terminal create its privileged Pod. It lives in the process, so a plugin that reloads has forgotten every yes.
package nodewait

import (
	"context"
	"errors"
	"sync"
)

// Key names one waiting terminal: the Node of a connection, and the value the page made for this one press.
type Key struct{ Connection, Node, UID, Terminal string }

// The lines a terminal says when there will be no start.
const (
	NotStarted = "No Node shell was started."
	NotAsked   = "Not started: Omniview could not ask for a confirmation."
)

// Start is what the person approved.
type Start struct{ Image, Namespace string }

// Answer is what a waiting terminal is told: the approved start, or the line it says instead.
type Answer struct {
	Start    Start
	Approved bool
	Words    string
	// Asked is the action's context, of an approved start: once it has ended there is no start any more.
	Asked context.Context
}

// Wait is one terminal that waits.
type Wait struct {
	key     Key
	answer  chan Answer
	done    chan struct{}
	once    sync.Once
	started bool
	told    bool
	unsure  bool
}

var waiting sync.Map // Key -> *Wait

// Expect registers the one terminal that waits for key, until Release; ok is false when one waits already.
func Expect(key Key) (*Wait, bool) {
	w := &Wait{key: key, answer: make(chan Answer, 1), done: make(chan struct{})}
	if _, taken := waiting.LoadOrStore(key, w); taken {
		return nil, false
	}
	return w, true
}

// Answer is where the one answer comes, if one does.
func (w *Wait) Answer() <-chan Answer { return w.answer }

// Report says, once, what came of an approved start: whether its Pod was made for a terminal that was still there.
func (w *Wait) Report(started bool) {
	w.once.Do(func() {
		w.started = started
		close(w.done)
	})
}

// Refused says, once, that nothing was started and that the terminal has said why.
func (w *Wait) Refused() {
	w.once.Do(func() {
		w.told = true
		close(w.done)
	})
}

// Unsure says, once, that nobody knows whether the Pod was made: its answer was lost.
func (w *Wait) Unsure() {
	w.once.Do(func() {
		w.unsure = true
		close(w.done)
	})
}

// ErrUnsure is a yes whose Pod may have been made.
var ErrUnsure = errors.New("nobody knows whether the Pod of the shell was made")

// ErrTold is a yes that started nothing, for a reason that the terminal has said.
var ErrTold = errors.New("the terminal has said why no shell was started")

// Release ends the wait: a yes that nothing came of by now started nothing.
func (w *Wait) Release() {
	waiting.CompareAndDelete(w.key, w)
	w.Report(false)
}

// Confirm gives the approved start to the terminal that waits for key, once, and answers when that terminal says what came of
// it. Nothing was started when none waits, or when it ended first. An error is ErrTold, ErrUnsure, or a ctx that ended before the terminal said.
func Confirm(ctx context.Context, key Key, start Start) (started bool, err error) {
	found, ok := waiting.LoadAndDelete(key)
	if !ok {
		return false, nil
	}
	w := found.(*Wait)
	w.answer <- Answer{Start: start, Approved: true, Asked: ctx}
	select {
	case <-w.done:
		switch {
		case w.told:
			return false, ErrTold
		case w.unsure:
			return false, ErrUnsure
		}
		return w.started, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

// Cancel tells the terminal that waits for key, if one does, that there will be no start, in the words it shows.
func Cancel(key Key, words string) {
	if found, ok := waiting.LoadAndDelete(key); ok {
		found.(*Wait).answer <- Answer{Words: words}
	}
}

// Waiting says whether a terminal still waits for the answer of key.
func Waiting(key Key) bool {
	_, ok := waiting.Load(key)
	return ok
}
