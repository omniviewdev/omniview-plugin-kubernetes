package exec

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/utils/remoteerr"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

const (
	debugPodNamespace = "kube-system"
	debugPodTimeout   = 60 * time.Second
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
		ready, route := make(chan error, 1), *opts.Route
		go func() {
			started := false
			err := borrow(ctx.Context, route, func(leased context.Context, native *clients.ClientSet) error {
				return runNodeShell(leased, ctx, native, nodeName, tty, resize, func() { started = true; ready <- nil })
			})
			if !started {
				ready <- err
			}
			stopCh <- err
		}()
		select {
		case err := <-ready:
			return err
		case <-ctx.Context.Done():
			return ctx.Context.Err()
		}
	}
}

// runNodeShell creates a privileged debug pod on the target node, execs into it, and deletes it when the shell ends or fails to start.
func runNodeShell(leased context.Context, ctx *types.PluginContext, native *clients.ClientSet, nodeName string, tty *os.File, resize <-chan exec.SessionResizeInput, started func()) error {
	image, namespace := nodeShellConfig(ctx)
	switch { // what the settings' validators or the DNS rules refuse never reaches the API
	case !validNode(nodeName):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid node name")
	case !validImage(image):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid image")
	case !validNamespace(namespace):
		return resourcev2.NewError("INVALID_REQUEST", "Invalid namespace")
	}
	pods := native.KubeClient.CoreV1().Pods(namespace)

	// Define the privileged debug pod.
	var id [4]byte
	_, _ = rand.Read(id[:])
	debugPodName := debugPodPrefix + hex.EncodeToString(id[:])
	privileged := true
	hostPID := true
	zero := int64(0)
	no, deadline := false, int64(4*time.Hour/time.Second)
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
					Command: []string{"nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/bash"},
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
	if err := sweepEnded(leased, pods); err != nil {
		log.Warnw(baseCtx, "node debug pod sweep failed", diag.ClassifyError(err, false).LogFields()...)
	}
	createStarted := time.Now()
	_, err := pods.Create(leased, pod, metav1.CreateOptions{})
	if err != nil {
		class := diag.ClassifyError(err, false)
		span.AddEvent("debug_pod_create_failed", trace.WithAttributes(class.SpanAttrs()...))
		log.Warnw(baseCtx, "node debug pod create failed",
			append([]any{"resource_id", nodeName}, class.LogFields()...)...)
		if !refused(err) { // the server may have stored the Pod before the call ended: the name is ours, so delete it
			deleteCtx, stop := context.WithTimeout(context.WithoutCancel(leased), 30*time.Second)
			defer stop()
			if delErr := pods.Delete(deleteCtx, debugPodName, metav1.DeleteOptions{GracePeriodSeconds: &zero}); delErr != nil && !apierrors.IsNotFound(delErr) {
				log.Warnw(baseCtx, "node debug pod cleanup failed; pod may remain", "resource_id", debugPodName)
			}
		}
		return remoteerr.Sanitize("create debug pod", err)
	}
	span.AddEvent("debug_pod_created", trace.WithAttributes(
		attribute.String("resource.id", debugPodName),
		attribute.String("node", nodeName),
		attribute.Int64("create_ms", time.Since(createStarted).Milliseconds()),
	))
	log.Info(baseCtx, "node debug pod created",
		logging.String("pod", debugPodName), logging.String("node", nodeName))

	// Ensure cleanup on exit. Use a detached context so the delete succeeds
	// even when the session context has already been cancelled.
	cleanup := func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		delErr := pods.Delete(cleanupCtx, debugPodName, metav1.DeleteOptions{GracePeriodSeconds: &zero})
		class := diag.ClassifyError(delErr, false)
		attrs := append([]attribute.KeyValue{attribute.String("resource.id", debugPodName)}, class.SpanAttrs()...)
		span.AddEvent("debug_pod_cleanup", trace.WithAttributes(attrs...))
		switch {
		case delErr == nil:
			log.Debugw(baseCtx, "node debug pod deleted", "resource_id", debugPodName)
		case apierrors.IsNotFound(delErr):
			// Already gone: nothing left to clean up.
			log.Debugw(baseCtx, "node debug pod already deleted", "resource_id", debugPodName)
		default:
			log.Warnw(baseCtx, "node debug pod cleanup failed; pod may remain",
				append([]any{"resource_id", debugPodName}, class.LogFields()...)...)
		}
	}
	defer cleanup()

	// Wait for pod to be running.
	waitStarted := time.Now()
	if err := resourcers.WaitForPodRunning(leased, native.KubeClient, namespace, debugPodName, debugPodTimeout); err != nil {
		class := diag.ClassifyError(err, false)
		span.AddEvent("debug_pod_not_running", trace.WithAttributes(
			append([]attribute.KeyValue{attribute.Int64("wait_ms", time.Since(waitStarted).Milliseconds())}, class.SpanAttrs()...)...))
		log.Warnw(baseCtx, "node debug pod did not reach Running",
			append([]any{"resource_id", debugPodName, "wait_ms", time.Since(waitStarted).Milliseconds()}, class.LogFields()...)...)
		return remoteerr.Sanitize("wait for debug pod to reach Running", err)
	}
	span.AddEvent("debug_pod_running", trace.WithAttributes(attribute.Int64("wait_ms", time.Since(waitStarted).Milliseconds())))

	// Exec into the debug pod, which stays leased until the shell ends.
	run, err := preparePodStream(leased, native.StreamingClientset, native.RESTConfig, namespace, debugPodName, "debug",
		[]string{"/bin/bash"}, false, tty, latestSize(leased, resize))
	if err != nil {
		log.Warnw(baseCtx, "node debug exec setup failed", diag.ClassifyError(err, false).LogFields()...)
		return err
	}
	started()
	return run()
}

// refused reports an answer of the API server that stored nothing, a 4xx; a 409 also says that the name is another's.
func refused(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status) && status.Status().Code/100 == 4
}

// sweepEnded deletes the Pods of Node shells that have ended, by their name and labels: a Pending or Running Pod may be another window's shell.
func sweepEnded(ctx context.Context, pods typedcorev1.PodInterface) error {
	list, err := pods.List(ctx, metav1.ListOptions{LabelSelector: "app.kubernetes.io/managed-by=omniview," + nodeShellLabel + "=true"})
	if err != nil {
		return err
	}
	for _, pod := range list.Items {
		if strings.HasPrefix(pod.Name, debugPodPrefix) && (pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed) {
			if err := pods.Delete(ctx, pod.Name, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
				return err
			}
		}
	}
	return nil
}

// latestSize keeps only the newest size until the exec stream asks for it: the SDK drops a resize that nobody takes within 500 ms.
func latestSize(ctx context.Context, in <-chan exec.SessionResizeInput) <-chan exec.SessionResizeInput {
	out := make(chan exec.SessionResizeInput, 1)
	go func() {
		defer close(out)
		for {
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
			case <-ctx.Done():
				return
			}
		}
	}()
	return out
}
