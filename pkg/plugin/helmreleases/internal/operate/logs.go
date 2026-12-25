package operate

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	core "k8s.io/client-go/kubernetes/typed/core/v1"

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
	// logFor is how long a run waits for logs before it deletes what wrote them.
	logFor = 2 * time.Second
)

// lastWords is the end of the log of a container that failed. A rollback deletes its Pod, and the log goes with it.
//
// A program can write anything there, also a secret. So it is in the memory of its run alone, for as long as that is
// kept, and nothing but Logs answers it: no state of a run, no event, no log of this process.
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
		if !of.Failed && (!last || slices.ContainsFunc(f.caught, func(c string) bool { return strings.HasPrefix(c, of.Of+" ") })) {
			continue
		}
		if slices.Contains(f.caught, cause) || len(f.caught) == maxLogs || f.tries[cause] == maxLogTries {
			continue
		}
		f.caught = append(f.caught, cause)
		f.tries[cause]++
		done := make(chan struct{})
		f.reads = append(f.reads, done)
		go func() {
			defer close(done)
			defer func() { _ = recover() }() // The change itself is somewhere else, and has to end well.
			ctx, cancel := context.WithTimeout(f.ctx, logFor)
			defer cancel()
			lines, err := f.read(ctx, of)
			if err != nil {
				f.mu.Lock()
				defer f.mu.Unlock()
				f.caught = slices.DeleteFunc(f.caught, func(c string) bool { return c == cause })
				return
			}
			f.run.mu.Lock()
			defer f.run.mu.Unlock()
			f.run.logs = append(f.run.logs, lastWords{of, time.Now(), lines})
		}()
	}
}

// settle has the Pods looked at once more and waits for their logs, before something deletes them.
func (f *rolls) settle() {
	limit := time.After(logFor)
	f.mu.Lock()
	ended := f.ended
	f.mu.Unlock()
	if ended == nil {
		return
	}
	done := make(chan struct{})
	select {
	case f.asks <- done:
		select {
		case <-done:
		case <-ended:
		case <-limit:
			return
		}
	case <-ended:
	case <-limit:
		return
	}
	f.awaitLogs(limit)
}

func (f *rolls) awaitLogs(limit <-chan time.Time) {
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
		client, err := core.NewForConfigAndClient(access.Config(), &http.Client{Transport: access.Transport()})
		if err != nil {
			return nil, err
		}
		read := func(previous bool) ([]logLine, error) {
			most := int64(logLines)
			body, err := client.Pods(of.Namespace).GetLogs(of.Pod, &corev1.PodLogOptions{Container: of.Container, Previous: previous, TailLines: &most, Timestamps: true}).Stream(ctx)
			if err != nil {
				return nil, err
			}
			defer body.Close()
			return linesOf(body, of.Ended)
		}
		lines, err := read(of.Previous)
		if err != nil || len(lines) != 0 || of.Previous || of.Ended.IsZero() {
			return lines, err
		}
		// It can have started again under the question. Then what it said before is the previous log.
		if before, err := read(true); err == nil {
			return before, nil
		}
		return nil, ctx.Err()
	}
}

// linesOf keeps the end of a log. What was written after ended is of the next start of the container.
func linesOf(from io.Reader, ended time.Time) ([]logLine, error) {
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
			return nil, err
		}
	}
	if at := bytes.IndexByte(kept, '\n'); cut && at >= 0 && at < len(kept)-1 {
		kept = kept[at+1:] // Its first line has no beginning.
	}
	var out []logLine
	for line := range strings.Lines(strings.ToValidUTF8(string(kept), "\uFFFD")) {
		line = strings.TrimRight(line, "\r\n")
		stamped, text, _ := strings.Cut(line, " ")
		at, err := time.Parse(time.RFC3339Nano, stamped)
		if err != nil {
			at, text = ended, line
		}
		// Kubernetes tells the end in whole seconds.
		if ended.IsZero() || at.Before(ended.Truncate(time.Second).Add(time.Second)) {
			out = append(out, logLine{at, text})
		}
	}
	return out[max(0, len(out)-logLines):], nil
}

// Logs answers the last lines of what failed in a run. It is a question of its own, so that they are in no state of the
// run, which the host keeps.
func (o *Operations) Logs(key Key, id string) (map[string]any, error) {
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
	defer r.mu.Unlock()
	logs := make([]any, len(r.logs))
	for i, l := range r.logs {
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
