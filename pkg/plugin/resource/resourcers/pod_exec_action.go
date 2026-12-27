package resourcers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/util/exec"
)

const (
	podExecOutputLimit           = 256 * 1024
	podExecDefaultTimeoutSeconds = 30
	podExecMaxTimeoutSeconds     = 100
	podDefaultContainerKey       = "kubectl.kubernetes.io/default-container"
)

func podExecActionDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:    "exec",
		Label: "Run Command",
		Description: "Run one command in a pod container without a TTY and return stdout, stderr and exit code. " +
			"Each stream is capped at 256 KiB. On timeout (default 30s, max 100s) the stream closes; the remote process may keep running.",
		Icon:   "zap",
		Scope:  sdkaction.ScopeInstance,
		Effect: sdkaction.EffectDestructive,
		Group:  "access",
		Order:  10,
		Confirmation: &sdkaction.Confirmation{
			Title:   "Run a command in pod {name}?",
			Message: "The command can change workloads or access data available to the selected container. It may keep running after a timeout.",
			Label:   "Run Command",
		},
		ParamsSchema: &sdkaction.Schema{
			Description: "May keep running after the timeout.",
			Properties: map[string]sdkaction.SchemaProperty{
				"command":   {Type: sdkaction.SchemaArray, Items: &sdkaction.SchemaProperty{Type: sdkaction.SchemaString}, Description: "Program and arguments. No shell is implied."},
				"container": {Type: sdkaction.SchemaString, Description: "The Pod's default container when none is named."},
				"timeoutSeconds": {
					Type:        sdkaction.SchemaInteger,
					Title:       "Timeout (s)",
					Default:     json.RawMessage(strconv.Itoa(podExecDefaultTimeoutSeconds)),
					Minimum:     sdkaction.Number("1"),
					Maximum:     sdkaction.Number(strconv.Itoa(podExecMaxTimeoutSeconds)),
					Description: "Seconds before the stream is closed.",
				},
			},
			Required:             []string{"command"},
			AdditionalProperties: new(false),
		},
	}
}

type podExecParams struct {
	command   []string
	container string
	timeout   time.Duration
}

func decodePodExecParams(value resource.Value) (podExecParams, error) {
	invalid := func(message string) error { return resource.NewError("INVALID_REQUEST", message) }
	params, err := nativeActionParams(value)
	if err != nil {
		return podExecParams{}, invalid("Exec input must be an object.")
	}
	raw, ok := params["command"].([]any)
	if !ok || len(raw) == 0 {
		return podExecParams{}, invalid("Exec command must be a non-empty list of strings.")
	}
	out := podExecParams{command: make([]string, 0, len(raw)), timeout: podExecDefaultTimeoutSeconds * time.Second}
	for _, element := range raw {
		arg, ok := element.(string)
		if !ok {
			return podExecParams{}, invalid("Exec command must be a non-empty list of strings.")
		}
		out.command = append(out.command, arg)
	}
	if out.command[0] == "" {
		return podExecParams{}, invalid("Exec command program must be nonempty.")
	}
	if container, present := params["container"]; present && container != nil {
		name, ok := container.(string)
		if !ok {
			return podExecParams{}, invalid("Exec container must be a string.")
		}
		out.container = name
	}
	if timeout, present := params["timeoutSeconds"]; present && timeout != nil {
		seconds, err := nativeActionInteger(timeout, 1, podExecMaxTimeoutSeconds)
		if err != nil {
			return podExecParams{}, invalid("Exec timeoutSeconds must be an integer between 1 and 100.")
		}
		out.timeout = time.Duration(seconds) * time.Second
	}
	return out, nil
}

// podExecContainer selects the requested container, else the annotated default, else the first.
func podExecContainer(pod *corev1.Pod, requested string) (string, error) {
	if len(pod.Spec.Containers) == 0 {
		return "", resource.NewError("INVALID_REQUEST", "Pod has no containers.")
	}
	name := requested
	if name == "" {
		name = pod.Annotations[podDefaultContainerKey]
	}
	if name == "" {
		return pod.Spec.Containers[0].Name, nil
	}
	for _, container := range pod.Spec.Containers {
		if container.Name == name {
			return name, nil
		}
	}
	return "", resource.NewError("INVALID_REQUEST", fmt.Sprintf("Container %q is not in this pod.", name))
}

// cappedWriter keeps the first limit bytes and discards the rest.
type cappedWriter struct {
	mu        sync.Mutex
	limit     int
	buf       []byte
	truncated bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	room := w.limit - len(w.buf)
	if room >= len(p) {
		w.buf = append(w.buf, p...)
	} else {
		if room > 0 {
			w.buf = append(w.buf, p[:room]...)
		}
		w.truncated = true
	}
	return len(p), nil
}

// result returns valid UTF-8: a rune cut at the cap is dropped and any other
// invalid byte sequence becomes U+FFFD, so the tagged Value always encodes.
func (w *cappedWriter) result() (string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	buf := w.buf
	if w.truncated {
		buf = trimPartialRune(buf)
	}
	return strings.ToValidUTF8(string(buf), "\uFFFD"), w.truncated
}

// trimPartialRune drops an incomplete multi-byte rune at the end of buf.
func trimPartialRune(buf []byte) []byte {
	for back := 1; back <= utf8.UTFMax && back <= len(buf); back++ {
		start := len(buf) - back
		if !utf8.RuneStart(buf[start]) {
			continue
		}
		if !utf8.FullRune(buf[start:]) {
			return buf[:start]
		}
		break
	}
	return buf
}

func (p *PodResourcer) executeExec(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest) (result resource.Value, resultErr error) {
	ctx, telemetry := startNativeActionTelemetry(ctx, p.log, "pod", input)
	var streamFailure error
	defer func() {
		if resultErr != nil {
			telemetry.finish(resultErr)
		} else {
			telemetry.finish(streamFailure)
		}
	}()
	if input.TypeTarget != nil || input.Reference.Address.Provider != "kubernetes" || input.Reference.Address.Type != "k8s:/pods" {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "Exec requires an exact native Pod reference")
	}
	namespace, err := nativeRequestNamespace(input.Reference.Address.Scope)
	if err != nil {
		return resource.Value{}, err
	}
	if namespace == "" {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "Pod namespace is required")
	}
	params, err := decodePodExecParams(input.Input)
	if err != nil {
		return resource.Value{}, err
	}
	if client == nil || client.KubeClient == nil || client.RESTConfig == nil {
		return resource.Value{}, resource.NewError("UNAVAILABLE", "Kubernetes client is required")
	}
	// The exec stream is not sent by the client that asks before each write.
	if err := client.RefuseWrite(); err != nil {
		return resource.Value{}, err
	}
	telemetry.stage, telemetry.operation = "fetching", "get_pod"
	pod, err := client.KubeClient.CoreV1().Pods(namespace).Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	if err != nil {
		return resource.Value{}, err
	}
	if err := nativeActionObjectMatches(input, pod); err != nil {
		return resource.Value{}, err
	}
	container, err := podExecContainer(pod, params.container)
	if err != nil {
		return resource.Value{}, err
	}
	telemetry.stage, telemetry.operation = "setup", "create_executor"

	req := client.KubeClient.CoreV1().RESTClient().Post().Resource("pods").Name(pod.Name).Namespace(namespace).SubResource("exec")
	req.VersionedParams(&corev1.PodExecOptions{
		Command: params.command, Container: container, Stdout: true, Stderr: true, Stdin: false, TTY: false,
	}, scheme.ParameterCodec)
	scoped, endScope := client.StreamContext(ctx) // it ends with the credential that this generation signs in with, if it has one
	defer endScope()
	executor, err := utils.NewFiniteExecExecutor(scoped, client.RESTConfig, req.URL())
	if err != nil {
		var refused *resource.ResourceOperationError
		if errors.As(err, &refused) {
			return resource.Value{}, refused
		}
		return resource.Value{}, &resource.ResourceOperationError{Err: err, Code: "UNAVAILABLE", Message: "The Pod exec stream could not be configured."}
	}
	timeoutCtx, cancel := context.WithTimeout(scoped, params.timeout)
	defer cancel()
	stdout := &cappedWriter{limit: podExecOutputLimit}
	stderr := &cappedWriter{limit: podExecOutputLimit}
	telemetry.stage, telemetry.operation = "execution", "stream"
	// The stream has a connection of its own, which no client of the plugin sees.
	back, err := writeoutcome.Sending(ctx)
	if err != nil {
		return resource.Value{}, err
	}
	mayHaveRun, streamErr := executor.StreamWithContext(timeoutCtx, remotecommand.StreamOptions{Stdout: stdout, Stderr: stderr})
	if !mayHaveRun {
		back()
	}
	ctxErr := timeoutCtx.Err()
	streamFailure = streamErr
	if ctxErr != nil {
		streamFailure = ctxErr
	}
	return podExecResult(streamErr, ctxErr, mayHaveRun, stdout, stderr)
}

func podExecResult(streamErr, ctxErr error, mayHaveRun bool, stdout, stderr *cappedWriter) (resource.Value, error) {
	timedOut := errors.Is(ctxErr, context.DeadlineExceeded)
	var codeErr exec.CodeExitError
	if !timedOut && !errors.As(streamErr, &codeErr) {
		switch {
		case errors.Is(ctxErr, context.Canceled):
			return resource.Value{}, ctxErr
		case streamErr != nil && mayHaveRun:
			return resource.Value{}, unknownNativeWriteOutcome(streamErr, "The Pod command may have started, but its outcome could not be confirmed.")
		case streamErr != nil:
			return resource.Value{}, streamErr
		}
	}
	out, outTruncated := stdout.result()
	errOut, errTruncated := stderr.result()
	result := map[string]any{
		"stdout":          out,
		"stderr":          errOut,
		"stdoutTruncated": outTruncated,
		"stderrTruncated": errTruncated,
		"timedOut":        timedOut,
	}
	if !timedOut {
		result["exitCode"] = int64(codeErr.Code)
	}
	return resource.ValueFromNative(result)
}
