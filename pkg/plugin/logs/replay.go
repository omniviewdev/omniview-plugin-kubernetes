package logs

import (
	"bytes"
	"errors"
	"io"
	"sync"
	"time"
)

// The replay count is the plugin's half of the SDK's replay markers.
//
// A session that asks for replay markers is told where the replay of each source ends: the SDK flags
// the first n lines of the stream a source opens as replay, and sends a caught-up event after the
// n-th. n is the kind's to say, and the container kind says it with one more read of the container's
// log: the request of the stream, with follow off, read to its end and counted (logKind.replayCount).
// The count is made before each first opening of a source, so it delays that opening.
//
// What the count owes the stream:
//
//   - It counts what the stream will deliver first, not what the container holds. The request is the
//     stream's own (logOptions: tail, since, previous, container, timestamps) with follow off, and
//     none of the clamps of a finite read.
//   - It counts the lines the SDK's reader will read, as that reader reads them: a line is what a line
//     feed ends. A record that has no line feed yet (the kubelet ends a finite read with it and holds
//     it back from a follow of a running container until it is complete) is not a line. The last
//     record of a stream that ENDS where the body does is one, because the reader gets what is left at
//     the end: the stream of a previous container, whose follow ends at its end.
//   - It changes nothing about the stream. It only reads.
//   - It ends the source, as the stream does, when the log is gone: the kubelet's sentence for a log it
//     cannot read is no line, so the count of it is the end of the source (goneGuard), and not a count.
//
// What it costs: one extra read of the same tail per opened source, and no memory of its own beyond
// one chunk (replayCountChunk) per count at a time, whatever the tail or the length of a line: the body
// is counted as it arrives and dropped.
//
// A reading of a range (a since time and no tail) is not counted at all: the count would read the whole
// range once more. Its replay is unknown (logsv2.ErrReplayUnknown).
//
// What bounds it: replayCountBound, for the whole read, from the request to the last byte. A count that
// is not had by then is not a failed open (the stream would have opened): the kind returns
// logsv2.ErrReplayUnknown, which leaves the opening without markers and no caught-up event, and the
// next opening of the source counts again. No number is guessed: a zero would mark the source caught up
// before its replay.

// replayCountBound is the longest a replay count may take, from the request to the last byte. The
// opening of a source waits for its count, and so do SESSION_READY and the source's slot among the
// session's, and the SDK adds no timer to it: this is the longest the count can delay a source's first
// line. A count costs milliseconds on loopback and the transfer of the tail on a real link: 5 s is 10 MB
// at 16 Mbit/s. A count slower than that is a stalled kubelet or a very slow link, and the stream that
// follows it would be slow too.
const replayCountBound = 5 * time.Second

// replayCountChunk is the size of the buffer a count reads its body through: the whole of its own
// memory.
const replayCountChunk = 32 << 10

var replayBuffers = sync.Pool{New: func() any {
	buffer := make([]byte, replayCountChunk)
	return &buffer
}}

var lineFeed = []byte{'\n'}

// lineCount is what one pass over a body found.
type lineCount struct {
	lines    int64 // line feeds
	bytes    int64 // bytes read
	endsOpen bool  // the last byte is not a line feed
}

// countLines reads r to its end and counts its line feeds, through one buffer of replayCountChunk
// bytes: it holds no line, however long.
func countLines(r io.Reader) (lineCount, error) {
	buffer := replayBuffers.Get().(*[]byte)
	defer replayBuffers.Put(buffer)
	var found lineCount
	for {
		n, err := r.Read(*buffer)
		if n > 0 {
			chunk := (*buffer)[:n]
			found.bytes += int64(n)
			found.lines += int64(bytes.Count(chunk, lineFeed))
			found.endsOpen = chunk[n-1] != '\n'
		}
		switch {
		case errors.Is(err, io.EOF):
			return found, nil
		case err != nil:
			return lineCount{}, err
		}
	}
}

// replayResult is what a count found.
type replayResult struct {
	lines   int64
	bytes   int64
	unknown bool // not had within its bound: the replay's end is not known
}
