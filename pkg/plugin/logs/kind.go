package logs

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"

	"github.com/omniview/kubernetes/pkg/diag"
)

// logKind opens the logs of a container source: the one kind of source of the plugin.
type logKind struct {
	lend  lender
	clock timeutil.Clock
	// bound is the longest a replay count may take.
	bound time.Duration
	// catalogs is where the sessions that follow keep their pods, which tell what the end of the stream of
	// a container means. The kind reads the pod itself when no session has it.
	catalogs *liveCatalogs
	// gets shares the reads of one Pod that the follows of its containers make at once.
	gets podReads
	// jitter spreads the waits between the tries of a follow; nil: defaultJitter.
	jitter func(time.Duration) time.Duration
}

// spread is the delay d as the kind's jitter spreads it.
func (k *logKind) spread(d time.Duration) time.Duration {
	if k.jitter == nil {
		return defaultJitter(d)
	}
	return k.jitter(d)
}

// openRequest is what a session asks of the log of a container, whichever contract it is of.
type openRequest struct {
	target           logTarget
	route            resourcev2.AccessRoute
	follow, previous bool
	tail             int64
	since            *time.Time
	resume           *siglogs.Resume
	// instance is that of the source that is opened.
	instance string
	// pod is the UID of the Pod that the source is of, where the log must be of that one and no other.
	pod types.UID
}

// reasonNoPrevious is what a source that has no previous container ends with: the viewer shows it.
const reasonNoPrevious = "No previous instance"

// What the kubelet says, in a Bad Request, of a container that has not started. The text never leaves
// the plugin: it is only read here, to tell a container that is not running yet from a refusal that
// passes.
var notStartedMessages = []string{"is waiting to start", "is not available"}

// logTarget is the container of a pod that a source reads, and the resource of the session it is read for.
type logTarget struct {
	pod, namespace, container string
	origin                    originKey
}

// logResources are the resources a source of the kind may belong to.
var logResources = []string{resourcePods, resourceDeployments, resourceStatefulSets, resourceDaemonSets, resourceReplicaSets, resourceJobs, resourceCronJobs}

// sourceTarget is the container that a source names, checked against the resource of its session. The stream and the
// replay count both resolve through it, so they can never read two different containers.
//
// The connection, namespace and name are those of the resource; the pod and the container are the source's own, and its
// ID must say the same. A Pod's logs are those of its own containers.
func sourceTarget(origin originKey, id string, labels map[string]string) (logTarget, error) {
	target := logTarget{pod: labels[dimPod], namespace: origin.namespace, container: labels[dimContainer], origin: origin}
	if target.pod == "" || target.container == "" {
		return logTarget{}, resourcev2.NewError("INVALID_REQUEST", "log source names no pod or no container")
	}
	if id != sourceID(origin.namespace, target.pod, target.container) {
		return logTarget{}, resourcev2.NewError("INVALID_REQUEST", "log source does not match the resource")
	}
	if origin.resource == resourcePods && target.pod != origin.name {
		return logTarget{}, resourcev2.NewError("INVALID_REQUEST", "log source pod does not match the resource")
	}
	return target, nil
}

// logOptions is the read a request asks of the container's log, with no bound of the plugin's own on
// it. The stream opens it as it is, and the replay count turns follow off and nothing else, so that
// it counts the lines of the very stream the request opens. A tail of zero is no tail parameter: all
// of the log. A resume asks for the lines since the second its point falls in, the point's own
// included, which the SDK then skips as far as it delivered them.
func logOptions(req openRequest) *corev1.PodLogOptions {
	opts := &corev1.PodLogOptions{
		Container:  req.target.container,
		Follow:     req.follow,
		Previous:   req.previous,
		Timestamps: true, // always: the SDK reads the time of a line from it
		TailLines:  ptrIfPositive(req.tail),
	}
	since := req.since
	if req.resume != nil {
		since = &req.resume.After
	}
	if since != nil {
		at := metav1.NewTime(*since)
		opts.SinceTime = &at
	}
	return opts
}

// open opens the stream of the container of a source. The client is borrowed for as long as the
// stream is open: it is given back when the reader is closed or its context ends.
func (k *logKind) stream(base context.Context, log logging.Logger, req openRequest) (io.ReadCloser, error) {
	target := req.target
	_, span := diag.Tracer().Start(base, "kubernetes.logs.stream.open", trace.WithAttributes(
		attribute.Bool("follow", req.follow),
		attribute.Bool("include_previous", req.previous),
		attribute.Int64("tail_lines", req.tail),
	))
	type opened struct {
		reader io.ReadCloser
		err    error
	}
	ready := make(chan opened, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		sent := false
		err := k.lend(base, req.route, func(nativeCtx context.Context, client kubernetes.Interface) error {
			if req.follows() && req.resume != nil && k.gets.held(holdKey(req), k.clock.Now()) {
				return errAnotherContainer // tried again later, or replaced by the next container once the pod watch tells of it
			}
			body, err := client.CoreV1().Pods(target.namespace).GetLogs(target.pod, logOptions(req)).Stream(nativeCtx)
			if err != nil {
				return err
			}
			pod, err := stillNamed(nativeCtx, client, req)
			if err != nil {
				_ = body.Close()
				return err
			}
			r := &borrowedReader{reader: &goneGuard{src: body}, body: body, stop: make(chan struct{}), done: done, ctx: base, log: log}
			switch {
			case req.follows():
				follow := &containerFollow{k: k, log: log, ctx: nativeCtx, stop: r.stop, client: client, req: req, attach: r.attach}
				if r.body, err = follow.opened(body, pod); err != nil {
					return err
				}
				r.reader = follow
			case req.follow && !req.previous:
				// The end of the stream of the current container is not always the end of its source.
				r.goesOn = func() bool { return k.goesOn(nativeCtx, log, client, target, req.instance) }
			}
			ready <- opened{reader: r}
			sent = true
			select {
			case <-r.stop:
			case <-nativeCtx.Done():
				r.shut()
			}
			return nil
		})
		if !sent {
			ready <- opened{err: err}
		}
	}()
	result := <-ready
	if result.err == nil {
		diag.EndSpan(span, nil, false)
		log.Debugw(base, "native log stream opened", "follow", req.follow, "include_previous", req.previous)
		k.catalogs.read(target.origin.connection+"/"+sourceID(target.namespace, target.pod, target.container), req.instance)
		return result.reader, nil
	}
	failure, expected := k.failure(base, log, "open", req.previous, result.err)
	if expected {
		diag.EndSpan(span, nil, false)
		return nil, failure
	}
	class := diag.EndSpan(span, result.err, false)
	log.Debugw(base, "native log stream open failed", class.LogFields()...)
	return nil, failure
}

// stillNamed refuses a log of another Pod than the one of the source, and gives the Pod where it was read. A log is read by the name of its Pod, so nothing
// of one is released before this has said, of a read that no cache answers, that the name is still of that Pod: a UID never comes back, so it was of it when
// the log was opened too. Which container the name of a follow stands for is the follow's to say (containerFollow).
func stillNamed(ctx context.Context, client kubernetes.Interface, req openRequest) (*corev1.Pod, error) {
	if req.pod == "" {
		return nil, nil
	}
	pod, err := client.CoreV1().Pods(req.target.namespace).Get(ctx, req.target.pod, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	if pod.UID != req.pod {
		return nil, errAnotherIncarnation
	}
	return pod, nil
}

// goesOn says whether the end of the follow stream of the container of a source is not the end of the
// source (see containerFate). A pod that cannot be read, or is gone, is the end of the source: it was
// before there was a question, and the question is only worth a retry that something can answer.
func (k *logKind) goesOn(ctx context.Context, log logging.Logger, client kubernetes.Interface, target logTarget, instance string) bool {
	fate, known := k.fateOf(ctx, log, client, target)
	return known && fate.goesOn(instance)
}

// notRunning says whether the container of a source is known not to run: it has exited, or waits to be
// started again.
func (k *logKind) notRunning(ctx context.Context, log logging.Logger, client kubernetes.Interface, target logTarget) bool {
	fate, known := k.fateOf(ctx, log, client, target)
	return known && !fate.running
}

// fateOf is the fate of the container of a source, from the pod as the sessions of the plugin last saw it
// or, when none has it, as one read of it says; and whether it is known.
func (k *logKind) fateOf(ctx context.Context, log logging.Logger, client kubernetes.Interface, target logTarget) (containerFate, bool) {
	if fate, known := k.catalogs.fate(target.origin, target.pod, target.container); known {
		return fate, true
	}
	return k.readFate(ctx, log, client, target)
}

// readFate reads the pod of the container, for the fate of the container in it.
func (k *logKind) readFate(ctx context.Context, log logging.Logger, client kubernetes.Interface, target logTarget) (containerFate, bool) {
	pod, err := client.CoreV1().Pods(target.namespace).Get(ctx, target.pod, metav1.GetOptions{ResourceVersion: "0"})
	if err != nil {
		if !apierrors.IsNotFound(err) {
			log.Debugw(ctx, "native log pod could not be read", append([]any{"operation", "read_pod"}, diag.ClassifyError(err, false).LogFields()...)...)
		}
		return containerFate{}, false
	}
	return fateInPod(pod, target.container)
}

// failure is what the SDK is told of a container whose log could not be read. The previous container
// of one that never restarted is the end of the source, and so is a log that is gone (see goneGuard), and a
// container that is not running yet is not ready: none of them is a failure, and expected says so. Any other
// failure is classified, and never carries what the cluster said (safeLogError).
//
// The kubelet refuses a log it cannot give with a Bad Request, and says why in words that are no
// contract. A Bad Request of a request for the previous container is that there is none, whatever it
// says. A Bad Request of one for the current container is that the container has not started, when it
// says so, and is otherwise a state that passes (the kubelet that has just restarted does not know its
// pods yet: "cannot be found - no logs available"): it is UNAVAILABLE, which the SDK opens again, and
// not INVALID_REQUEST, with which the source would fail for good.
//
// A 401 stays permanent (UNAUTHORIZED): the client stack has no hook to refresh the credentials of a
// connection, so a request that is opened again would be refused again.
func (k *logKind) failure(ctx context.Context, log logging.Logger, operation string, previous bool, err error) (failure error, expected bool) {
	if errors.Is(err, errLogGone) {
		log.Debugw(ctx, "native log of the container is gone", "operation", operation)
		return errLogGone, true
	}
	if code, ok := nodeFailure(err); ok {
		_ = safeLogError(ctx, log, operation, err) // for the log: the class of the failure, never its words
		return resourcev2.NewError(code, ""), false
	}
	message, refused := badRequest(err)
	if !refused {
		return safeLogError(ctx, log, operation, err), false
	}
	switch {
	case previous:
		log.Debugw(ctx, "native log source has no previous instance", "operation", operation)
		return siglogs.EndedError{Reason: reasonNoPrevious}, true
	case slices.ContainsFunc(notStartedMessages, func(phrase string) bool { return strings.Contains(message, phrase) }):
		log.Debugw(ctx, "native log source is not ready", "operation", operation)
		return siglogs.ErrSourceNotReady, true
	}
	_ = safeLogError(ctx, log, operation, err) // for the log: the class it gives is the one of a request that is wrong
	return resourcev2.NewError("UNAVAILABLE", ""), false
}

// nodeFailures are the words of the API server for a log it could not have from the node of the Pod, and the code of the SDK's
// closed set that each is told as. The words are matched and never passed on. The first that matches counts.
var nodeFailures = []struct{ phrase, code string }{
	{"x509:", "CERTIFICATE_ERROR"},
	{"error dialing backend", "CONNECTION_ERROR"},
	{"http2: client connection lost", "CONNECTION_ERROR"},
	{"dial tcp", "CONNECTION_ERROR"},
	{"no route to host", "CONNECTION_ERROR"},
	{"TLS handshake timeout", "CONNECTION_ERROR"},
}

// nodeFailure is the code of a failure that is the API server's own (a status of 500 or more) and names the node it could not
// reach.
func nodeFailure(err error) (code string, ok bool) {
	var status apierrors.APIStatus
	if !errors.As(err, &status) || status.Status().Code < http.StatusInternalServerError {
		return "", false
	}
	message := status.Status().Message
	for _, failure := range nodeFailures {
		if strings.Contains(message, failure.phrase) {
			return failure.code, true
		}
	}
	return "", false
}

// badRequest is what the cluster said of a request it refused as a Bad Request.
func badRequest(err error) (message string, ok bool) {
	var status apierrors.APIStatus
	if !errors.As(err, &status) || status.Status().Code != http.StatusBadRequest {
		return "", false
	}
	return status.Status().Message, true
}

// errCountBound is why a count that took too long was stopped.
var errCountBound = errors.New("replay count bound")

// replayCount counts the lines at the head of the stream that open opens for req: it reads the
// stream's own lines once more, with follow off, and counts them as they arrive. A count that is not
// had within its bound is unknown (logsv2.ErrReplayUnknown): the stream opens as it would, with no
// marker, and the next opening of the source counts again.
//
// A reading of a range (a since time and no tail) is not counted: the count would read the whole range
// once more, and the range is not bounded by a tail, so a large one would be read twice. Its replay is
// unknown, and the session gets no caught-up mark for the source.
func (k *logKind) countReplay(base context.Context, log logging.Logger, req openRequest) (int64, error) {
	if req.since != nil && req.tail == 0 {
		log.Debugw(base, "native log replay not counted: the range is read whole", "since", req.since.UTC().Format(time.RFC3339))
		return 0, siglogs.ErrReplayUnknown
	}
	_, span := diag.Tracer().Start(base, "kubernetes.logs.replay.count", trace.WithAttributes(
		attribute.Bool("include_previous", req.previous),
		attribute.Int64("tail_lines", req.tail),
	))
	started := k.clock.Now()
	var result replayResult
	err := k.lend(base, req.route, func(nativeCtx context.Context, client kubernetes.Interface) error {
		var err error
		result, err = k.count(nativeCtx, log, client, req)
		if err != nil {
			return err
		}
		if req.pod == "" {
			return nil
		}
		pod, err := stillNamed(nativeCtx, client, req)
		if err != nil {
			return err
		}
		// The count is of the log under the name: of another container than the source's it says nothing.
		if fate, known := fateInPod(pod, req.target.container); known && req.follows() && fate.instance != "" && fate.instance != req.instance {
			result.unknown = true
		}
		return nil
	})
	span.SetAttributes(
		attribute.Int64("replay.lines", result.lines),
		attribute.Int64("replay.bytes", result.bytes),
		attribute.Bool("replay.unknown", result.unknown),
	)
	took := k.clock.Now().Sub(started)
	if err != nil {
		failure, expected := k.failure(base, log, "replay_count", req.previous, err)
		if expected {
			diag.EndSpan(span, nil, false)
		} else {
			diag.EndSpan(span, err, false)
		}
		return 0, failure
	}
	diag.EndSpan(span, nil, false)
	if result.unknown {
		log.Warnw(base, "native log replay not counted within its bound; this opening is never marked caught up",
			"bound_ms", k.bound.Milliseconds(), "duration_ms", took.Milliseconds())
		return 0, siglogs.ErrReplayUnknown
	}
	log.Debugw(base, "native log replay counted", "lines", result.lines, "bytes", result.bytes, "duration_ms", took.Milliseconds())
	return result.lines, nil
}

// count reads the log of the target as its stream would be read, with follow off, and counts the
// lines. The last record of a log that has no line feed is a line when the stream ends where the log
// does: the stream of a previous container, and the follow of a container that is not running, whose
// kubelet ends the response with it. A running container's log holds that record back from a follow
// until it is complete, so it is not one. Whether the container runs is asked, of the pod, only when
// the log ends in such a record. The start of the body is looked at as the stream's is (see goneGuard):
// the count of a log that is gone is the end of its source, as the stream's first read would be.
func (k *logKind) count(ctx context.Context, log logging.Logger, client kubernetes.Interface, req openRequest) (replayResult, error) {
	target := req.target
	opts := logOptions(req)
	opts.Follow = false
	counting, stop := k.bounded(ctx)
	defer stop()
	var found lineCount
	body, err := client.CoreV1().Pods(target.namespace).GetLogs(target.pod, opts).Stream(counting)
	if err == nil {
		found, err = countLines(&goneGuard{src: body})
		_ = body.Close()
	}
	if err != nil {
		// The bound is this count's own: a caller that gave up (a source that was removed) is still an
		// error, and so is a refusal the server gave, whatever the clock says by the time it is read.
		var refused apierrors.APIStatus
		if !errors.As(err, &refused) && ctx.Err() == nil && errors.Is(context.Cause(counting), errCountBound) {
			return replayResult{unknown: true}, nil
		}
		return replayResult{}, err
	}
	lines := found.lines
	if found.endsOpen && (req.previous || req.follow && k.notRunning(ctx, log, client, target)) {
		lines++
	}
	return replayResult{lines: lines, bytes: found.bytes}, nil
}

// bounded is ctx, ended by the bound of a count when it takes longer than that: the cause of the end
// is errCountBound. The returned function releases what the bound holds.
func (k *logKind) bounded(ctx context.Context) (context.Context, func()) {
	counting, cancel := context.WithCancelCause(ctx)
	expired := k.clock.After(k.bound)
	stopped := make(chan struct{})
	go func() {
		select {
		case <-expired:
			cancel(errCountBound)
		case <-stopped:
		case <-counting.Done():
		}
	}()
	return counting, func() {
		close(stopped)
		cancel(nil)
	}
}

// ptrIfPositive is a pointer to v when v is above zero, and nil otherwise: a tail of zero is no tail
// parameter.
func ptrIfPositive(v int64) *int64 {
	if v > 0 {
		return &v
	}
	return nil
}
