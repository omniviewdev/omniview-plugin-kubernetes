package exec

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"slices"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/sensitive"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// Native planning deliberately has its own interface seam: the streaming bundle
// contains a concrete clientset, while authoritative target tests use fake clients.
type nativeClientProvider func(*types.PluginContext) (kubernetes.Interface, *rest.Config, error)

func podNativeCommand(borrow clients.Borrower) func(*types.PluginContext, exec.SessionOptions) (*exec.NativeCommand, error) {
	return func(ctx *types.PluginContext, opts exec.SessionOptions) (*exec.NativeCommand, error) {
		// The command names the kubeconfig and the context, which a terminal reads as they are when it runs.
		if ctx != nil && ctx.Connection != nil {
			if err := borrow.RefuseMoved(ctx.Context, ctx.Connection.ID); err != nil {
				return nil, err
			}
		}
		command, err := podNativeCommandWithProvider(func(bound *types.PluginContext) (kubernetes.Interface, *rest.Config, error) {
			bundle, err := defaultClientProvider(bound)
			if err != nil {
				return nil, nil, err
			}
			return bundle.Clientset, bundle.RestConfig, nil
		}, ctx, opts)
		// The command was made from the file as it was read just now: the connection is asked once more.
		if err == nil && ctx != nil && ctx.Connection != nil {
			if err := borrow.RefuseMoved(ctx.Context, ctx.Connection.ID); err != nil {
				return nil, err
			}
		}
		return command, err
	}
}

func podNativeCommandWithProvider(provider nativeClientProvider, ctx *types.PluginContext, opts exec.SessionOptions) (result *exec.NativeCommand, resultErr error) {
	traceContext, diagnostic := startExecDiagnostic(ctx, "kubernetes.pod.exec.native")
	var diagnosticErr error
	defer func() {
		if diagnosticErr != nil {
			diagnostic.finish(diagnosticErr)
		} else {
			diagnostic.finish(resultErr)
		}
	}()
	if err := exec.ValidateNativeCommandOptions(opts); err != nil {
		return nil, err
	}
	if ctx == nil || ctx.Context == nil || ctx.Connection == nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Native exec requires the selected connection.")
	}
	podName, namespace, err := nativeExecTarget(ctx, opts, "k8s:/pods", true)
	if err != nil {
		return nil, err
	}
	diagnostic.pod, diagnostic.namespace = podName, namespace
	if opts.Params["mode"] != "" && opts.Params["mode"] != "exec" {
		return nil, resourcev2.NewError("UNSUPPORTED", "Native terminals support ordinary Pod exec only, not attach or debug sessions.")
	}
	if opts.Reference.Incarnation == nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Native Pod exec requires an explicit Pod UID.")
	}
	uid := *opts.Reference.Incarnation
	if supplied := opts.Params["pod_uid"]; supplied != "" && supplied != uid {
		return nil, resourcev2.NewError("RESET_REQUIRED", "Pod UID does not match the native exec target.")
	}
	container := opts.Params["container"]
	if container == "" {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Native Pod exec requires an explicit container.")
	}

	// The plan hands kubectl the kubeconfig file, so the command runs as the identity that file names.
	if err = pluginutils.RequireFileIdentity(ctx.Connection); err != nil {
		return nil, err
	}

	diagnostic.stage, diagnostic.operation = "execution", "kubeconfig"
	path, kubeContext, expected, err := nativeKubeconfig(ctx.Connection)
	if err != nil {
		return nil, err
	}
	diagnostic.operation = "client"
	client, active, err := provider(ctx)
	if err != nil || client == nil || active == nil {
		diagnosticErr = err
		reason := "client_nil"
		if err != nil {
			reason = "client_provider_error"
		}
		execLogger(ctx).Warnw(ctx.Context, "native exec client unavailable",
			append([]any{"cause", reason}, diag.ClassifyError(err, false).LogFields()...)...)
		return nil, resourcev2.NewError("UNAVAILABLE", "The selected Kubernetes client is unavailable for native exec.")
	}
	if !nativeAuthMatches(active, expected) {
		execLogger(ctx).Debugw(ctx.Context, "native exec rejected", "cause", "auth_mismatch")
		return nil, resourcev2.NewError("UNSUPPORTED", "Native exec requires bounded local-file credential authentication matching the selected kubeconfig; credential helpers and in-memory authentication are unsupported.")
	}
	diagnostic.operation = "verify_pod"
	pod, err := client.CoreV1().Pods(namespace).Get(traceContext, podName, metav1.GetOptions{})
	if err != nil {
		diagnosticErr = err
		switch {
		case apierrors.IsNotFound(err):
			return nil, resourcev2.NewError("RESET_REQUIRED", "The selected Pod no longer exists.")
		case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err):
			return nil, resourcev2.NewError("FORBIDDEN", "Kubernetes denied native exec target verification.")
		default:
			return nil, resourcev2.NewError("UNAVAILABLE", "The selected Pod could not be verified for native exec.")
		}
	}
	diagnostic.stage, diagnostic.operation = "admission", "validate_pod"
	if pod.Name != podName || pod.Namespace != namespace || string(pod.UID) != uid || pod.DeletionTimestamp != nil {
		return nil, resourcev2.NewError("RESET_REQUIRED", "The selected Pod was deleted, replaced, or changed identity.")
	}
	found := false
	for _, candidate := range pod.Spec.Containers {
		if candidate.Name == container {
			found = true
			break
		}
	}
	if !found {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The selected container is not an ordinary container in this Pod.")
	}

	diagnostic.stage, diagnostic.operation = "execution", "plan"
	command := opts.Command
	if len(command) == 0 || slices.Equal(command, podShellCommand()) {
		// The native terminal is outside the host, which would not read the report of the shell.
		candidates, err := shellCandidates(opts.Labels)
		if err != nil {
			return nil, err
		}
		command = podShellArgv(candidates, false)
	}
	args := make([]string, 0, 14+len(command))
	args = append(args, "--kubeconfig", path, "--context", kubeContext, "--namespace", namespace,
		"exec", podName, "--container", container, "--stdin")
	if opts.TTY {
		args = append(args, "--tty")
	}
	args = append(args, "--")
	args = append(args, command...)
	plan := &exec.NativeCommand{Executable: "kubectl", Args: args}
	if err := exec.ValidateNativeCommand(plan); err != nil {
		return nil, err
	}
	execLogger(ctx).Debugw(ctx.Context, "native exec planned", "resource_namespace", namespace, "resource_id", podName, "tty", opts.TTY)
	return plan, nil
}

// Only the existing local file reference leaves the plugin. Never flatten a
// kubeconfig, copy credentials into flags/environment, or invoke an auth helper.
//
// It returns the path of the kubeconfig, and the name of the context that the data of the
// connection names (connid.DataKeyContext), which is what kubectl is told to select. The ID of
// a connection is derived and is not the name of a context.
func nativeKubeconfig(connection *types.Connection) (string, string, *rest.Config, error) {
	// cause is a closed vocabulary; kubeconfig paths and contents are never logged.
	unsupported := func(cause string) (string, string, *rest.Config, error) {
		logging.Default().Debugw(context.Background(), "native exec kubeconfig unsupported", "cause", cause, "connection", connection.ID)
		return "", "", nil, resourcev2.NewError("UNSUPPORTED", "Native exec requires a reusable local kubeconfig and its selected context.")
	}
	value, ok := connection.GetDataKey("kubeconfig")
	path, valid := value.(string)
	if !ok || !valid || path == "" {
		return unsupported("no_kubeconfig_reference")
	}
	kubeContext, err := connid.ContextFromData(connection.Data)
	if err != nil {
		return unsupported("no_kubeconfig_context")
	}
	path, err = utils.ExpandTilde(path)
	if err != nil {
		return unsupported("path_expand_failed")
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return unsupported("path_abs_failed")
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return unsupported("kubeconfig_not_regular_file")
	}
	loader := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		&clientcmd.ClientConfigLoadingRules{ExplicitPath: path},
		&clientcmd.ConfigOverrides{CurrentContext: kubeContext},
	)
	raw, err := loader.RawConfig()
	if err != nil {
		return unsupported("kubeconfig_load_failed")
	}
	selected := raw.Contexts[kubeContext]
	if selected == nil || selected.Cluster == "" || raw.Clusters[selected.Cluster] == nil || raw.Clusters[selected.Cluster].Server == "" {
		return unsupported("context_incomplete")
	}
	for key, actual := range map[string]string{"cluster": selected.Cluster, "user": selected.AuthInfo} {
		if observed, present := connection.GetDataKey(key); present && observed != actual {
			return unsupported("connection_data_mismatch")
		}
	}
	if auth := raw.AuthInfos[selected.AuthInfo]; auth != nil {
		// client-go credential helpers can outlive the request context. Keep
		// native planning bounded without starting or exporting helper auth.
		if auth.Exec != nil {
			logging.Default().Debugw(context.Background(), "native exec kubeconfig unsupported", "cause", "exec_credential_helper", "connection", connection.ID)
			return "", "", nil, resourcev2.NewError("UNSUPPORTED", "Native exec requires bounded local-file credential authentication; exec credential helpers are unsupported.")
		}
		if auth.AuthProvider != nil {
			return unsupported("auth_provider")
		}
	} else {
		return unsupported("auth_info_missing")
	}
	sensitive.Server(raw.Clusters[selected.Cluster].Server)
	config, err := loader.ClientConfig()
	if err != nil {
		return unsupported("client_config_failed")
	}
	return path, kubeContext, config, nil
}

func nativeAuthMatches(active, expected *rest.Config) bool {
	// Opaque callbacks and custom transports cannot be represented by a file
	// reference. Reject them instead of exporting credentials or guessing.
	if active.Transport != nil || active.WrapTransport != nil || active.Dial != nil || active.Proxy != nil ||
		active.ExecProvider != nil || active.AuthProvider != nil ||
		expected.Transport != nil || expected.WrapTransport != nil || expected.Dial != nil || expected.Proxy != nil ||
		expected.ExecProvider != nil || expected.AuthProvider != nil {
		return false
	}
	return active.Host == expected.Host && active.APIPath == expected.APIPath &&
		active.Username == expected.Username && active.Password == expected.Password &&
		active.BearerToken == expected.BearerToken && active.BearerTokenFile == expected.BearerTokenFile &&
		reflect.DeepEqual(active.TLSClientConfig, expected.TLSClientConfig) &&
		reflect.DeepEqual(active.Impersonate, expected.Impersonate)
}
