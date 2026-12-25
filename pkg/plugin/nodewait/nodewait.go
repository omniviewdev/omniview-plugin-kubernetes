// Package nodewait joins a terminal that waits for a Node shell to the host's question about it. A page opens the terminal
// first, in the person's own press, and then asks for `node-shell-start`: the host asks the person, and only the action's
// run lets the terminal create its privileged Pod. It lives in the process, so a plugin that reloads has forgotten every yes.
package nodewait

import "sync"

// Key names one waiting terminal: the Node of a connection, and the value the page made for this one press.
type Key struct{ Connection, Node, UID, Terminal string }

// Start is what the person approved.
type Start struct{ Image, Namespace string }

var waiting sync.Map // Key -> chan Start

// Expect registers the one terminal that waits for key, until release is called; ok is false when one waits already.
// The answer is one approved Start, or a closed channel when there will be none.
func Expect(key Key) (answer <-chan Start, release func(), ok bool) {
	words := make(chan Start, 1)
	if _, taken := waiting.LoadOrStore(key, words); taken {
		return nil, nil, false
	}
	return words, func() { waiting.CompareAndDelete(key, words) }, true
}

// Confirm gives the approved start to the terminal that waits for key, once; false when none waits.
func Confirm(key Key, start Start) bool {
	found, ok := waiting.LoadAndDelete(key)
	if ok {
		found.(chan Start) <- start
	}
	return ok
}

// Cancel tells the terminal that waits for key, if one does, that there will be no start.
func Cancel(key Key) {
	if found, ok := waiting.LoadAndDelete(key); ok {
		close(found.(chan Start))
	}
}
