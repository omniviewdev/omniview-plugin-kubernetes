package operate

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	authorization "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	reviews "k8s.io/client-go/kubernetes/typed/authorization/v1"
	core "k8s.io/client-go/kubernetes/typed/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// Of one run: a log for each cause, and no more than this many.
	maxLogs = 3
	// maxLogTries is how often one cause is asked for when the cluster gave no answer.
	maxLogTries = 3
	logLines    = 50
	logBytes    = 16 << 10
	// tailLines are the lines of the log that the activity of the run has, below the one that says whose they are.
	tailLines = 11
	// logFor is how long a run waits for logs before it deletes what wrote them: once at its end, and once for all of its hooks.
	logFor = 2 * time.Second
	// askFor is how long the answer to a page waits for the cluster to say that the person may read a log.
	askFor = 5 * time.Second
)

var (
	errOtherPod  = errors.New("another Pod has this name")
	errOtherLine = errors.New("the container ended again, and this is the log of its later end")
)

// lastWords is the end of the log of a container that failed. A rollback deletes its Pod, and the log goes with it.
//
// A program can write anything there, also a secret. So it is in the memory of its run alone, for as long as that is
// kept and the connection that it was read through is open. Logs answers it, and the Log of the activity has a few lines
// of it, which the host stores nowhere. No state of a run, no other part of an event and no log of this process has any.
type lastWords struct {
	of    manifests.Fallen
	at    time.Time
	lines []logLine
}

type logLine struct {
	at   time.Time
	text string
}

// catch reads the logs of what failed, beside the run. Before the end it also takes what never became ready.
func (f *rolls) catch(fallen []manifests.Fallen, last bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, of := range fallen {
		cause := of.Of + " " + of.Reason
		it := f.causes[cause]
		if it == nil {
			if len(f.causes) == maxLogs || !of.Failed && (!last || f.knows(of.Of)) {
				continue
			}
			it = &caught{}
			f.causes[cause] = it
		}
		// An end that said nothing is not asked again. The next one can say something.
		if it.done || it.tries == maxLogTries || it.silent && it.ended.Equal(of.Ended) {
			continue
		}
		it.done = true
		it.tries++
		done := make(chan struct{})
		f.reads = append(f.reads, done)
		go func() {
			defer close(done)
			defer func() { _ = recover() }() // The change itself is somewhere else, and has to end well.
			ctx, cancel := context.WithTimeout(f.ctx, logFor)
			defer cancel()
			lines, err := f.read(ctx, of)
			f.mu.Lock()
			it.done = err == nil && len(lines) != 0
			it.silent, it.ended = err == nil && len(lines) == 0, of.Ended
			f.mu.Unlock()
			if err == nil {
				f.run.keeps(lastWords{of, time.Now(), lines})
			}
		}()
	}
}

// caught is one cause: whether its log is being read or was read, how often it was asked for, and the end that said nothing.
type caught struct {
	done, silent bool
	tries        int
	ended        time.Time
}

func (f *rolls) knows(of string) bool {
	for cause := range f.causes {
		if strings.HasPrefix(cause, of+" ") {
			return true
		}
	}
	return false
}

// keeps holds one log for each cause: the last that had a line.
func (r *Run) keeps(l lastWords) {
	defer r.from.tell(false)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.forgets {
		return
	}
	for i, other := range r.logs {
		if other.of.Of == l.of.Of && other.of.Reason == l.of.Reason {
			if len(l.lines) != 0 {
				r.logs[i] = l
			}
			return
		}
	}
	r.logs = append(r.logs, l)
}

var (
	// wrong is a line that says that something went wrong, and fatal one that a program ends with.
	wrong = regexp.MustCompile(`(?i)\b(?:error|panic|fatal|traceback|uncaught|unhandled)\b|(?-i:[a-z](?:Error|Exception)\b|\b(?:ERRO|FATA)\[|^[EF][0-9]{4} )`)
	fatal = regexp.MustCompile(`(?i)\b(?:panic|fatal|traceback|uncaught|unhandled)\b|(?-i:\bFATA\[|^F[0-9]{4} )`)
)

// tail is what the activity has of the logs: the Pod and the container that failed first, and a few of its lines. A
// change that succeeded has none. The caller holds the lock.
func (r *Run) tail() []string {
	if r.condition == succeeded {
		return nil
	}
	var first *lastWords
	for i := range r.logs {
		if l := &r.logs[i]; l.of.Failed && len(l.lines) != 0 && (first == nil || l.of.Ended.Before(first.of.Ended)) {
			first = l
		}
	}
	if first == nil {
		return nil
	}
	lines := tailOf(first.lines)
	if len(lines) == 0 {
		return nil
	}
	return append([]string{first.of.Pod + " / " + first.of.Container}, lines...)
}

// tailOf begins with the first line that says what went wrong. Where the program goes on for long after that, it begins
// with the one that ended it. A log without such a line gives its end.
func tailOf(lines []logLine) []string {
	texts := make([]string, 0, len(lines))
	for _, l := range lines {
		if strings.TrimSpace(l.text) != "" {
			texts = append(texts, l.text)
		}
	}
	at := slices.IndexFunc(texts, wrong.MatchString)
	if at < 0 {
		return texts[max(0, len(texts)-tailLines):]
	}
	if last := slices.IndexFunc(texts, fatal.MatchString); last >= at+tailLines {
		at = last
	}
	return texts[at:min(len(texts), at+tailLines)]
}

// forget drops the logs of a run for good.
func (r *Run) forget() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.logs, r.forgets = nil, true
}

// Forget drops every log that was read through an opening of the connection that ended.
func (o *Operations) Forget(session string) {
	for _, r := range o.Runs() {
		for _, part := range []*Run{r, r.last()} {
			if part.plan != nil && part.plan.session == session {
				part.forget()
			}
		}
	}
}

// sighting asks for the state in which a Pod of an object failed. done is closed when it was seen, and ends is over when
// nobody waits for it any more.
type sighting struct {
	of   string
	ends context.Context
	done chan struct{}
}

// settle waits until the Pod of a hook that failed is seen and its log is read, before the hook is deleted. The news of
// the Pod and of its Job come on two watches, in any order. However many hooks a run deletes, it waits no longer than
// logFor for all of them.
func (f *rolls) settle(hook string) {
	f.mu.Lock()
	ended, left, began := f.ended, logFor-f.waited, time.Now()
	followed, seen := slices.ContainsFunc(f.of, func(o manifests.Rolling) bool { return o.ID == hook }), f.knows(hook)
	f.mu.Unlock()
	if !followed || left <= 0 {
		return
	}
	defer func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.waited += time.Since(began)
	}()
	ends, cancel := context.WithTimeout(f.ctx, left)
	defer cancel()
	asked := sighting{hook, ends, make(chan struct{})}
	if seen {
		f.awaitLogs(ends.Done())
		return
	}
	select {
	case f.asks <- asked:
		select {
		case <-asked.done:
		case <-ended:
		case <-ends.Done():
		}
	case <-ended:
	case <-ends.Done():
	}
	f.awaitLogs(ends.Done())
}

func (f *rolls) awaitLogs(limit <-chan struct{}) {
	f.mu.Lock()
	reads := slices.Clone(f.reads)
	f.mu.Unlock()
	for _, done := range reads {
		select {
		case <-done:
		case <-limit:
			return
		}
	}
}

// logsThrough reads with the login of the run, and can only read.
func logsThrough(access way.Looking) func(context.Context, manifests.Fallen) ([]logLine, error) {
	return func(ctx context.Context, of manifests.Fallen) ([]logLine, error) {
		reads := newLane(ctx, access, of.Namespace).plain
		client, err := core.NewForConfigAndClient(reads.config, reads.client)
		if err != nil {
			return nil, err
		}
		// The API gives a log by name alone. A StatefulSet makes a Pod of the same name at once.
		uid := func() (string, error) {
			found, err := client.Pods(of.Namespace).List(ctx, metav1.ListOptions{FieldSelector: "metadata.name=" + of.Pod})
			if err != nil || len(found.Items) == 0 {
				return "", err
			}
			return string(found.Items[0].UID), nil
		}
		read := func(previous bool) (lines []logLine, late bool, err error) {
			most := int64(logLines)
			body, err := client.Pods(of.Namespace).GetLogs(of.Pod, &corev1.PodLogOptions{Container: of.Container, Previous: previous, TailLines: &most, Timestamps: true}).Stream(ctx)
			if err != nil {
				return nil, false, err
			}
			defer func() { _ = body.Close() }()
			return linesOf(body, of.Ended)
		}
		if now, err := uid(); err != nil || now != of.UID {
			return nil, cmp.Or(err, errOtherPod)
		}
		lines, late, err := read(of.Previous)
		if err == nil && len(lines) == 0 && !of.Previous && !of.Ended.IsZero() {
			// It can have started again under the question. Then what it said before is the previous log.
			if before, later, wrong := read(true); wrong == nil {
				lines, late = before, later
			} else if late || ctx.Err() != nil {
				err = wrong
			}
		}
		if err != nil {
			return nil, err
		}
		if late && len(lines) == 0 {
			return nil, errOtherLine // The next look has the later end.
		}
		// One that is gone was still this one before.
		if now, err := uid(); err != nil || now != "" && now != of.UID {
			return nil, cmp.Or(err, errOtherPod)
		}
		return lines, nil
	}
}

// linesOf keeps the end of a log. What was written after ended is of the next start of the container, and late says that
// there was some.
func linesOf(from io.Reader, ended time.Time) (lines []logLine, late bool, err error) {
	var kept []byte
	cut, chunk := false, make([]byte, 4<<10)
	for {
		n, err := from.Read(chunk)
		kept = append(kept, chunk[:n]...)
		if over := len(kept) - logBytes; over > 0 {
			kept, cut = append(kept[:0], kept[over:]...), true
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, false, err
		}
	}
	if at := bytes.IndexByte(kept, '\n'); cut && at >= 0 && at < len(kept)-1 {
		kept = kept[at+1:] // Its first line has no beginning.
	}
	for line := range strings.Lines(strings.ToValidUTF8(string(kept), "\uFFFD")) {
		line = strings.TrimRight(line, "\r\n")
		stamped, text, _ := strings.Cut(line, " ")
		at, err := time.Parse(time.RFC3339Nano, stamped)
		if err != nil {
			at, text = ended, line
		}
		// Kubernetes tells the end in whole seconds.
		if ended.IsZero() || at.Before(ended.Truncate(time.Second).Add(time.Second)) {
			lines = append(lines, logLine{at, text})
		} else {
			late = true
		}
	}
	return lines[max(0, len(lines)-logLines):], late, nil
}

var errNoLogs = sdk.NewError("FORBIDDEN", "The cluster did not say that this login may read these logs.")

// Logs answers the last lines of what failed in a run. It is a question of its own, so that they are in no state of the
// run, which the host keeps. The cluster is asked each time whether this login may read them now, and without its yes
// they are not given.
func (o *Operations) Logs(ctx context.Context, from host.Connection, key Key, id string) (map[string]any, error) {
	r := o.Run(key)
	id, undone := strings.CutSuffix(id, ":rollback")
	if r == nil || r.id != id {
		return nil, refusal("CONFLICT", "run", "Omniview does not keep this run any more.")
	}
	if undone {
		if r = r.last(); r.id == id {
			return nil, refusal("CONFLICT", "run", "This run has no rollback.")
		}
	}
	r.mu.Lock()
	kept := slices.Clone(r.logs)
	r.mu.Unlock()
	if len(kept) == 0 {
		return map[string]any{"logs": []any{}}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, askFor)
	defer cancel()
	if err := within(ctx, from, func(ctx context.Context, access way.Looking) error {
		reads := newLane(ctx, access, key.Namespace).plain
		same, err := r.plan.sameLogin(ctx, access.Session(), reads)
		if err != nil {
			return errNoLogs
		}
		if !same {
			r.forget()
			return errNoLogs
		}
		client, err := reviews.NewForConfigAndClient(reads.config, reads.client)
		if err != nil {
			return errNoLogs
		}
		kept = slices.DeleteFunc(kept, func(l lastWords) bool {
			answer, err := client.SelfSubjectAccessReviews().Create(ctx, &authorization.SelfSubjectAccessReview{Spec: authorization.SelfSubjectAccessReviewSpec{
				ResourceAttributes: &authorization.ResourceAttributes{Namespace: l.of.Namespace, Verb: "get", Resource: "pods", Subresource: "log", Name: l.of.Pod},
			}}, metav1.CreateOptions{})
			return err != nil || !answer.Status.Allowed
		})
		if len(kept) == 0 {
			return errNoLogs
		}
		return nil
	}); err != nil {
		return nil, err
	}
	logs := make([]any, len(kept))
	for i, l := range kept {
		lines := make([]any, len(l.lines))
		for j, line := range l.lines {
			at := ""
			if !line.at.IsZero() {
				at = line.at.UTC().Format(time.RFC3339Nano)
			}
			lines[j] = map[string]any{"at": at, "text": line.text}
		}
		logs[i] = map[string]any{"object": l.of.Of, "reason": l.of.Reason, "pod": l.of.Pod, "uid": l.of.UID, "container": l.of.Container, "at": stamp(l.at), "lines": lines}
	}
	return map[string]any{"logs": logs}, nil
}
