// Package debugwait joins a terminal that waits for a debug container to the action that adds it. A page opens the terminal
// first, in the person's own press, and then adds the container: an addition that is refused is said to the terminal, which
// would else wait for a container that never comes.
package debugwait

import "sync"

// Key names one debug container of one Pod of a connection.
type Key struct{ Connection, Namespace, Pod, Container string }

var waiting sync.Map // Key -> chan string

// Expect is told of the refusal of the addition of key, if there is one, until release is called.
func Expect(key Key) (refused <-chan string, release func()) {
	words := make(chan string, 1)
	waiting.Store(key, words)
	return words, func() { waiting.CompareAndDelete(key, words) }
}

// Refused tells the terminal that waits for key, if one does, why the container was not added.
func Refused(key Key, words string) {
	if found, ok := waiting.LoadAndDelete(key); ok {
		found.(chan string) <- words
	}
}
