package exec

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/wait"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

const (
	debugPodNamespace = "kube-system"
	debugPodDeadline  = 4 * time.Hour
	debugPodStale     = debugPodDeadline + 10*time.Minute // a Pod this old has outlived its deadline and a margin
	debugPodImage     = "busybox:1.37.0"
	debugPodPrefix    = "omniview-node-shell-"
	nodeShellLabel    = "omniview/node-shell"
)

// nodeSessionHandler runs a Node shell on the route's leased clients, which it holds until the shell ends.
func nodeSessionHandler(borrow clients.Borrower) exec.TTYHandlerFunc {
	return func(ctx *types.PluginContext, opts exec.SessionOptions, tty *os.File, stopCh chan error, resize <-chan exec.SessionResizeInput) error {
		nodeName, _, err := nativeExecTarget(ctx, opts, "k8s:/nodes", false)
		if err != nil {
			return err
		}
		if borrow == nil || opts.Route == nil {
			return resourcev2.NewError("UNAVAILABLE", "The admitted Node connection is unavailable")
		}
		// A session that no question can be about makes nothing, whoever opened it.
		terminal := opts.Params["terminal"]
		if terminal == "" || opts.Reference == nil || opts.Reference.Incarnation == nil {
			return resourcev2.NewError("FORBIDDEN", "A Node shell starts only after Omniview has asked about it")
		}
		uid, ready, route := *opts.Reference.Incarnation, make(chan error, 1), *opts.Route
		pending, ok := nodewait.Expect(nodewait.Key{Connection: route.Connection, Node: nodeName, UID: uid, Terminal: terminal})
		if !ok {
			return resourcev2.NewError("CONFLICT", "A terminal already waits for this Node shell")
		}
		go func() {
			started := false
			// The lease ends only with the connection: runNodeShell ends the shell with the session, and tells the two apart.
			err := borrow(context.WithoutCancel(ctx.Context), route, func(generation context.Context, native *clients.ClientSet) error {
				return runNodeShell(generation, ctx, native, route.Connection, nodeName, uid, pending, tty, resize, func() { started = true; ready <- nil })
			})
			// The terminal is free before its end is told: who hears it can open it again at once.
			pending.Release()
			if !started {
				ready <- err
			} else if resourcev2.ErrorCode(err) == "CANCELLED" {
				err = nil // the lease answers so for a connection that ended, whatever the use answered: runNodeShell said it
			}
			stopCh <- err
		}()
		select {
		case err := <-ready:
			return err
		case <-ctx.Context.Done():
			// A start that was reported before the context ended still started: its end goes to stopCh.
			select {
			case err := <-ready:
				return err
			default:
				return ctx.Context.Err()
			}
		}
	}
}

// runNodeShell waits for the answer to the host's question, creates a privileged debug pod on the target node, execs into it,
// and deletes it when the shell ends or fails to start. Without an approved start it creates nothing, and what is typed before
// the shell is open is thrown away.
// generation ends when the connection's clients are retired, as a quit does; the shell ends then, and when its session does.
// It calls started once its input is checked, so the handler has returned before anything else can fail: a start that fails after that
// is one label in the terminal and a clean end of the session, and not an error that the host shows as "could not start".
func runNodeShell(generation context.Context, ctx *types.PluginContext, native *clients.ClientSet, connection, nodeName, nodeUID string, pending *nodewait.Wait, tty *os.File, resize <-chan exec.SessionResizeInput, started func()) (result error) {
	leased, cancel := context.WithCancel(generation)
	defer cancel()
	defer context.AfterFunc(ctx.Context, cancel)()
	image, namespace := nodeShellConfig(ctx, connection)
	switch { // what the settings' validators or the DNS rules refuse never reaches the API
	case !validNode(nodeName):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid node name")
	case !validImage(image):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid image")
	case !validNamespace(namespace):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid namespace")
	}
	// A refusal of the create is read as an answer that was lost, so clients that may not write are refused before the person is asked.
	if err := native.RefuseWrite(); err != nil {
		return err
	}
	pods := native.KubeClient.CoreV1().Pods(namespace)
	// The delete at the end of the shell is often what the end of the connection causes, so it goes through the clients of the
	// same connection whose requests that end does not cancel.
	detached := pods
	if native.StreamingClientset != nil {
		detached = native.StreamingClientset.CoreV1().Pods(namespace)
	}
	sizes, attached := latestSize(leased, resize)
	tell := func(line string) error { _, err := tty.WriteString(line + "\r\n"); return err }
	opened := false     // the person has the shell
	leftBehind := false // result is a Pod left running, for a terminal that could not be told
	lost := false       // nobody knows what the create came to: its Pod may be there, or be made yet
	// The one place for the end of the session or of its connection, at whatever step it came: the question, the Node read, the create,
	// the wait or the shell. Whatever that step answered, it is a clean end, and a connection that ended is said in the terminal.
	defer func() { // after the Pod's delete
		if generation.Err() == nil && ctx.Context.Err() == nil {
			return
		}
		if !leftBehind {
			result = nil
		}
		switch {
		case ctx.Context.Err() != nil: // the terminal is closed
		case opened:
			_ = tell("\r\nThe connection ended. The Node shell is closed.") // below the shell's prompt
		case lost: // said already
			_ = tell("The connection ended.")
		default:
			_ = tell("The connection ended. No Node shell was started.")
		}
	}()
	quietInput, stopInput := dropTyped(tty) // nothing typed until the shell is open reaches it
	defer stopInput()
	started()
	select { // the host attaches before the tab's first resize: nothing is told to a terminal that is not there yet
	case <-attached:
	case <-time.After(attachGrace):
	case <-leased.Done():
		return leased.Err()
	}

	_ = tell("Waiting for your answer to Omniview's question · " + nodeName + "\r\nThis terminal takes no input until the shell is open.")
	answered := nodewait.Answer{Words: nodewait.NotStarted, Asked: context.Background()}
	select {
	case answered = <-pending.Answer():
	case <-time.After(debugAddLimit): // the host's question has ended by now
	case <-leased.Done():
	}
	// The question is over, so what said that it was open goes. It is all the terminal holds, and a line that wrapped is more than one row: the screen is cleared.
	_, _ = tty.WriteString("\x1b[H\x1b[2J")
	// The connection, the plugin or the tab ended, whatever was answered. The tab's own end reaches the lease a moment later.
	over := func() error { return cmp.Or(ctx.Context.Err(), leased.Err()) }
	if over() != nil {
		return over()
	}
	if !answered.Approved {
		return tell(answered.Words)
	}
	// The Pod is what the question said: a setting that changed since, or that the question did not show, stops the start.
	if nowImage, nowNamespace := nodeShellConfig(ctx, connection); answered.Start != (nodewait.Start{Image: image, Namespace: namespace}) || answered.Start != (nodewait.Start{Image: nowImage, Namespace: nowNamespace}) {
		return tell("Not started · the image or namespace is not the one you approved")
	}

	// What makes the Pod ends with the action that carried the yes, too: a run that timed out starts nothing afterwards.
	making, stopMaking := context.WithCancel(leased)
	defer stopMaking()
	defer context.AfterFunc(answered.Asked, stopMaking)()
	const outOfTime = "Not started · the request ran out of time"

	if err := native.RefuseWrite(); err != nil { // the file may have changed while the question was up
		return err
	}

	// Define the privileged debug pod.
	var id [4]byte
	_, _ = rand.Read(id[:])
	debugPodName := debugPodPrefix + hex.EncodeToString(id[:])
	privileged := true
	hostPID := true
	zero := int64(0)
	no, deadline := false, int64(debugPodDeadline/time.Second)
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: debugPodName,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "omniview",
				nodeShellLabel:                 "true",
			},
		},
		Spec: corev1.PodSpec{
			NodeName:      nodeName,
			HostPID:       hostPID,
			HostNetwork:   true,
			RestartPolicy: corev1.RestartPolicyNever,
			Containers: []corev1.Container{
				{
					Name:    "debug",
					Image:   image,
					Command: []string{"nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/bash", "-c", nodeShellWaits(nodeShellMark(debugPodName), int(nodeShellUnused/time.Second))},
					Stdin:   true,
					TTY:     true,
					SecurityContext: &corev1.SecurityContext{
						Privileged: &privileged,
					},
					ImagePullPolicy:          corev1.PullIfNotPresent,
					TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
				},
			},
			AutomountServiceAccountToken:  &no,
			EnableServiceLinks:            &no,
			ActiveDeadlineSeconds:         &deadline,
			TerminationGracePeriodSeconds: &zero,
			Tolerations: []corev1.Toleration{
				{Operator: corev1.TolerationOpExists},
			},
		},
	}

	// Create the debug pod.
	log := execLogger(ctx)
	baseCtx := execBaseContext(ctx)
	span := trace.SpanFromContext(baseCtx)
	fail := func(label string) error { // a start that fails is a label and a clean end: no error carries the server's words
		reason, _, _ := strings.Cut(label, " · ")
		log.Warnw(baseCtx, "node shell did not start", "reason", reason)
		if tell(label) == nil {
			pending.Refused() // the run that carried the yes does not say it again
		}
		return nil
	}
	if err := sweepEnded(leased, pods, debugPodStale); err != nil {
		log.Warnw(baseCtx, "node debug pod sweep failed", diag.ClassifyError(err, false).LogFields()...)
	}
	switch node, err := native.KubeClient.CoreV1().Nodes().Get(making, nodeName, metav1.GetOptions{}); { // a Pod bound to a Node that is gone or down never runs
	case over() != nil:
		return over()
	case answered.Asked.Err() != nil:
		return tell(outOfTime)
	case apierrors.IsNotFound(err):
		return fail("No such node · " + nodeName)
	case err != nil: // the Node of that name may be another than the one the person was asked about
		log.Warnw(baseCtx, "node shell could not read its node", diag.ClassifyError(err, false).LogFields()...)
		return fail("Could not check the Node · " + nodeName)
	case !nodeReady(node):
		return fail("Node not ready · " + nodeName)
	case string(node.UID) != nodeUID:
		return fail("Node was replaced · " + nodeName)
	}

	// Delete the pod when the shell ends, on a context of its own, so the delete succeeds even when the session's is done. A
	// connection that stops is given 200 ms by the host at a quit, so it is not held for the delete: FinishNodeShells waits.
	var tried chan struct{}
	release := func() {
		liveShells.Delete(debugPodName)
		close(tried)
	}
	var uid string // of the created Pod, when the server's answer says it
	left := shellRecord{Connection: connection, Namespace: namespace, Name: debugPodName, Node: nodeName, Machine: machineID(), PID: os.Getpid(), Created: time.Now().UTC()}
	if ctx.Connection != nil {
		left.Context, _ = connid.ContextFromData(ctx.Connection.Data) // without it the command names none
	}
	record := func() {
		if err := recordShell(left); err != nil {
			log.Warnw(baseCtx, "node debug pod was not recorded", diag.ClassifyError(err, false).LogFields()...)
		}
	}
	forget := func() {
		if err := forgetShell(debugPodName); err != nil {
			log.Warnw(baseCtx, "node debug pod record was not removed", diag.ClassifyError(err, false).LogFields()...)
		}
	}
	disconnected := native.InformerShutdown() // generation ends with the lease, which is over when this returns
	cleanup := func() {
		deleted := make(chan error, 2)
		go func() {
			defer release()
			remove := func() error {
				cleanupCtx, cleanupCancel := context.WithTimeout(context.WithoutCancel(leased), 30*time.Second)
				defer cleanupCancel()
				err := detached.Delete(cleanupCtx, debugPodName, deletePinned(uid))
				if lost && apierrors.IsForbidden(err) { // said also of a Pod that is not there
					if _, getErr := detached.Get(cleanupCtx, debugPodName, metav1.GetOptions{}); getErr != nil {
						return errPodUnseen
					}
				}
				return err
			}
			delErr := remove()
			if lost && delErr != nil && !apierrors.IsConflict(delErr) && !apierrors.IsForbidden(delErr) {
				// A delete that found none may have overtaken the create. The Pod is privileged: it is looked for until it was there.
				deleted <- delErr
				delErr = removeLost(disconnected, remove, func() {
					alertCtx, cancel := context.WithTimeout(context.WithoutCancel(leased), 30*time.Second)
					defer cancel()
					mayStay(alertCtx, left, "A Node shell's Pod may be left on node "+nodeName, "It ends by itself.")
				})
			}
			if lost {
				lastCtx, cancel := context.WithTimeout(context.WithoutCancel(leased), 30*time.Second)
				switch {
				case apierrors.IsForbidden(delErr):
					_ = stays(lastCtx, left, delErr)
				case delErr == nil:
					delErr = gone(lastCtx, debugPodName)
				case time.Since(left.Created) >= lostRecordFor:
					delErr = removeLeft(lastCtx, detached, left)
				}
				cancel()
			}
			class := diag.ClassifyError(delErr, false)
			span.AddEvent("debug_pod_cleanup", trace.WithAttributes(class.SpanAttrs()...))
			switch {
			case delErr == nil:
				log.Debugw(baseCtx, "node debug pod deleted", "resource_id", debugPodName)
				forget()
			case apierrors.IsNotFound(delErr) && lost:
				// Not there now is not never: the record stays, and the next connect looks again.
				delErr = nil
			case apierrors.IsNotFound(delErr), apierrors.IsConflict(delErr):
				// Already gone, or another Pod has its name: nothing left to clean up.
				log.Debugw(baseCtx, "node debug pod already deleted", "resource_id", debugPodName)
				forget()
				delErr = nil
			default:
				log.Debugw(baseCtx, "node debug pod cleanup failed", "resource_id", debugPodName)
				log.Warnw(baseCtx, "node debug pod cleanup failed; pod may remain", class.LogFields()...)
			}
			deleted <- delErr
		}()
		select {
		case <-generation.Done():
		case delErr := <-deleted:
			switch {
			case lost && delErr == nil:
				_ = tell("Removed · " + debugPodName)
				return
			case errors.Is(delErr, errPodUnseen):
				_ = tell("Not known whether a Pod is left on " + nodeName + " · remove it with: " + left.removal())
				return
			case lost && !apierrors.IsForbidden(delErr):
				_ = tell("Omniview removes it if it appears.")
				return
			case delErr == nil:
				return
			}
			said := "Privileged Pod left running on " + nodeName + " · remove it with: " + left.removal()
			if tell(said) != nil { // the terminal is closed: the end of the session tells it
				result, leftBehind = &exec.ExecError{Err: errors.New(said), Title: "Pod left running", Message: said}, true
			}
		}
	}

	// The Pod is a write of the action that carried the yes. One that ended has said that nothing was started, and it stays true.
	if _, err := writeoutcome.Sending(answered.Asked); err != nil {
		return tell(outOfTime)
	}
	createStarted := time.Now()
	tried = make(chan struct{})
	liveShells.Store(debugPodName, tried) // held from before it exists, so that no sweep takes it
	record()                              // and recorded before it exists, so that a process that dies leaves its name
	created, err := pods.Create(writeoutcome.Join(making, answered.Asked), pod, metav1.CreateOptions{})
	switch lost = err != nil && !refused(err); { // a server that answers 5xx may store the Pod yet
	case lost:
		_ = tell("May have started · " + debugPodName + " · " + namespace)
		pending.Unsure()
		defer cleanup()
	case err == nil:
		_ = tell(debugPodName + " · " + namespace + " · " + image) // named once it is there
		defer cleanup()
	default: // it stored nothing, and its name may be another's
		forget()
		release()
	}
	if err != nil {
		class := diag.ClassifyError(err, false)
		span.AddEvent("debug_pod_create_failed", trace.WithAttributes(class.SpanAttrs()...))
		log.Debugw(baseCtx, "node debug pod create failed", "node", nodeName)
		log.Warnw(baseCtx, "node debug pod create failed", class.LogFields()...)
		switch {
		case leased.Err() != nil:
			return leased.Err()
		case lost:
			return nil
		case answered.Asked.Err() != nil:
			return fail(outOfTime)
		}
		return fail(createLine(err, namespace, image))
	}
	uid = string(created.UID)
	pending.Report(over() == nil && answered.Asked.Err() == nil) // the yes is told what came of it
	left.UID = uid
	record()
	span.AddEvent("debug_pod_created", trace.WithAttributes(
		attribute.Int64("create_ms", time.Since(createStarted).Milliseconds()),
	))
	log.Info(baseCtx, "node debug pod created",
		logging.String("pod", debugPodName), logging.String("node", nodeName))

	// Wait for the pod to run, and fail at once on what will not get better.
	waitStarted := time.Now()
	var label string
	var up *corev1.ContainerStatus
	err = wait.PollUntilContextTimeout(leased, debugPodPoll, debugPodTimeout, true, func(ctx context.Context) (bool, error) {
		seen, getErr := pods.Get(ctx, debugPodName, metav1.GetOptions{})
		if getErr != nil {
			return false, nil
		}
		label, up = podStart(seen, image)
		return label != "" || up != nil, nil
	})
	switch {
	case label != "":
		return fail(label)
	case leased.Err() != nil:
		return leased.Err()
	case err != nil:
		return fail("Timed out")
	}
	span.AddEvent("debug_pod_running", trace.WithAttributes(attribute.Int64("wait_ms", time.Since(waitStarted).Milliseconds())))

	// Exec into the debug pod, which stays leased until the shell ends. The exec is by name, so it is made only into the Pod that was created.
	target := podShellTarget{namespace: namespace, name: debugPodName, uid: string(created.UID), container: "debug", id: up.ContainerID, restart: strconv.Itoa(int(up.RestartCount)),
		command: nodeShellArgv(nodeShellMark(debugPodName))}
	if err = target.stream(leased, native, tty, sizes, func() { quietInput(leased); opened = true }); err != nil && !opened && leased.Err() == nil {
		log.Warnw(baseCtx, "node debug exec setup failed", diag.ClassifyError(err, false).LogFields()...)
		return fail("Did not start · " + image)
	}
	return err
}

// nodeShellUnused is how long the Pod waits for its shell: one that nobody came to, as after a create that was given up, ends itself.
const nodeShellUnused = 5 * time.Minute

// nodeShellMark is the file on the node with which the shell says that it is there. The exec has no other way to the process of the Pod
// that needs no further right. Both see the node's processes, and so its files, in whatever namespace of files the runtime put them.
func nodeShellMark(pod string) string { return "/proc/1/root/run/" + pod }

// nodeShellWaits is what the Pod runs until its shell comes. It tries first whether the mark can be written: where it cannot, as on a
// node whose /run is read-only, it does not wait and does not end itself.
func nodeShellWaits(mark string, seconds int) string {
	return fmt.Sprintf(`PATH=/usr/sbin:/usr/bin:/sbin:/bin:$PATH # these run on the node, whose PATH is not the image's
{ true > '%[1]s.try' && rm -f '%[1]s.try'; } 2>/dev/null || exec /bin/bash
for ((i = 0; i < %[2]d; i++)); do
	[ -e '%[1]s' ] && rm -f '%[1]s' && exec /bin/bash
	sleep 1
done`, mark, seconds)
}

// nodeShellArgv is a Pod shell that says first that it is there. It opens also where it cannot.
func nodeShellArgv(mark string) []string {
	argv := podShellArgv(nil, true)
	argv[2] = "{ true > '" + mark + "'; } 2>/dev/null\n" + argv[2]
	return argv
}

// errPodUnseen is a delete that is forbidden, of a Pod that nobody saw.
var errPodUnseen = errors.New("not known whether the Pod is there")

// removeLost deletes a Pod whose create was given up, again and again until it was there, or until lostRecordFor is over; without the
// connection, only until lostPodFor is. By then it has not come, and told says that it may be left. A delete that is
// forbidden stays so.
func removeLost(disconnected <-chan struct{}, remove func() error, told func()) error {
	pause, began, said := lostPodPause, time.Now(), false
	for {
		time.Sleep(pause)
		err := remove()
		if err == nil || apierrors.IsConflict(err) || apierrors.IsForbidden(err) {
			return err
		}
		passed := time.Since(began)
		if passed >= lostPodFor && !said {
			said = true
			told()
		}
		if passed >= lostRecordFor {
			return err
		}
		select {
		case <-disconnected:
			if said {
				return err
			}
		default:
		}
		pause = min(2*pause, 10*time.Second)
	}
}

// refused reports an answer of the API server that stored nothing, or a create that never left; a 409 also says that the name is another's.
func refused(err error) bool {
	return writeoutcome.Refused(err)
}

// sweepEnded deletes the Pods of Node shells that are over, by their name and labels: those that ended, and those created longer ago than olderThan
// whatever their phase, since a Pod on a dead node is never ended by its deadline. The second test goes by the age and never by the phase, so a shell
// that runs is not taken, of whichever window or app it is, and it spares the shells this process runs (one kept open past its deadline is ended by it anyway).
func sweepEnded(ctx context.Context, pods typedcorev1.PodInterface, olderThan time.Duration) error {
	list, err := pods.List(ctx, metav1.ListOptions{LabelSelector: "app.kubernetes.io/managed-by=omniview," + nodeShellLabel + "=true"})
	if err != nil {
		return err
	}
	var failed []error
	for _, pod := range list.Items {
		_, ours := liveShells.Load(pod.Name)
		over := pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed || (!ours && time.Since(pod.CreationTimestamp.Time) > olderThan)
		if !strings.HasPrefix(pod.Name, debugPodPrefix) || !over {
			continue
		}
		switch err := pods.Delete(ctx, pod.Name, deletePinned(string(pod.UID))); {
		case err == nil:
			logging.Default().Info(ctx, "removed a node debug pod that was over", logging.String("pod", pod.Name), logging.String("node", pod.Spec.NodeName))
		case !apierrors.IsNotFound(err) && !apierrors.IsConflict(err):
			failed = append(failed, err)
		}
	}
	return errors.Join(failed...)
}

// latestSize keeps only the newest size until the exec stream asks for it: the SDK drops a resize that nobody takes within 500 ms.
// attached is closed by the first size, which says that the host has attached.
func latestSize(ctx context.Context, in <-chan exec.SessionResizeInput) (sizes <-chan exec.SessionResizeInput, attached <-chan struct{}) {
	out, first := make(chan exec.SessionResizeInput, 1), make(chan struct{})
	go func() {
		defer close(out)
		for seen := false; ; {
			select {
			case size, ok := <-in:
				if !ok {
					return
				}
				select {
				case <-out:
				default:
				}
				out <- size
				if !seen {
					seen = true
					close(first)
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	return out, first
}
