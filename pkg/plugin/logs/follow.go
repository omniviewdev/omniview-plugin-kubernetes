package logs

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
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
//
// The SDK shows a source as reconnecting only once its stream has ended, and the stream that knows how far the log was read must not: while the log cannot be
// reached, it says so in a line of its own, once, and says that it is reached again where nothing else does.

// followWaits are the waits between two tries of a follow whose stream ended: the kubelet ends the stream of a container that exits before the status says it
// has, and a log or a Pod may be out of reach for a while. The last one is waited again for as long as it takes. Each wait is spread by the kind's jitter, so
// that the follows that one outage cut off do not all try again in the same instant.
var followWaits = []time.Duration{250 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 15 * time.Second}

const (
	// statusReads is how many of the retries a stream that ended cleanly spends on the Pod before it takes a container that is still named as running for one
	// whose stream was cut. A stream that failed was cut, and is read on at once.
	statusReads = 4
	// lineBuffer is the longest line that is held until it is whole; a longer one is passed on in parts.
	lineBuffer = 64 << 10
	// lostText is what the stream says, as a line of its own, where the rest of a container's log cannot be read. A plugin has no way to write a marker of
	// the SDK's: its stream is bytes, so the line is drawn to read as one.
	lostText = "--- some lines may be missing: the end of this container's log could not be read ---"
	// awayText is said once when a retry of a log has failed, and reachedText when the log is read again and has nothing new to say so.
	awayText    = "--- the log cannot be reached; trying again ---"
	reachedText = "--- reached again ---"
)

// errAnotherContainer refuses, or ends, the log of a container that has been replaced under its name. It is one to try again: the pod watch gives the source
// its new instance, which the SDK then opens in its place. A stream that has said the gap does not end with it (lose).
var errAnotherContainer = resourcev2.NewError("UNAVAILABLE", "")

// podReads shares one read of a Pod among the streams that ask about it at one moment. An answer is given only to a stream whose own end came before the read
// began: an older one could tell of the Pod before the thing that is asked about, or of another Pod that had the name.
type podReads struct {
	mu      sync.Mutex
	seq     uint64
	flights map[string]*podRead
	// holds are the openings that are not made again for a while (hold).
	holds map[string]heldOpening
	// over are the containers, by their instance, whose log a follow has told as far as it will be, and when (ended).
	over map[string]time.Time
}

// heldOpening is an opening that is not made again before until; the next time it is held, for twice wait.
type heldOpening struct {
	until time.Time
	wait  time.Duration
}

// A stream of an exited container that is opened again reads the Pod, to know who has the name, and the log. One that brought nothing has the same point, and
// is not made again for a while, which doubles as the kubelet's back-off of a container that crashes does, up to the longest of it. Nothing is lost by the
// wait: the pod watch opens the next container when it tells of it.
const (
	firstHold   = 10 * time.Second
	longestHold = 5 * time.Minute
)

// instanceKey is one container: the instance of a container of a Pod.
func instanceKey(req openRequest) string {
	t := req.target
	return t.origin.connection + "/" + t.namespace + "/" + t.pod + "/" + t.container + "/" + req.instance
}

// holdKey is one opening of one container: the same again only where the last one delivered nothing.
func holdKey(req openRequest) string {
	return instanceKey(req) + "/" + strconv.FormatInt(req.resume.After.UnixNano(), 10) + "/" + strconv.Itoa(req.resume.SkipAt)
}

// ended notes that a follow of the container has told its log as far as it will: one that is opened again is asked about first, whether it
// delivered a line or none, and is not followed by name where it does not run. What ended longer ago than the longest hold is forgotten.
func (r *podReads) ended(key string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for other, at := range r.over {
		if now.Sub(at) > longestHold {
			delete(r.over, other)
		}
	}
	if r.over == nil {
		r.over = map[string]time.Time{}
	}
	r.over[key] = now
}

// hasEnded says that a follow of the container has ended with all it will have of it.
func (r *podReads) hasEnded(key string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ended := r.over[key]
	return ended
}

// held says that the opening was made a short while ago, and is not to be made again yet.
func (r *podReads) held(key string, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return now.Before(r.holds[key].until)
}

// hold keeps the opening from being made again for a while.
func (r *podReads) hold(key string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	wait := min(max(2*r.holds[key].wait, firstHold), longestHold)
	// What has not been asked for since its wait and the longest one have passed is asked for no more.
	for other, held := range r.holds {
		if now.Sub(held.until) > longestHold {
			delete(r.holds, other)
		}
	}
	if r.holds == nil {
		r.holds = map[string]heldOpening{}
	}
	r.holds[key] = heldOpening{until: now.Add(wait), wait: wait}
}

type podRead struct {
	seq  uint64
	done chan struct{}
	pod  *corev1.Pod
	err  error
}

// mark is a point in the order of the reads: a read that begins after it has a higher number.
func (r *podReads) mark() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.seq
}

func (r *podReads) get(key string, after uint64, read func() (*corev1.Pod, error)) (*corev1.Pod, error) {
	r.mu.Lock()
	if running := r.flights[key]; running != nil && running.seq > after {
		r.mu.Unlock()
		<-running.done
		return running.pod, running.err
	}
	if r.flights == nil {
		r.flights = map[string]*podRead{}
	}
	r.seq++
	own := &podRead{seq: r.seq, done: make(chan struct{})}
	r.flights[key] = own
	r.mu.Unlock()
	own.pod, own.err = read()
	close(own.done)
	r.mu.Lock()
	if r.flights[key] == own {
		delete(r.flights, key)
	}
	r.mu.Unlock()
	return own.pod, own.err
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
	// resume goes on with the tries of an end of src, after what was said meanwhile has been taken.
	resume func()
	// failed says that a try since the last good one failed, and away that it was said that the log cannot be reached.
	failed, away bool
	// uid is the Pod of the container, where it is known: another one under the name is not asked for this one's log.
	uid types.UID
	// ended marks, in the order of the reads of Pods, when src last ended.
	ended uint64
	// final says that src is the last stream of this container, and finalEnd how the source's stream ends after it.
	final    bool
	finalEnd error
	// short says that a log that was read again did not reach back to the last line: it may be of another container (another).
	short bool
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
		if resume := f.resume; resume != nil {
			f.resume = nil
			resume()
			continue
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
		ended = append(ended, f.said(lostText)...)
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
			gap, f.short = f.said(lostText), true
		}
	}
	// What was shown stays; the source says that it restarted, and reads the container that has the name from its start.
	if f.short && f.another(ts) {
		f.end = io.EOF
		return f.said(lostText)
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

// another says that a line is not this container's: the log fell short of the last line when it was read again, the pod watch has told since of two containers
// after this one, and the line was written after the one between them had ended. A log asked for while the status lagged is then the newest container's.
func (f *containerFollow) another(ts int64) bool {
	fate, known := f.seen()
	// The status tells its times to the second.
	return known && fate.instance != "" && fate.instance != f.req.instance && fate.previous != f.req.instance &&
		!fate.previousEnded.IsZero() && time.Unix(0, ts).After(fate.previousEnded.Add(time.Second))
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

// finish ends the follow for good: partial is the last line of a log that nothing more will be read of, and it is the one a person looks for before a crash.
func (f *containerFollow) finish(end error, partial []byte) {
	f.k.gets.ended(instanceKey(f.req), f.k.clock.Now())
	if len(partial) > 0 {
		f.out = f.keep(append(partial, '\n'))
	}
	f.end = end
}

// say puts a line of the stream's own after what is still to be taken.
func (f *containerFollow) say(text string) {
	f.out = append(f.out, f.said(text)...)
}

// said is a line of the stream's own. It has no time: the SDK takes a source up again at the time of a line, and this one is in no log. Only a stream that was
// taken up and has read nothing past that point gives it one, just past it: the SDK cuts such a stream at a line that has none.
func (f *containerFollow) said(text string) []byte {
	if resume := f.req.resume; resume != nil && !time.Unix(0, f.last).After(resume.After) {
		return []byte(resume.After.Add(time.Microsecond).UTC().Format(time.RFC3339Nano) + " " + text + "\n")
	}
	return []byte(text + "\n")
}

// gone ends the follow of a container whose Pod is no more. A stream that ended cleanly had all of the log; one that failed may not have.
func (f *containerFollow) gone(clean bool, partial []byte) {
	f.finish(io.EOF, partial)
	if !clean {
		f.say(lostText)
	}
}

// over decides what follows the end of src: another stream of the same container, or the end. It does not end while the log may hold lines that could not be
// asked for: nothing but this stream knows how far the container was read, so it is this one that reads the rest, however late.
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
		return
	case f.tries > len(followWaits):
		// The log was read to its end every time, and brought nothing new: the SDK opens the source again.
		f.end = errAnotherContainer
		return
	}
	f.ended = f.k.gets.mark()
	f.pursue(cause, partial)
}

// failedTry notes a try that did not reach the log or the Pod. The first try after a wait that fails is said, and the tries go on once that line is taken: a
// cut that the first retry heals says nothing.
func (f *containerFollow) failedTry(cause error, partial []byte) bool {
	f.failed = true
	if f.away || f.tries == 0 {
		return false
	}
	f.away = true
	f.say(awayText)
	f.tries++
	f.resume = func() { f.pursue(cause, partial) }
	return true
}

// pursue tries, for as long as it takes, to learn what became of the container and to read on.
func (f *containerFollow) pursue(cause error, partial []byte) {
	clean := cause == io.EOF
	for ; ; f.tries++ {
		if f.tries > 0 && !f.wait(followWaits[min(f.tries, len(followWaits))-1]) {
			f.end = cause
			return
		}
		// A container that the pod watch has told to be replaced stays so, and one it has told to have ended explains a stream that ended cleanly. One it
		// still names as running, or a stream that was cut, is asked about before the log is read again by name.
		fate, known := f.seen()
		if !known || fate.instance == f.req.instance && (fate.running || !clean) || fate.instance == "" {
			// The watch may be about to tell of the end of a stream that ended cleanly.
			if clean && f.tries == 0 {
				continue
			}
			read, found, err := f.look()
			switch {
			case apierrors.IsNotFound(err):
				f.gone(clean, partial)
				return
			case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
				// What the watch has told is all there is: the log itself says whose it is (replacedByLog).
				if !known {
					f.gone(clean, partial)
					return
				}
			case err != nil:
				if f.failedTry(cause, partial) {
					return
				}
				continue
			case !found:
				f.gone(clean, partial)
				return
			default:
				fate = read
			}
		}
		switch {
		case f.uid != "" && fate.pod != "" && fate.pod != f.uid:
			f.gone(clean, partial)
			return
		case fate.instance != "" && fate.instance != f.req.instance:
			if fate.previous != f.req.instance {
				f.finish(errAnotherContainer, partial)
				f.lose()
				return
			}
			if f.again(fate, true, false) {
				return
			}
			if f.failedTry(cause, partial) {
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
			if f.failedTry(cause, partial) {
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
				if f.away {
					f.say(reachedText)
				}
				return
			}
			if f.again(fate, false, false) {
				if !f.final {
					f.final, f.finalEnd = true, result
				}
				return
			}
			if f.failedTry(cause, partial) {
				return
			}
		}
		if f.end != nil {
			return
		}
	}
}

// seen is the fate of the container as the pod watch last told it.
func (f *containerFollow) seen() (containerFate, bool) {
	return f.k.catalogs.fate(f.req.target.origin, f.req.target.pod, f.req.target.container)
}

// look reads the Pod, of a read that no cache answers, for the fate of the container in it. It is not found in a Pod of another UID than the source's: that one
// is the source's no longer.
func (f *containerFollow) look() (containerFate, bool, error) {
	target := f.req.target
	key := target.origin.connection + "/" + target.namespace + "/" + target.pod
	pod, err := f.k.gets.get(key, f.ended, func() (*corev1.Pod, error) {
		return f.client.CoreV1().Pods(target.namespace).Get(f.ctx, target.pod, metav1.GetOptions{})
	})
	if err != nil || f.req.pod != "" && pod.UID != f.req.pod {
		return containerFate{}, false, err
	}
	fate, known := fateInPod(pod, target.container)
	return fate, known, nil
}

// replacedByLog says that the log under the name is of another container than this one, although the fate still names this one: a status may lag what the
// kubelet serves. The previous log then holds lines that were written after the container before this one ended. It is an error where the previous log did not
// answer: that says neither.
func (f *containerFollow) replacedByLog(fate containerFate) (bool, error) {
	if fate.instance != f.req.instance {
		return false, nil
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
		return false, nil
	}
	tail := int64(1)
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, &corev1.PodLogOptions{
		Container: f.req.target.container, Previous: true, Timestamps: true, TailLines: &tail,
	}).Stream(f.ctx)
	if err != nil {
		// No previous log is an answer, and so is a refusal that asking again would not change.
		if _, none := badRequest(err); none || apierrors.IsNotFound(err) || apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return false, nil
		}
		return false, err
	}
	defer func() { _ = body.Close() }()
	line, err := bufio.NewReader(body).ReadSlice('\n')
	ts, timed := lineTime(line)
	if !timed && err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, bufio.ErrBufferFull) {
		return false, err
	}
	// The status tells its times to the second.
	return timed && (!fate.restarted || time.Unix(0, ts).After(after.Add(time.Second))), nil
}

// lose says that the rest of the container's log is lost, after whatever is still to be taken, and ends the stream of that container for good: cleanly, so that
// the session does not open the same container again, which would say the gap a second time. It waits for the new instance that the pod watch gives it.
func (f *containerFollow) lose() {
	f.k.gets.ended(instanceKey(f.req), f.k.clock.Now())
	f.say(lostText)
	f.end = io.EOF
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

// again reads the log of the container from the last line on: the current one, or the previous. It says false where the log could not be asked for, to try
// again.
func (f *containerFollow) again(fate containerFate, previous, follow bool) bool {
	// Whether the log holds anything new, to speak for itself, is asked before it is opened. A previous log is of a restart, which says so.
	quiet := false
	if f.away && !previous {
		var err error
		if quiet, err = f.quiet(); err != nil {
			return f.refused(err, previous)
		}
	}
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, f.options(previous, follow)).Stream(f.ctx)
	if err != nil {
		return f.refused(err, previous)
	}
	// The log was read by name: a container that is followed must still be the one when its stream is open.
	// A previous log that does not answer leaves it to the fate, which is of a read of the Pod where one can be read.
	if !previous {
		if replaced, _ := f.replacedByLog(fate); replaced {
			_ = body.Close()
			return f.again(fate, true, false)
		}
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
	// What failed before says nothing of the next end of the stream, whose tries begin anew.
	if f.failed {
		f.failed, f.tries = false, 0
	}
	f.away = false
	if quiet {
		f.say(reachedText)
	}
	return true
}

// refused takes a failure to ask for the log, and says false where asking again may get it. A previous log that the API server does not have, and a log that
// is no longer the plugin's to read, end the follow with the gap said.
func (f *containerFollow) refused(err error, previous bool) bool {
	_, bad := badRequest(err)
	switch {
	case previous && bad:
		f.lose()
	case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
		// Trying again would not read it: the source ends with the reason.
		f.lose()
		f.end = safeLogError(f.ctx, f.log, "read", err)
	case apierrors.IsNotFound(err):
		// The Pod is gone, and its log with it.
		f.lose()
		f.end = io.EOF
	default:
		return false
	}
	return true
}

// quiet says that the log holds no line after the point.
func (f *containerFollow) quiet() (bool, error) {
	body, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, f.options(false, false)).Stream(f.ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = body.Close() }()
	lines := bufio.NewReader(body)
	at := 0
	for {
		line, err := lines.ReadSlice('\n')
		if ts, timed := lineTime(line); timed {
			if ts == f.last {
				at++
			}
			if ts > f.last || ts == f.last && at > f.atLast {
				return false, nil
			}
		}
		switch {
		case errors.Is(err, io.EOF):
			return true, nil
		case err != nil && !errors.Is(err, bufio.ErrBufferFull):
			return false, err
		}
	}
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
	if d = f.k.spread(d); d <= 0 {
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
// previous log, where that is the container's, or the line that says of the gap for a stream that resumes; a first open with neither is one to try again. pod
// is the Pod as it was read after body was opened, where the source is of one Pod. Without it, one is read only where the pod watch does not know the
// container, or still names it for a stream that is opened again (it has a point to resume from, or a stream of it has ended before): the watch may be late, also
// in saying that it exited. A container that wrote nothing has no point and may leave no previous log to tell by, and the log under its name is the next one's.
func (f *containerFollow) opened(body io.ReadCloser, pod *corev1.Pod) (io.ReadCloser, error) {
	f.uid = f.req.pod
	fate, known := f.seen()
	read := false
	switch {
	case pod != nil:
		if told, ok := fateInPod(pod, f.req.target.container); ok {
			fate, known, read = told, true, true
		}
	case !known || fate.instance == f.req.instance && (f.req.resume != nil || f.k.gets.hasEnded(instanceKey(f.req))):
		// A Pod that cannot be read says nothing of its containers: what the watch has told, or the log by name, is what there is.
		f.ended = f.k.gets.mark()
		if told, ok, _ := f.look(); ok {
			fate, known, read = told, true, true
		}
	}
	if f.uid == "" && known {
		f.uid = fate.pod
	}
	replaced := known && fate.instance != "" && fate.instance != f.req.instance
	byLog := false
	if !replaced && known {
		var doubt error
		if byLog, doubt = f.replacedByLog(fate); doubt != nil && !read {
			// The previous log did not answer. That is no "no": the Pod is asked, and where it cannot be read for now, the opening is tried again.
			f.ended = f.k.gets.mark()
			told, ok, err := f.look()
			switch {
			case ok:
				fate, replaced = told, told.instance != "" && told.instance != f.req.instance
			case err != nil && !apierrors.IsForbidden(err) && !apierrors.IsUnauthorized(err):
				_ = body.Close()
				return nil, doubt
			}
		}
	}
	if f.req.resume != nil && read && fate.instance == f.req.instance && !fate.running && !byLog {
		f.k.gets.hold(holdKey(f.req), f.k.clock.Now())
	}
	// A container that has told its log, does not run and will be started again has nothing more to give. The kubelet serves the next one's under its name
	// before the status names it, so the name is not followed: the pod watch opens the next container when it tells of it. What the watch told says so as
	// well as a read of the Pod, where the role may not read one.
	if known && fate.instance == f.req.instance && !fate.running && fate.restarts && f.k.gets.hasEnded(instanceKey(f.req)) {
		// It is remembered for as long as it is asked for: a back-off lasts as long as a hold.
		f.k.gets.ended(instanceKey(f.req), f.k.clock.Now())
		_ = body.Close()
		return nil, errAnotherContainer
	}
	if !replaced && !byLog {
		f.src = bufio.NewReaderSize(&goneGuard{src: body}, lineBuffer)
		return body, nil
	}
	_ = body.Close()
	if !replaced || fate.previous == f.req.instance {
		previous, err := f.client.CoreV1().Pods(f.req.target.namespace).GetLogs(f.req.target.pod, f.options(true, false)).Stream(f.ctx)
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
