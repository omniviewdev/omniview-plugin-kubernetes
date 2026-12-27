package exec

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	restclient "k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/remoteerr"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

func Register(plugin *sdk.Plugin, borrow clients.Borrower) {
	openRecords, alerts = openShellRecords, plugin.Activities()
	// Register the capabilities
	if err := exec.RegisterPlugin(plugin, exec.PluginOpts{
		Handlers: []exec.Handler{
			podExecHandler(borrow),
			nodeExecHandler(borrow),
		},
	}); err != nil {
		panic(err)
	}
}

func podExecHandler(borrow clients.Borrower) exec.Handler {
	return exec.Handler{
		Plugin:               pluginid.ResourceProvider,
		Resource:             "k8s:/pods",
		TTYHandler:           podSessionHandler(borrow),
		NativeCommandHandler: podNativeCommand(borrow),
		HandlesResize:        true,
		DefaultCommand:       podShellCommand(),
		TargetBuilder: sdkaction.TargetBuilder{
			Paths: []string{"$.status.containerStatuses[*]"},
			Selectors: map[string]string{
				"container":        "$.name",
				"containerID":      "$.containerID",
				"containerRestart": "$.restartCount",
			},
			LabelSelector: "container",
		},
	}
}

func nodeExecHandler(borrow clients.Borrower) exec.Handler {
	// The host opens a resource shell only with exactly the parameters declared here: `terminal` is the value of one press,
	// which `node-shell-start` answers. A Node has no targets of its own, so there is no path to build them from.
	return exec.Handler{Plugin: pluginid.ResourceProvider, Resource: "k8s:/nodes", TTYHandler: nodeSessionHandler(borrow), HandlesResize: true, DefaultCommand: []string{"/bin/bash"},
		TargetBuilder: sdkaction.TargetBuilder{Selectors: map[string]string{"terminal": ""}}}
}

func PodHandler(
	ctx *types.PluginContext,
	opts exec.SessionOptions,
	tty *os.File,
	stopCh chan error,
	resize <-chan exec.SessionResizeInput,
) error {
	return podHandlerWithProvider(defaultClientProvider, ctx, opts, tty, stopCh, resize)
}

func podHandlerWithProvider(
	provider ClientProvider,
	ctx *types.PluginContext,
	opts exec.SessionOptions,
	tty *os.File,
	stopCh chan error,
	resize <-chan exec.SessionResizeInput,
) (resultErr error) {
	streamContext, diagnostic := startExecDiagnostic(ctx, "kubernetes.pod.exec.admission")
	defer func() { diagnostic.finish(resultErr) }()
	diagnostic.stage, diagnostic.operation = "execution", "client"
	clients, err := provider(ctx)
	if err != nil {
		if refusedMoved(err) {
			return err
		}
		return remoteerr.Sanitize("load kubernetes client", err)
	}

	// The terminal runs as the identity of the kubeconfig file, so it ends when the connection stops signing in as that identity.
	if ctx.Connection != nil {
		if streamContext, _, err = pluginutils.FileIdentitySession(streamContext, ctx.Connection.ID); err != nil {
			return remoteerr.Sanitize("load kubernetes client", err)
		}
	}

	diagnostic.stage, diagnostic.operation = "admission", "validate"
	pod, namespace, err := nativeExecTarget(ctx, opts, "k8s:/pods", true)
	if err != nil {
		return err
	}
	diagnostic.pod, diagnostic.namespace = pod, namespace
	streamContext = context.WithValue(streamContext, execDiagnosticKey{}, diagnostic)
	container, ok := opts.Params["container"]
	if !ok {
		container = ""
	}

	switch opts.Params["mode"] {
	case "attach":
		diagnostic.stage, diagnostic.operation = "execution", "wait_for_container"
		if err := waitForDebugContainer(streamContext, clients.Clientset, namespace, pod, opts.Params["pod_uid"], container); err != nil {
			return err
		}
		diagnostic.operation = "attach"
		return streamPod(streamContext, clients.Clientset, clients.RestConfig, namespace, pod, container, nil, true, tty, stopCh, resize)
	case "", "exec":
	default:
		return fmt.Errorf("unsupported session mode %q", opts.Params["mode"])
	}

	diagnostic.stage, diagnostic.operation = "execution", "exec"
	return ExecCmd(
		streamContext,
		clients.Clientset,
		clients.RestConfig,
		namespace,
		pod,
		container,
		opts.Command,
		tty,
		stopCh,
		resize,
	)
}

// nativeExecTarget consumes tagged observations and an optional canonical target.
// Native exec authorization remains the selected client's Kubernetes credentials;
// neither body metadata nor reference/route strings grant access or trigger Get.
func nativeExecTarget(ctx *types.PluginContext, opts exec.SessionOptions, resourceType string, namespaced bool) (name, namespace string, err error) {
	if opts.ResourcePlugin != "" && opts.ResourcePlugin != pluginid.ResourceProvider {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "exec resource belongs to another provider")
	}
	if opts.ResourceKey != "" && opts.ResourceKey != resourceType {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "exec resource type does not match its native handler")
	}
	if opts.Route != nil && (opts.Route.Connection == "" || ctx == nil || ctx.Connection == nil || opts.Route.Connection != ctx.Connection.ID) {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "exec route does not match the selected connection")
	}
	var metadata map[string]resourcev2.Value
	if opts.ResourceData != nil {
		if opts.ResourceData.Kind != "map" {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "resource data must be a document")
		}
		if value, present := opts.ResourceData.Map["metadata"]; present {
			if value.Kind != "map" {
				return "", "", resourcev2.NewError("INVALID_REQUEST", "metadata is required")
			}
			metadata = value.Map
		}
	}
	if opts.Reference != nil {
		reference := opts.Reference
		if err := resourcev2.ValidateAddress(reference.Address); err != nil {
			return "", "", err
		}
		if opts.Route == nil {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "a canonical exec reference requires an explicit route")
		}
		if reference.Address.Provider != pluginid.ResourceProvider || reference.Address.Type != resourceType {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "exec reference does not match its native handler")
		}
		name = reference.Address.ID
		if namespaced {
			if len(reference.Address.Scope) != 1 || reference.Address.Scope[0].Dimension != "namespace" || reference.Address.Scope[0].Value == "" {
				return "", "", resourcev2.NewError("INVALID_REQUEST", "namespace is required")
			}
			namespace = reference.Address.Scope[0].Value
		} else if len(reference.Address.Scope) != 0 {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "node exec requires cluster scope")
		}
		if observed, present := metadata["name"]; present && (observed.Kind != "string" || observed.String != name) {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "resource metadata name does not match the exec reference")
		}
		if observed, present := metadata["namespace"]; present && (observed.Kind != "string" || observed.String != namespace) {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "resource metadata namespace does not match the exec reference")
		}
		if reference.Incarnation != nil {
			if *reference.Incarnation == "" {
				return "", "", resourcev2.NewError("INVALID_REQUEST", "exec incarnation must be absent or nonempty")
			}
			if observed, present := metadata["uid"]; present && (observed.Kind != "string" || observed.String != *reference.Incarnation) {
				return "", "", resourcev2.NewError("RESET_REQUIRED", "resource metadata incarnation does not match the exec reference")
			}
		}
		return name, namespace, nil
	}
	if metadata == nil {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "metadata is required")
	}
	nativeName, present := metadata["name"]
	if !present || nativeName.Kind != "string" || nativeName.String == "" {
		if namespaced {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "pod is required")
		}
		return "", "", resourcev2.NewError("INVALID_REQUEST", "node name is required")
	}
	name = nativeName.String
	if namespaced {
		value, present := metadata["namespace"]
		if !present || value.Kind != "string" || value.String == "" {
			return "", "", resourcev2.NewError("INVALID_REQUEST", "namespace is required")
		}
		namespace = value.String
	}
	return name, namespace, nil
}

// ExecCmd exec command on specific pod and wait the command's output.
func ExecCmd(
	ctx context.Context,
	client kubernetes.Interface,
	config *restclient.Config,
	namespace string,
	pod string,
	container string,
	command []string,
	tty *os.File,
	stopChan chan error,
	resize <-chan exec.SessionResizeInput,
) error {
	return streamPod(ctx, client, config, namespace, pod, container, command, false, tty, stopChan, resize)
}

func streamPod(
	ctx context.Context,
	client kubernetes.Interface,
	config *restclient.Config,
	namespace, pod, container string,
	command []string,
	attach bool,
	tty *os.File,
	stopChan chan error,
	resize <-chan exec.SessionResizeInput,
) error {
	run, err := preparePodStream(ctx, client, config, namespace, pod, container, command, attach, tty, resize)
	if err != nil {
		return err
	}
	go func() {
		notifyEnd(ctx, stopChan, endReason(ctx, run()))
	}()
	return nil
}

// identityEndedSentence is what a terminal that the connection's identity change ended says, in its output as well as in its end reason: the
// SDK prints the text of the error that a session ends with, so it is a sentence and not an encoded error.
const identityEndedSentence = "This connection now signs in with a stored credential, so this terminal ended. Open a new terminal."

// identityEndedError is the sentence, and what ended the session behind it (for errors.Is and for the class of the end).
type identityEndedError struct{ cause error }

func (identityEndedError) Error() string   { return identityEndedSentence }
func (e identityEndedError) Unwrap() error { return e.cause }

// endReason is what the host is told about a session that ended with err: err, but for a session that the plugin ended because its
// connection's identity changed (see utils.FileIdentitySession). That one ends with a reason that is not to be retried, with a fixed
// sentence: the credential that the connection signs in with is not the one the terminal was opened under, and a new terminal is.
func endReason(ctx context.Context, err error) error {
	cause := context.Cause(ctx)
	if !credentials.IdentityEnded(cause) {
		return err
	}
	return &exec.ExecError{
		Err:        identityEndedError{cause: cause},
		Title:      "Session ended",
		Message:    "This connection now signs in with a stored credential, so this terminal ended.",
		Suggestion: "Open a new terminal.",
		Retryable:  false,
	}
}

// notifyEnd tells the host that the session is over, whoever ended it: a terminal that nobody told it about would stay open, and silent.
// The host's channel holds one end; one that is already held is not waited for once the session's context has ended, which is how a
// session that the host closed has nobody to tell.
func notifyEnd(ctx context.Context, stopChan chan<- error, err error) {
	select {
	case stopChan <- err:
	default:
		select {
		case stopChan <- err:
		case <-ctx.Done():
		}
	}
}

// The caller owns the returned stream's lifetime. A resource-bound shell
// keeps its authenticated generation leased until this function finishes.
func preparePodStream(ctx context.Context, client kubernetes.Interface, config *restclient.Config, namespace, pod, container string, command []string, attach bool, tty io.ReadWriter, resize <-chan exec.SessionResizeInput) (func() error, error) {
	subresource := "exec"
	if attach {
		subresource = "attach"
	}
	req := client.CoreV1().RESTClient().Post().Resource("pods").Name(pod).Namespace(namespace).SubResource(subresource)
	if attach {
		req.VersionedParams(&v1.PodAttachOptions{Container: container, Stdin: true, Stdout: true, Stderr: true, TTY: true}, scheme.ParameterCodec)
	} else {
		req.VersionedParams(&v1.PodExecOptions{Command: command, Container: container, Stdin: true, Stdout: true, Stderr: true, TTY: true}, scheme.ParameterCodec)
	}
	executor, err := pluginutils.NewTerminalExecutor(ctx, config, req.URL())
	if err != nil {
		execBuildFailed(ctx, "executor", err)
		return nil, remoteerr.Sanitize("build exec executor", err)
	}
	return func() error {
		started := time.Now()
		var diagnostic *execDiagnostic
		if parent, ok := ctx.Value(execDiagnosticKey{}).(*execDiagnostic); ok {
			streamCtx, span := diag.Tracer().Start(ctx, "kubernetes.pod.exec.stream")
			ctx = streamCtx
			diagnostic = &execDiagnostic{ctx: parent.ctx, span: span, stage: "lifecycle", operation: subresource, pod: pod, namespace: namespace}
		}
		streamCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		log := execLoggerFromContext(ctx)
		log.Debugw(ctx, "exec stream started", "operation", subresource, "resource_namespace", namespace, "resource_id", pod)
		queue := &terminalSizeQueue{ctx: streamCtx, resize: resize}
		streamErr := executor.StreamWithContext(streamCtx, remotecommand.StreamOptions{
			Stdin: tty, Stdout: tty, Stderr: tty, Tty: true, TerminalSizeQueue: queue,
		})
		log.Debugw(ctx, "exec stream ended", append([]any{"operation", subresource, "resource_namespace", namespace,
			"resource_id", pod, "duration_ms", time.Since(started).Milliseconds()}, diag.ClassifyError(streamErr, false).LogFields()...)...)
		if diagnostic != nil {
			diagnostic.finish(streamErr)
		}
		if streamErr != nil && !attach {
			streamErr = classifyExecError(streamErr, command)
			// The one line of the log, at the level a plugin runs at by default, that says how a failed exec was classified: the title of the plugin's own table, which is fixed text. The debug line above classifies the
			// error as the transport does (a refusal of the runtime is "other"), before this table has seen it, and the runtime's text is in none of them.
			var classified *exec.ExecError
			if errors.As(streamErr, &classified) {
				log.Infow(ctx, "exec stream failed", "operation", subresource, "resource_namespace", namespace, "resource_id", pod,
					"duration_ms", time.Since(started).Milliseconds(), "error_title", classified.Title)
			}
		} else if streamErr != nil {
			streamErr = remoteerr.Sanitize("exec attach", streamErr)
		}
		return streamErr
	}, nil
}

// classifyExecError inspects a Kubernetes exec error and returns a structured
// ExecError with user-facing title, suggestion, and retry information.
func classifyExecError(err error, command []string) error {
	msg := err.Error()
	lower := strings.ToLower(msg)

	// What a person is told is missing is the program that the runtime could not start. The command of a Pod shell is a script of the plugin's, and the program that runs it is the shell.
	named := strings.Join(command, " ")
	if isPodShellCommand(command) {
		named = command[0]
	}

	type classification struct {
		pattern       string
		title         string
		suggestion    string
		retryable     bool
		retryCommands []string
	}

	classifications := []classification{
		{
			pattern:       "no such file or directory",
			title:         "Shell not found",
			suggestion:    fmt.Sprintf("The shell %q was not found in this container. It may be a distroless or minimal image.", named),
			retryable:     true,
			retryCommands: []string{"sh", "/bin/sh", "ash"},
		},
		{
			pattern:       "executable file not found",
			title:         "Shell not found",
			suggestion:    fmt.Sprintf("The executable %q is not available in this container's PATH.", named),
			retryable:     true,
			retryCommands: []string{"sh", "/bin/sh", "ash"},
		},
		{
			pattern:       "oci runtime exec failed",
			title:         "Container runtime error",
			suggestion:    "The container runtime could not execute the command. The container may be a distroless image.",
			retryable:     true,
			retryCommands: []string{"sh", "/bin/sh"},
		},
		{
			pattern:    "permission denied",
			title:      "Permission denied",
			suggestion: "You may not have permission to exec into this container. Check your RBAC rules.",
			retryable:  false,
		},
		{
			pattern:    "container not running",
			title:      "Container not running",
			suggestion: "The target container is not in a running state. It may have crashed or completed its task.",
			retryable:  false,
		},
		{
			pattern:    "cannot exec in a stopped",
			title:      "Container stopped",
			suggestion: "The container has stopped. It may have crashed or completed its task.",
			retryable:  false,
		},
		{
			pattern:    "container name must be specified",
			title:      "Container not specified",
			suggestion: "This pod has multiple containers and the container name was not provided in the exec request.",
			retryable:  false,
		},
	}

	// The original text is only matched locally; neither it nor its wrapped
	// error reaches the client.
	safe := remoteerr.Sanitize("exec session", err)
	exitMessage := ""
	var exitErr utilexec.ExitError
	if errors.As(err, &exitErr) && exitErr.Exited() {
		exitMessage = fmt.Sprintf("Command exited with status %d.", exitErr.ExitStatus())
	}

	for _, c := range classifications {
		if strings.Contains(lower, c.pattern) {
			message := c.title
			if exitMessage != "" {
				message += ". " + exitMessage
			}
			return &exec.ExecError{
				Err:           safe,
				Title:         c.title,
				Message:       message,
				Suggestion:    c.suggestion,
				Retryable:     c.retryable,
				RetryCommands: c.retryCommands,
			}
		}
	}

	// Default: generic retryable error
	message := safe.Error()
	if exitMessage != "" {
		message = exitMessage
	}
	return &exec.ExecError{
		Err:           safe,
		Title:         "Exec failed",
		Message:       message,
		Suggestion:    "The exec session failed unexpectedly.",
		Retryable:     true,
		RetryCommands: []string{"sh", "/bin/sh"},
	}
}
