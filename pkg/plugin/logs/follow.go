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
	statusReads = 3
	// lineBuffer is the longest line that is held until it is whole; a longer one is passed on in parts.
	lineBuffer = 64 << 10
	// maxEnded bounds the containers remembered as read to their end.
	maxEnded = 4096
	// lostText is what the stream says, as a line of its own, where the rest of a container's log cannot be read.
	lostText = "some lines may be missing: the end of this container's log could not be read"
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
	// out is what was read and not yet taken; it points into src where it can, and is emptied before src is read again.
	out []byte
	end error
	// passing says that src is inside a line longer than its buffer, and dropping that this line is one already delivered.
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
		whole := err == nil
		long := errors.Is(err, bufio.ErrBufferFull)
		switch {
		case f.passing:
			if !f.dropping {
				f.out = chunk
			}
			f.passing = long
		case whole || long:
			f.out = f.keep(chunk)
			f.passing, f.dropping = long, long && f.out == nil
		}
		if whole || long {
			continue
		}
		// What is left is a line with no line feed: it is passed on where nothing more of this log will be read, and read again whole otherwise.
		var partial []byte
		if !f.passing {
			partial = bytes.Clone(chunk)
		}
		f.passing = false
		f.over(err, partial)
	}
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
	return []byte(time.Unix(0, after).Add(time.Microsecond).UTC().Format(time.RFC3339Nano) + " " + lostText + "\n")
}

// over decides what follows the end of src: another stream of the same container, or the end.
func (f *containerFollow) over(cause error, partial []byte) {
	done := func(end error) {
		if len(partial) > 0 {
			f.out = f.keep(partial)
		}
		f.end = end
	}
	select {
	case <-f.stop:
		// The stream was closed here: nothing is asked of a container that nobody follows.
		done(cause)
		return
	case <-f.ctx.Done():
		done(cause)
		return
	default:
	}
	switch {
	case errors.Is(cause, errLogGone):
		done(cause)
		return
	case f.final:
		done(f.finalEnd)
		f.k.ended.add(f.req.instance, f.last)
		return
	}
	clean := cause == io.EOF
	// What the pod watch has told of a replacement needs no read: a container that is replaced stays replaced.
	if fate, known := f.k.catalogs.fate(f.req.target.origin, f.req.target.pod, f.req.target.container); known && fate.previous == f.req.instance && f.again(true, false) {
		f.final, f.finalEnd = true, errAnotherContainer
		return
	}
	for ; f.tries <= len(followWaits); f.tries++ {
		if f.tries > 0 && !f.wait(followWaits[f.tries-1]) {
			done(cause)
			return
		}
		fate, known, err := f.look()
		switch {
		case apierrors.IsNotFound(err):
			done(cause)
			return
		case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
			done(f.asSeen(cause))
			return
		case err != nil:
			continue
		case !known:
			done(cause)
			return
		case fate.instance != "" && fate.instance != f.req.instance:
			if f.replaced(fate) {
				return
			}
		case fate.running:
			// The status may not have caught up with the end of a stream that ended cleanly.
			if clean && f.tries < statusReads {
				continue
			}
			if f.again(false, true) {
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
				done(result)
				// A container that exited writes no more: a stream that would resume after its last line has nothing to read.
				if result != io.EOF {
					f.k.ended.add(f.req.instance, f.last)
				}
				return
			}
			if f.again(false, false) {
				f.final, f.finalEnd = true, result
				return
			}
		}
	}
	// The Pod or the log could not be read for as long as it is tried: the SDK opens the source again.
	done(errAnotherContainer)
}

// look reads the Pod, of a read that no cache answers, for the fate of the container in it. It is not known of a Pod of another UID: that one is the
// source's no longer.
func (f *containerFollow) look() (containerFate, bool, error) {
	pod, err := f.client.CoreV1().Pods(f.req.target.namespace).Get(f.ctx, f.req.target.pod, metav1.GetOptions{})
	if err != nil || f.req.pod != "" && pod.UID != f.req.pod {
		return containerFate{}, false, err
	}
	fate, known := fateInPod(pod, f.req.target.container)
	return fate, known, nil
}

// asSeen is how a stream ends where the Pod may not be read: as the pod watch has it.
func (f *containerFollow) asSeen(cause error) error {
	if cause == io.EOF && f.k.goesOn(f.ctx, f.log, f.client, f.req.target, f.req.instance) {
		return errAnotherContainer
	}
	return cause
}

// replaced goes on with the rest of a container that another stands in the place of: from the previous log where that is its log, and by saying that the rest
// is lost where it is not. It says false where the log could not be asked for, to try again.
func (f *containerFollow) replaced(fate containerFate) bool {
	if fate.previous == f.req.instance {
		if f.again(true, false) {
			f.final, f.finalEnd = true, errAnotherContainer
			return true
		}
		return false
	}
	f.lose()
	return true
}

// lose ends the follow with the line that says that the rest of the container's log is lost.
func (f *containerFollow) lose() {
	after := f.last
	switch {
	case after != 0:
	case f.req.resume != nil:
		after = f.req.resume.After.UnixNano()
	default:
		after = f.k.clock.Now().UnixNano()
	}
	f.out, f.end = lostLine(after), errAnotherContainer
	f.k.ended.add(f.req.instance, after)
}

// again reads the log of the container from the last line on: the current one, or the previous. A previous log that the API server does not have ends the follow
// with the gap said.
func (f *containerFollow) again(previous, follow bool) bool {
	opts := logOptions(f.req)
	opts.Previous, opts.Follow = previous, follow
	if f.last != 0 {
		// The server takes a time to the second, and the lines of it that were delivered are dropped here. The bound is a resume's: a stream that
		// does not reach back to the point says so.
		at, tail := metav1.NewTime(time.Unix(0, f.last)), int64(siglogs.ResumeMaxLines)
		opts.SinceTime, opts.TailLines = &at, &tail
	}
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, opts).Stream(f.ctx)
	if err != nil {
		if _, refused := badRequest(err); previous && refused {
			f.lose()
			return true
		}
		return false
	}
	// The log was read by name: a container that is followed must still be the one when its stream is open.
	if !previous {
		if fate, _, err := f.look(); err == nil && fate.instance != "" && fate.instance != f.req.instance {
			_ = body.Close()
			return false
		}
	}
	if !f.attach(body) {
		f.end = context.Canceled
		return true
	}
	f.src = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer)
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
// previous log, where that is the container's, or the line that says of the gap for a stream that resumes; a first open with neither is one to try again.
func (f *containerFollow) opened(body io.ReadCloser, pod *corev1.Pod) (io.ReadCloser, error) {
	var fate containerFate
	if pod != nil {
		fate, _ = fateInPod(pod, f.req.target.container)
	}
	if fate.instance == "" || fate.instance == f.req.instance {
		f.src = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer)
		return body, nil
	}
	_ = body.Close()
	if fate.previous == f.req.instance {
		opts := logOptions(f.req)
		opts.Previous, opts.Follow = true, false
		previous, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, opts).Stream(f.ctx)
		if err == nil {
			f.final, f.finalEnd = true, errAnotherContainer
			f.src = bufio.NewReaderSize(&goneGuard{src: previous}, lineBuffer)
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
	return empty, nil
}

// follows says that a request is a follow of one container by its ID.
func (req openRequest) follows() bool {
	return req.follow && !req.previous && req.instance != ""
}
