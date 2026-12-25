package logs

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// A followed stream belongs to ONE container, by its ID. The kubelet reads a log by the NAME of the container, so whatever ends a stream (the container's exit,
// a cut connection) the plugin asks the Pod what became of that one container before the source hears anything of it: while it runs, the same stream reads on from
// its last line; once another container stands under the name, what was not read of it is read from the previous container's log, and only then does the source
// end. Where the rest cannot be read, the stream says so. The source's new instance then says why, and reads the new container from its first line.

// followWaits are the waits between two reads of a Pod that still names a container as running after its stream ended: the kubelet ends the stream of a container
// that exits before the status says it has. There are as many retries as waits, and no more.
var followWaits = []time.Duration{250 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second}

const (
	// statusReads is how many of the retries a stream that ended cleanly spends on the Pod before it takes a container that is still named as running for one
	// whose stream was cut. A stream that failed was cut, and is read on at once.
	statusReads = 4
	// lineBuffer is the longest line that is held until it is whole; a longer one is passed on in parts.
	lineBuffer = 64 << 10
	// maxEnded bounds the containers remembered as read to their end.
	maxEnded = 4096
	// lostText is what the stream says, as a line of its own, where the rest of a container's log cannot be read. A plugin has no way to write a marker of
	// the SDK's: its stream is bytes, so the line is drawn to read as one.
	lostText = "--- some lines may be missing: the end of this container's log could not be read ---"
	// previousText ends the lines of a container that was given up on and are read ahead of its successor's.
	previousText = "--- above: the end of the previous container's log ---"
)

// errAnotherContainer refuses, or ends, the log of a container that has been replaced under its name. It is one to try again: the pod watch gives the source
// its new instance, which the SDK then opens in its place.
var errAnotherContainer = resourcev2.NewError("UNAVAILABLE", "")

// endedLogs remembers the containers whose logs were read to their end after they were replaced, each with the time of its last line.
type endedLogs struct {
	mu    sync.Mutex
	last  map[string]int64
	order []string
}

func (e *endedLogs) add(instance string, last int64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.last == nil {
		e.last = map[string]int64{}
	}
	if _, known := e.last[instance]; !known {
		if len(e.order) == maxEnded {
			delete(e.last, e.order[0])
			e.order = slices.Delete(e.order, 0, 1)
		}
		e.order = append(e.order, instance)
	}
	e.last[instance] = max(last, e.last[instance])
}

// reaches says that a stream that would resume after that time has nothing left to read of the container.
func (e *endedLogs) reaches(instance string, after time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	last, known := e.last[instance]
	return known && after.UnixMicro() >= time.Unix(0, last).UnixMicro()
}

// givenUp are the containers whose follow ended before their logs were read to the end, by what they ran in: the next container under the name reads or says
// what is left of one, ahead of its own lines.
type givenUp struct {
	mu   sync.Mutex
	left map[logTarget]leftOff
}

// leftOff is how far a container was read.
type leftOff struct {
	instance string
	last     int64
}

func (g *givenUp) put(target logTarget, at leftOff) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.left == nil || len(g.left) == maxEnded {
		g.left = map[logTarget]leftOff{}
	}
	g.left[target] = at
}

// resumed forgets a container that a stream reads again: nothing of it is left to a successor.
func (g *givenUp) resumed(target logTarget, instance string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.left[target].instance == instance {
		delete(g.left, target)
	}
}

// inherit takes what was left of a container that ran before instance.
func (g *givenUp) inherit(target logTarget, instance string) (leftOff, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	at, known := g.left[target]
	if !known || at.instance == instance {
		return leftOff{}, false
	}
	delete(g.left, target)
	return at, true
}

// containerFollow is the follow of one container: an io.Reader of whole lines over the streams that are read of its log one after the other.
type containerFollow struct {
	k      *logKind
	log    logging.Logger
	ctx    context.Context
	stop   <-chan struct{}
	client kubernetes.Interface
	req    openRequest
	// attach hands a new body to the reader that closes it, and refuses once that reader is closed.
	attach func(io.ReadCloser) bool

	src *bufio.Reader
	// out is what was read and not yet taken; it may point into src or carry, and is emptied before either is written again.
	out []byte
	end error
	// carry holds the head of a line that is longer than the buffer of src, until the line is whole: one that is cut off is read again whole.
	carry []byte
	// passing says that src is inside a line too long to be held, and dropping that this line is one already delivered.
	passing, dropping bool

	// last is the time of the last line passed on, and atLast how many lines had that time.
	last   int64
	atLast int
	// skipAt and skipped drop, of a stream that was opened again, the lines up to the point: skipping says that it has not been reached.
	skipping        bool
	skip            int64
	skipAt, skipped int

	tries int
	// final says that src is the last stream of this container, and finalEnd how the source's stream ends after it.
	final    bool
	finalEnd error
}

func (f *containerFollow) Read(p []byte) (int, error) {
	for {
		if len(f.out) > 0 {
			n := copy(p, f.out)
			f.out = f.out[n:]
			return n, nil
		}
		if f.end != nil {
			return 0, f.end
		}
		chunk, err := f.src.ReadSlice('\n')
		long := errors.Is(err, bufio.ErrBufferFull)
		switch {
		case f.passing && (err == nil || long):
			if !f.dropping {
				f.out = chunk
			}
			f.passing = long
		case long:
			// A line is held whole up to the length the SDK cuts lines at.
			f.carry = append(f.carry, chunk...)
			if len(f.carry) > logsv2.MaxLineBytes {
				f.out = f.keep(f.carry)
				f.passing, f.dropping = true, f.out == nil
				f.carry = f.carry[:0]
			}
		case err == nil:
			line := chunk
			if len(f.carry) > 0 {
				line = append(f.carry, chunk...)
				f.carry = f.carry[:0]
			}
			f.out = f.keep(line)
		default:
			f.cut(err, chunk)
		}
	}
}

// cut takes the end of src, with what was read of a line that no line feed ended.
func (f *containerFollow) cut(cause error, chunk []byte) {
	if !f.passing {
		partial := append(bytes.Clone(f.carry), chunk...)
		f.carry = f.carry[:0]
		f.over(cause, partial)
		return
	}
	// The start of a line too long to be held is passed on already: it is ended here, so that nothing is joined to it, and what was lost of it is said.
	complete, dropping := f.final, f.dropping
	f.passing = false
	f.over(cause, nil)
	if dropping {
		return
	}
	ended := []byte{'\n'}
	if !complete {
		ended = append(ended, lostLine(f.last)...)
	}
	f.out = append(ended, f.out...)
}

// keep is the line to pass on: nothing for one that was delivered already, and the line that says of a gap ahead of one where the stream opened again did not
// reach back to the point.
func (f *containerFollow) keep(line []byte) []byte {
	ts, timed := lineTime(line)
	if !timed {
		return line
	}
	var gap []byte
	if f.skipping {
		if ts < f.skip || ts == f.skip && f.skipped < f.skipAt {
			if ts == f.skip {
				f.skipped++
			}
			return nil
		}
		f.skipping = false
		if f.skipped < f.skipAt {
			gap = lostLine(f.skip)
		}
	}
	switch {
	case ts > f.last:
		f.last, f.atLast, f.tries = ts, 1, 0
	case ts == f.last:
		f.atLast++
	}
	if gap != nil {
		return append(gap, line...)
	}
	return line
}

func lineTime(line []byte) (int64, bool) {
	at, _, found := bytes.Cut(line, []byte{' '})
	if !found || len(at) > len(time.RFC3339Nano) {
		return 0, false
	}
	t, err := time.Parse(time.RFC3339Nano, string(at))
	if err != nil {
		return 0, false
	}
	return t.UnixNano(), true
}

// lostLine is the line that says of a gap, a microsecond after the last line that was read.
func lostLine(after int64) []byte {
	return saidLine(after, lostText)
}

func saidLine(after int64, text string) []byte {
	return []byte(time.Unix(0, after).Add(time.Microsecond).UTC().Format(time.RFC3339Nano) + " " + text + "\n")
}

// finish ends the follow for good: partial is the last line of a log that nothing more will be read of, and it is the one a person looks for before a crash.
func (f *containerFollow) finish(end error, partial []byte) {
	if len(partial) > 0 {
		f.out = f.keep(append(partial, '\n'))
	}
	f.end = end
}

// giveUp ends the follow of a container whose log may hold more: the SDK opens the source again, or its successor reads what is left.
func (f *containerFollow) giveUp(end error) {
	f.k.gaveUp.put(f.req.target, leftOff{instance: f.req.instance, last: f.last})
	f.end = end
}

// over decides what follows the end of src: another stream of the same container, or the end.
func (f *containerFollow) over(cause error, partial []byte) {
	select {
	case <-f.stop:
		// The stream was closed here: nothing is asked of a container that nobody follows.
		f.end = cause
		return
	case <-f.ctx.Done():
		f.end = cause
		return
	default:
	}
	switch {
	case errors.Is(cause, errLogGone):
		f.end = cause
		return
	case f.final:
		f.finish(f.finalEnd, partial)
		f.k.ended.add(f.req.instance, f.last)
		return
	}
	clean := cause == io.EOF
	for ; f.tries <= len(followWaits); f.tries++ {
		if f.tries > 0 && !f.wait(followWaits[f.tries-1]) {
			f.giveUp(cause)
			return
		}
		// A container that the pod watch has told to be replaced, or to have ended, stays so: only one it still names as running is asked about.
		fate, known := f.seen()
		if !known || fate.instance == f.req.instance && fate.running || fate.instance == "" {
			// The watch may be about to tell of the end of a stream that ended cleanly.
			if clean && f.tries == 0 {
				continue
			}
			var err error
			fate, known, err = f.look()
			switch {
			case apierrors.IsNotFound(err):
				f.finish(cause, partial)
				return
			case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
				if end := f.asSeen(cause); end == io.EOF {
					f.finish(end, partial)
				} else {
					f.giveUp(end)
				}
				return
			case err != nil:
				continue
			case !known:
				f.finish(cause, partial)
				return
			}
		}
		switch {
		case fate.instance != "" && fate.instance != f.req.instance:
			if fate.previous != f.req.instance {
				f.finish(errAnotherContainer, partial)
				f.lose()
				return
			}
			if f.again(fate, true, false) {
				return
			}
		case fate.running:
			// The status may not have caught up with the end of a stream that ended cleanly.
			if clean && f.tries < statusReads {
				continue
			}
			if f.again(fate, false, true) {
				f.tries++
				return
			}
		default:
			result := error(io.EOF)
			if fate.goesOn(f.req.instance) {
				result = errAnotherContainer
			}
			// The kubelet ends the follow of a container that exited once it has sent all of it; a stream that failed has not.
			if clean {
				f.finish(result, partial)
				// A container that exited writes no more: a stream that would resume after its last line has nothing to read.
				if result != io.EOF {
					f.k.ended.add(f.req.instance, f.last)
				}
				return
			}
			if f.again(fate, false, false) {
				if !f.final {
					f.final, f.finalEnd = true, result
				}
				return
			}
		}
	}
	// The Pod or the log could not be read for as long as it is tried: the SDK opens the source again.
	f.giveUp(errAnotherContainer)
}

// seen is the fate of the container as the pod watch last told it.
func (f *containerFollow) seen() (containerFate, bool) {
	return f.k.catalogs.fate(f.req.target.origin, f.req.target.pod, f.req.target.container)
}

// look reads the Pod, of a read that no cache answers, for the fate of the container in it. It is not known of a Pod of another UID: that one is the
// source's no longer. Streams that ask for one Pod at one moment share the read.
func (f *containerFollow) look() (containerFate, bool, error) {
	target := f.req.target
	key := target.origin.connection + "/" + target.namespace + "/" + target.pod
	read, err, _ := f.k.gets.Do(key, func() (any, error) {
		return f.client.CoreV1().Pods(target.namespace).Get(f.ctx, target.pod, metav1.GetOptions{})
	})
	if err != nil {
		return containerFate{}, false, err
	}
	pod := read.(*corev1.Pod)
	if f.req.pod != "" && pod.UID != f.req.pod {
		return containerFate{}, false, nil
	}
	fate, known := fateInPod(pod, target.container)
	return fate, known, nil
}

// replacedByLog says that the log under the name is of another container than this one, although the fate still names this one: a status may lag what the
// kubelet serves. The previous log then holds lines that were written after the container before this one ended.
func (f *containerFollow) replacedByLog(fate containerFate) bool {
	if fate.instance != f.req.instance {
		return false
	}
	// Under a name that no container ran under before this one, any previous log is its own.
	var after time.Time
	switch {
	case !fate.restarted:
	case fate.previous != "":
		after = fate.previousEnded
	default:
		after = fate.started
	}
	if fate.restarted && after.IsZero() {
		return false
	}
	tail := int64(1)
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, &corev1.PodLogOptions{
		Container: f.req.target.container, Previous: true, Timestamps: true, TailLines: &tail,
	}).Stream(f.ctx)
	if err != nil {
		return false
	}
	defer func() { _ = body.Close() }()
	line, _ := bufio.NewReader(body).ReadSlice('\n')
	ts, timed := lineTime(line)
	// The status tells its times to the second.
	return timed && (!fate.restarted || time.Unix(0, ts).After(after.Add(time.Second)))
}

// asSeen is how a stream ends where the Pod may not be read: as the pod watch has it.
func (f *containerFollow) asSeen(cause error) error {
	if cause == io.EOF && f.k.goesOn(f.ctx, f.log, f.client, f.req.target, f.req.instance) {
		return errAnotherContainer
	}
	return cause
}

// lose says that the rest of the container's log is lost, after whatever is still to be taken.
func (f *containerFollow) lose() {
	after := f.last
	switch {
	case after != 0:
	case f.req.resume != nil:
		after = f.req.resume.After.UnixNano()
	default:
		after = f.k.clock.Now().UnixNano()
	}
	f.out, f.end = append(f.out, lostLine(after)...), errAnotherContainer
	f.k.ended.add(f.req.instance, after)
}

// options are those of a read of the log from the point on: the current log, or the previous.
func (f *containerFollow) options(previous, follow bool) *corev1.PodLogOptions {
	opts := logOptions(f.req)
	opts.Previous, opts.Follow = previous, follow
	if f.last != 0 {
		// The server takes a time to the second, and the lines of it that were delivered are dropped here. The bound is a resume's: a stream that
		// does not reach back to the point says so.
		at, tail := metav1.NewTime(time.Unix(0, f.last)), int64(siglogs.ResumeMaxLines)
		opts.SinceTime, opts.TailLines = &at, &tail
	}
	return opts
}

// again reads the log of the container from the last line on: the current one, or the previous. A previous log that the API server does not have ends the follow
// with the gap said. It says false where the log could not be asked for, to try again.
func (f *containerFollow) again(fate containerFate, previous, follow bool) bool {
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, f.options(previous, follow)).Stream(f.ctx)
	if err != nil {
		if _, refused := badRequest(err); previous && refused {
			f.lose()
			return true
		}
		return false
	}
	// The log was read by name: a container that is followed must still be the one when its stream is open.
	if !previous && f.replacedByLog(fate) {
		_ = body.Close()
		return f.again(fate, true, false)
	}
	if !f.attach(body) {
		f.end = context.Canceled
		return true
	}
	f.src = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer)
	if previous {
		f.final, f.finalEnd = true, errAnotherContainer
	}
	if f.last != 0 {
		f.skipping, f.skip, f.skipAt, f.skipped = true, f.last, f.atLast, 0
	}
	return true
}

// wait waits out d, and says false once the stream is closed.
func (f *containerFollow) wait(d time.Duration) bool {
	select {
	case <-f.stop:
		return false
	case <-f.ctx.Done():
		return false
	default:
	}
	if d <= 0 {
		return true
	}
	select {
	case <-f.k.clock.After(d):
		return true
	case <-f.stop:
		return false
	case <-f.ctx.Done():
		return false
	}
}

// opened is the stream of a followed container as it was opened: body where the name still stands for that container. Where another stands there, it is the
// previous log, where that is the container's, or the line that says of the gap for a stream that resumes; a first open with neither is one to try again. No
// Pod is read for it where the pod watch knows the container: the previous log tells what the watch has not.
func (f *containerFollow) opened(body io.ReadCloser) (io.ReadCloser, error) {
	fate, known := f.seen()
	if !known {
		// A Pod that cannot be read says nothing of its containers: the log is read by name.
		fate, known, _ = f.look()
	}
	replaced := known && fate.instance != "" && fate.instance != f.req.instance
	if !replaced && (!known || !f.replacedByLog(fate)) {
		f.src = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer)
		f.k.gaveUp.resumed(f.req.target, f.req.instance)
		return body, nil
	}
	_ = body.Close()
	if !replaced || fate.previous == f.req.instance {
		previous, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, f.options(true, false)).Stream(f.ctx)
		if err == nil {
			f.final, f.finalEnd = true, errAnotherContainer
			f.src = bufio.NewReaderSize(&goneGuard{src: previous}, lineBuffer)
			f.k.gaveUp.resumed(f.req.target, f.req.instance)
			return previous, nil
		}
		if _, refused := badRequest(err); !refused {
			return nil, err
		}
	}
	if f.req.resume == nil {
		return nil, errAnotherContainer
	}
	empty := io.NopCloser(strings.NewReader(""))
	f.src = bufio.NewReader(empty)
	f.lose()
	f.k.gaveUp.resumed(f.req.target, f.req.instance)
	return empty, nil
}

// inherit puts what is left of a container that was given up on ahead of the first lines of its successor.
func (f *containerFollow) inherit() {
	if f.req.resume != nil {
		return
	}
	left, known := f.k.gaveUp.inherit(f.req.target, f.req.instance)
	if !known {
		return
	}
	rest := &containerFollow{k: f.k, req: f.req, last: left.last, atLast: 1}
	rest.req.resume, rest.req.since, rest.req.tail = nil, nil, int64(siglogs.ResumeMaxLines)
	rest.ctx, rest.stop = f.ctx, f.stop
	fate, seen := f.seen()
	if seen && fate.previous == left.instance {
		body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, rest.options(true, false)).Stream(f.ctx)
		if err == nil {
			defer func() { _ = body.Close() }()
			if left.last != 0 {
				rest.skipping, rest.skip, rest.skipAt = true, left.last, 1
			}
			rest.src, rest.final, rest.finalEnd = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer), true, io.EOF
			lines, err := io.ReadAll(rest)
			if err == nil {
				if len(lines) > 0 {
					f.out = append(lines, saidLine(rest.last, previousText)...)
				}
				return
			}
		}
	}
	after := left.last
	if after == 0 {
		after = f.k.clock.Now().UnixNano()
	}
	f.out = lostLine(after)
}

// follows says that a request is a follow of one container by its ID.
func (req openRequest) follows() bool {
	return req.follow && !req.previous && req.instance != ""
}
