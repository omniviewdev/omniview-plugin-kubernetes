package logs

import (
	"bytes"
	"errors"
	"io"
	"strings"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// A kubelet that cannot read the log of a container still answers 200. The kubelet of Kubernetes 1.35 writes
// zero bytes before it hands the request to the container runtime, which sends the 200, and writes what went
// wrong as the body. The client gets a sentence where the log should be, and nothing in the response tells
// the one from the other. A pod that is being deleted is where this is seen: its containers are removed from
// the runtime while the pod is still in the cluster, and the pod's status still holds their IDs. (The
// development branch of the kubelet writes those zero bytes after the runtime has been asked for the
// container's status, so its first sentence is a Bad Request: failure treats it as UNAVAILABLE, not as this.)
//
// The sentences are the kubelet's own words, and no contract:
//
//   - the runtime has no container with the ID of the status: "unable to retrieve container logs for
//     containerd://<id>";
//   - the file of the log is not there: "failed to try resolving symlinks in path "<path>": lstat <path>: no
//     such file or directory" and "failed to open log file "<path>": open <path>: no such file or directory"
//     (newer kubelets say "failed to resolve log path" for the first).
//
// The plugin asks for timestamps in every read, and the kubelet puts one before each line of a log, so a log
// never starts with one of the sentences. Only the first line of a stream, whole, is looked at, and only for
// these: a line of the application that says the same is a line, and so is any later line of the stream.

// reasonLogGone is what a source whose container has no log to read ends with: the viewer shows it.
const reasonLogGone = "The container's log is gone"

// errLogGone is how the stream of such a source ends. It is no failure: the source has no log to give and will
// have none, and the SDK does not open it again.
var errLogGone = siglogs.EndedError{Reason: reasonLogGone}

// headNoContainer starts the sentence of a container that the runtime does not have; the container, as
// "<runtime>://<id>", follows it.
const headNoContainer = "unable to retrieve container logs for "

// headsNoFile start the sentences about the file of a log; "no such file or directory" ends them.
var headsNoFile = []string{`failed to try resolving symlinks in path "`, `failed to resolve log path "`, `failed to open log file "`}

const noSuchFile = "no such file or directory"

// goneHeads is how each of the sentences starts.
var goneHeads = append([]string{headNoContainer}, headsNoFile...)

// goneLineMax is the longest first line that can be one of the sentences, which hold a path or two. A start of
// a stream that is longer than this and has no line break is not held any longer.
const goneLineMax = 4 << 10

// goneChunk is how much of the start of a stream is read at a time while it is held.
const goneChunk = 512

// isLogGone says whether line, the first line of a stream without its line break, is one of the sentences, whole.
func isLogGone(line string) bool {
	if container, ok := strings.CutPrefix(line, headNoContainer); ok {
		runtime, id, found := strings.Cut(container, "://")
		return found && runtime != "" && id != "" && !strings.ContainsAny(container, " \t")
	}
	for _, head := range headsNoFile {
		if strings.HasPrefix(line, head) {
			return strings.HasSuffix(line, noSuchFile)
		}
	}
	return false
}

// couldBeGone says whether the start of a stream is, so far, the start of one of the sentences: it is one
// of their beginnings or it begins with one.
func couldBeGone(start []byte) bool {
	for _, head := range goneHeads {
		n := min(len(start), len(head))
		if string(start[:n]) == head[:n] {
			return true
		}
	}
	return false
}

// firstLine is the first line of b without its line break (and the carriage return before it), and whether
// the line is whole: whether b holds the line break that ends it.
func firstLine(b []byte) (line string, whole bool) {
	i := bytes.IndexByte(b, '\n')
	if i < 0 {
		return string(b), false
	}
	return strings.TrimSuffix(string(b[:i]), "\r"), true
}

// goneGuard is the reader a log stream is read through for the sentence of a log that is gone. It hands the
// stream on as it is, unless the stream starts with one of the sentences: that it ends with errLogGone, and it
// hands none of it on.
//
// It holds the start of the stream back only while it could still be a sentence. The first byte of a log is
// the first of a timestamp, which none of the sentences starts with, so a log is handed on as it arrives, the
// first read of it included and with no copy, and a follow of a container that says nothing yet is not waited
// on for more than the read of it was. A start that could be a sentence is held until its first line is whole,
// which is a line break or the end of the stream, and then it is one or it is handed on.
type goneGuard struct {
	src io.Reader
	// head is the start of the stream while it is held, and after it, until it has been handed on. err is
	// what src said with it: it is said after head, and again for as long as the guard is read.
	head []byte
	err  error
	// held says that head is held back, because it could still be a sentence. passed says that the start of
	// the stream is known not to be one.
	held, passed bool
}

// Read implements io.Reader.
func (g *goneGuard) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if !g.held && !g.passed {
		n, err := g.src.Read(p)
		if n == 0 || !couldBeGone(p[:n]) {
			g.passed = n > 0 || err != nil
			return n, err
		}
		g.held, g.head, g.err = true, append(g.head, p[:n]...), err
	}
	for g.held {
		gone, known := g.verdict()
		if !known {
			var chunk [goneChunk]byte
			n, err := g.src.Read(chunk[:])
			g.head, g.err = append(g.head, chunk[:n]...), err
			continue
		}
		g.held, g.passed = false, true
		if gone {
			g.head, g.err = nil, errLogGone
		}
	}
	if len(g.head) > 0 {
		n := copy(p, g.head)
		g.head = g.head[n:]
		if len(g.head) > 0 {
			return n, nil
		}
		return n, g.err
	}
	if g.err != nil {
		return 0, g.err
	}
	return g.src.Read(p)
}

// verdict says whether the start of the stream that is held is one of the sentences, and whether that is known
// yet. It is not one when it is cut off before its line is whole, or is too long to be one.
func (g *goneGuard) verdict() (gone, known bool) {
	if !couldBeGone(g.head) {
		return false, true
	}
	line, whole := firstLine(g.head)
	switch {
	case whole || errors.Is(g.err, io.EOF):
		return isLogGone(line), true
	case g.err != nil || len(g.head) >= goneLineMax:
		return false, true
	}
	return false, false
}
