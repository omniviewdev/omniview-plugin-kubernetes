// Package confined runs work on data that nobody can trust in a process of its own, which the program starts from its
// own binary. A template or a schema can take memory without end, and nothing in Go ends a goroutine from outside. A
// process can be ended, and the system can limit it.
//
// The two talk over the standard input and output of the process, and nothing goes by its arguments, its environment
// or a file. The process gets an environment without anything of the program in it, and what it prints is dropped.
package confined

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"runtime/metrics"
	"slices"
	"strings"
	"sync"
	"time"
)

// Limits are what one piece of work may take.
type Limits struct {
	Memory uint64
	Time   time.Duration
	// Output is the number of bytes that the process may write, with all that it asks for.
	Output int
}

// What a process can run into.
const (
	Memory = "memory"
	Time   = "time"
	Output = "output"
	// Crash is an end without a result that no limit explains.
	Crash = "crash"
)

// Ended says that the process gave no result, with the last note that the work left. It tells nothing that the process
// printed.
type Ended struct {
	Why  string
	Note []byte
}

func (e *Ended) Error() string { return "the separate process ended: " + e.Why }

var (
	// ErrUnavailable says that no process could be started, or that none may be: the program did not call Main.
	ErrUnavailable = errors.New("the separate process cannot be started")
	// ErrReplaced says that the binary is not the one that this program runs from.
	ErrReplaced = errors.New("the program was replaced on the disk")
)

const (
	together = 2 // processes of one kind of work
	maxNoise = 16 << 10
	memoryUp = 101 // the exit code of a process that ends itself at the limit of memory

	hello  = 'h'
	input  = 'i'
	answer = 'a'
	note   = 'n'
	ask    = 'q'
	result = 'r'
)

type greeting struct {
	Build  string
	Memory uint64
	Time   time.Duration
}

var (
	// ready has the kinds of work that this program does when it is started for one.
	// Each has its own room, so none waits for another kind.
	ready sync.Map
)

// build names what the binary was made from, so that a process of another one is noticed before it gets anything.
func build() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return ""
	}
	out := info.GoVersion + " " + info.Main.Version
	for _, s := range info.Settings {
		if strings.HasPrefix(s.Key, "vcs.") || s.Key == "-ldflags" {
			out += " " + s.Value
		}
	}
	return out
}

// Work names one kind of work. A program can have more than one, and each has a Main.
type Work string

func (w Work) argument() string { return "omniview-confined-" + string(w) }

// Main has to be called for each kind of work before anything else in a program that uses Run. In a process that Run
// started for this kind it does the work and answers true, and the program ends. Elsewhere it answers false.
func (w Work) Main(work func(*Process, []byte) []byte) bool {
	if len(os.Args) != 2 || os.Args[1] != w.argument() {
		ready.Store(w, make(chan struct{}, together))
		return false
	}
	p := &Process{out: os.Stdout, answers: make(chan []byte)}
	// Nothing but the frames goes out. What the libraries print can quote a value.
	if null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0); err == nil {
		os.Stdout, os.Stderr = null, null
	}
	log.SetOutput(io.Discard)
	slog.SetDefault(slog.New(slog.DiscardHandler))
	kind, body, err := receive(os.Stdin, 1<<16)
	var limits greeting
	if err != nil || kind != hello || json.Unmarshal(body, &limits) != nil || limits.Memory == 0 || limits.Time <= 0 {
		return true
	}
	if confine(limits) != nil {
		return true
	}
	watch(limits)
	p.send(hello, []byte(build()))
	inputs := make(chan []byte)
	go func() {
		for {
			kind, body, err := receive(os.Stdin, 1<<32-1)
			switch {
			case err != nil: // The program is gone, or it wants no result any more.
				os.Exit(0)
			case kind == input:
				inputs <- body
			case kind == answer:
				p.answers <- body
			}
		}
	}()
	p.send(result, work(p, <-inputs))
	return true
}

// watch ends this process at its limits. The system enforces them too, but with room for what the runtime of Go only
// reserves, and the program that started it ends it as well, as long as it lives.
func watch(limits greeting) {
	debug.SetMemoryLimit(int64(limits.Memory / 4 * 3))
	debug.SetMaxStack(int(limits.Memory / 4))
	time.AfterFunc(limits.Time+5*time.Second, func() { os.Exit(1) })
	go func() {
		sample := []metrics.Sample{{Name: "/memory/classes/total:bytes"}, {Name: "/memory/classes/heap/released:bytes"}}
		for range time.Tick(5 * time.Millisecond) {
			metrics.Read(sample)
			if sample[0].Value.Uint64()-sample[1].Value.Uint64() > limits.Memory {
				os.Exit(memoryUp)
			}
		}
	}()
}

// Process is what the work has of its surroundings.
type Process struct {
	out     io.Writer
	answers chan []byte
}

// Note leaves word of how far the work is, for the case that it never ends.
func (p *Process) Note(body []byte) { p.send(note, body) }

// Ask has the program answer a question. The work asks one at a time.
func (p *Process) Ask(question []byte) []byte {
	p.send(ask, question)
	return <-p.answers
}

func (p *Process) send(kind byte, body []byte) {
	if send(p.out, kind, body) != nil {
		os.Exit(0)
	}
}

func send(to io.Writer, kind byte, body []byte) error {
	head := make([]byte, 5)
	head[0] = kind
	binary.BigEndian.PutUint32(head[1:], uint32(len(body)))
	if _, err := to.Write(head); err != nil {
		return err
	}
	_, err := to.Write(body)
	return err
}

var errTooLong = errors.New("more than may be written")

// receive reads a frame. It takes no memory for bytes that were only announced.
func receive(from io.Reader, limit int) (byte, []byte, error) {
	var head [5]byte
	if _, err := io.ReadFull(from, head[:]); err != nil {
		return 0, nil, err
	}
	size := int64(binary.BigEndian.Uint32(head[1:]))
	if size > int64(limit) {
		return 0, nil, errTooLong
	}
	var body bytes.Buffer
	body.Grow(int(min(size, 1<<20)))
	if _, err := io.CopyN(&body, from, size); err != nil {
		return 0, nil, err
	}
	return head[0], body.Bytes(), nil
}

// noise keeps the start of what the process prints, only to see why it ended.
type noise struct{ bytes.Buffer }

func (n *noise) Write(p []byte) (int, error) {
	if room := maxNoise - n.Len(); room > 0 {
		n.Buffer.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

// Run has a new process do the work, and answers its result. The process is gone when it returns, however it ends.
// answers gets what the work asks, and an error of it ends the work: then the result is the last note.
func (w Work) Run(ctx context.Context, limits Limits, task []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
	known, ok := ready.Load(w)
	if !ok {
		return nil, ErrUnavailable
	}
	room := known.(chan struct{})
	select {
	case room <- struct{}{}:
		defer func() { <-room }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	self, err := os.Executable()
	if err != nil {
		return nil, ErrUnavailable
	}
	within, cancel := context.WithTimeout(ctx, limits.Time)
	defer cancel()
	cmd := exec.CommandContext(within, itself(self), w.argument())
	cmd.Dir = filepath.Dir(self)
	cmd.Env = environment // Not nil, which would be the environment of the program.
	cmd.WaitDelay = 5 * time.Second
	var printed noise
	cmd.Stderr = &printed
	to, err := cmd.StdinPipe()
	if err != nil {
		return nil, ErrUnavailable
	}
	from, err := cmd.StdoutPipe()
	if err != nil {
		return nil, ErrUnavailable
	}
	release, err := start(cmd, limits)
	if err != nil {
		return nil, ErrUnavailable
	}
	defer release()
	var last []byte
	out, err := converse(within, to, from, limits, task, answers, &last)
	if err != nil {
		cancel()
	}
	_ = to.Close()
	ended := cmd.Wait()
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case err == nil:
		return out, nil
	case errors.Is(err, errTooLong):
		return nil, &Ended{Output, last}
	case errors.Is(err, ErrReplaced):
		return nil, err
	case errors.Is(within.Err(), context.DeadlineExceeded):
		return nil, &Ended{Time, last}
	case errors.Is(err, errPipe):
	default:
		return last, err // The one of answers.
	}
	var code *exec.ExitError
	text := printed.String()
	switch {
	case errors.As(ended, &code) && code.ExitCode() == memoryUp, slices.ContainsFunc(outOfMemory, func(words string) bool { return strings.Contains(text, words) }):
		return nil, &Ended{Memory, last}
	case last == nil:
		return nil, ErrUnavailable
	}
	return nil, &Ended{Crash, last}
}

// outOfMemory is what the runtimes of Go and C say when the system refuses them memory, also for a new thread.
var outOfMemory = []string{"out of memory", "cannot allocate memory", "address space", "stack exceeds", "failed to allocate", "failed to create new OS thread", "pthread_create failed"}

var errPipe = errors.New("the process is gone")

func converse(ctx context.Context, to io.Writer, from io.Reader, limits Limits, task []byte, answers func(context.Context, []byte) ([]byte, error), last *[]byte) ([]byte, error) {
	mine := build()
	greets, err := json.Marshal(greeting{mine, limits.Memory, limits.Time})
	if err != nil {
		return nil, err
	}
	if send(to, hello, greets) != nil {
		return nil, errPipe
	}
	kind, body, err := receive(from, 1<<16)
	if err != nil {
		return nil, errPipe
	}
	if kind != hello || string(body) != mine {
		return nil, ErrReplaced
	}
	if send(to, input, task) != nil {
		return nil, errPipe
	}
	for left := limits.Output; ; {
		kind, body, err := receive(from, left)
		if errors.Is(err, errTooLong) {
			return nil, err
		}
		if err != nil {
			return nil, errPipe
		}
		left -= len(body)
		switch kind {
		case note:
			*last = body
		case result:
			return body, nil
		case ask:
			out, err := answers(ctx, body)
			if err != nil {
				return nil, err
			}
			if send(to, answer, out) != nil {
				return nil, errPipe
			}
		}
	}
}
