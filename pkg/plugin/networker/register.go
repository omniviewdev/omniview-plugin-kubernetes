package networker

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/portforward"

	"github.com/omniview/kubernetes/pkg/diag"
	resourceclients "github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/loopback"
	"github.com/omniview/kubernetes/pkg/utils/remoteerr"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
)

// localListenAddress is the host a forward states as its LocalHost. It listens on every loopback address that this name
// means (`listenAddresses`) and on nothing else. client-go does not expose its listeners, so what was asked for is what there
// is to state.
const localListenAddress = "localhost"

// forwarders are the forwarders of each type that offers one. A forward is built from the kubeconfig as it is when it is opened, so each asks the connection
// first.
func forwarders(borrow resourceclients.Borrower) map[string]networker.ResourceForwarder {
	guarded := func(next networker.ResourceForwarder) networker.ResourceForwarder {
		return networker.ResourceForwarderFunc(func(ctx context.Context, pctx *types.PluginContext, opts networker.ResourcePortForwardHandlerOpts) (*networker.ForwarderResult, error) {
			if pctx != nil && pctx.Connection != nil {
				if err := borrow.RefuseMoved(ctx, pctx.Connection.ID); err != nil {
					return nil, err
				}
			}
			return next.ForwardResource(ctx, pctx, opts)
		})
	}
	// The file is read again to build the clients of a forward, so the connection is asked once more when they are built.
	built := func(ctx context.Context, pctx *types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		bundle, err := utils.KubeClientsFromContext(pctx)
		if err != nil || pctx.Connection == nil {
			return bundle, err
		}
		if err := borrow.RefuseMoved(ctx, pctx.Connection.ID); err != nil {
			return nil, err
		}
		return bundle, nil
	}
	wf := guarded(&WorkloadResourceForwarder{built})
	return map[string]networker.ResourceForwarder{
		"k8s:/pods":                   guarded(&PodResourceForwarder{built}),
		"k8s:/services":               wf,
		"k8s:/replicationcontrollers": wf,
		"k8s:apps/deployments":        wf,
		"k8s:apps/replicasets":        wf,
		"k8s:apps/statefulsets":       wf,
		"k8s:apps/daemonsets":         wf,
		"k8s:batch/jobs":              wf,
	}
}

func Register(plugin *sdk.Plugin, borrow resourceclients.Borrower) {

	// Register the capabilities
	if err := networker.RegisterPlugin(plugin, networker.PluginOpts{
		ResourceForwarders: forwarders(borrow),
	}); err != nil {
		panic(err)
	}
}

// PodResourceForwarder implements networker.ResourceForwarder for Kubernetes pods.
type PodResourceForwarder struct{ build bundles }

// bundles builds the clients of a forward from the kubeconfig. The zero value only builds them.
type bundles func(context.Context, *types.PluginContext) (*kubeauth.KubeClientBundle, error)

func (b bundles) of(ctx context.Context, pctx *types.PluginContext) (*kubeauth.KubeClientBundle, error) {
	if b == nil {
		return utils.KubeClientsFromContext(pctx)
	}
	return b(ctx, pctx)
}

func (f *PodResourceForwarder) ForwardResource(
	ctx context.Context,
	pctx *types.PluginContext,
	opts networker.ResourcePortForwardHandlerOpts,
) (result *networker.ForwarderResult, resultErr error) {
	log := loggerFromCtx(pctx)
	span := startForwardSetupSpan(ctx, "pod", opts.Resource.ResourceKey)
	defer func() {
		class := diag.EndSpan(span, resultErr, false)
		if resultErr != nil {
			log.Warnw(ctx, "pod port-forward: setup failed", class.LogFields()...)
		}
		resultErr = refused("pod port-forward setup", resultErr)
	}()

	log.Info(ctx, "pod port-forward: starting",
		logging.String("resource_key", opts.Resource.ResourceKey),
		logging.String("resource_id", opts.Resource.ResourceID),
		logging.Int("local_port", int(opts.Options.LocalPort)),
		logging.Int("remote_port", int(opts.Options.RemotePort)),
	)

	clients, err := f.build.of(ctx, pctx)
	if err != nil {
		log.Errorw(ctx, "pod port-forward: failed to get kube clients", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}

	if opts.Resource.ResourceKey != "k8s:/pods" {
		return nil, resourcev2.NewError("INVALID_REQUEST", "pod port-forward requires k8s:/pods")
	}
	name, namespace, err := nativeForwardTarget(pctx, opts.Resource, "k8s:/pods")
	if err != nil {
		return nil, err
	}
	log.Info(ctx, "pod port-forward: resolved target",
		logging.String("pod", name),
		logging.String("namespace", namespace),
	)

	path := fmt.Sprintf("/api/v1/namespaces/%s/pods/%s/portforward", namespace, name)
	regexURLScheme := regexp.MustCompile(`(?i)^https?://`)
	hostIP := regexURLScheme.ReplaceAllString(clients.RestConfig.Host, "")

	log.Debug(ctx, "pod port-forward: dialing API server",
		logging.String("host", hostIP),
		logging.String("path", path),
	)

	// The forward runs as the identity of the kubeconfig file, so it ends, and stops listening, when the connection stops signing in as that identity.
	session, _, err := utils.FileIdentitySession(ctx, pctx.Connection.ID)
	if err != nil {
		log.Errorw(ctx, "pod port-forward: not admitted", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	ctx = session

	stopCh := make(chan struct{}, 1)
	readyCh := make(chan struct{}, 1)
	errCh := make(chan error, 1)
	out, errOut := newLineCountWriter(), newLineCountWriter()

	fw, err := utils.NewPortForwarder(
		ctx,
		clients.RestConfig,
		&url.URL{Scheme: "https", Path: path, Host: hostIP},
		listenAddresses(loopback.ListenOnce),
		[]string{fmt.Sprintf("%d:%d", opts.Options.LocalPort, opts.Options.RemotePort)},
		stopCh,
		readyCh,
		out,
		errOut,
	)
	if err != nil {
		log.Errorw(ctx, "pod port-forward: failed to create portforward", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}

	// start the forwarder
	go func() {
		started := time.Now()
		log.Info(ctx, "pod port-forward: ForwardPorts starting")
		diag.PortForward("started")
		err := whilePodLives(ctx, log, lifeOf(clients, pctx.Connection, namespace, name, out.used), func(tunnel context.Context) error {
			// stop when the parent context is cancelled, or the pod is gone
			defer context.AfterFunc(tunnel, func() {
				log.Info(ctx, "pod port-forward: stopping tunnel",
					logging.String("reason", forwardStopReason(tunnel)),
				)
				close(stopCh)
			})()
			return safeCall(ctx, log, "pod port-forward", fw.ForwardPorts)
		})
		class := diag.ClassifyError(err, false)
		fields := append([]any{
			"duration_ms", time.Since(started).Milliseconds(),
			"stdout_lines", out.Lines(),
			"stderr_lines", errOut.Lines(),
		}, class.LogFields()...)
		if err != nil {
			diag.PortForward("failed")
			log.Debugw(ctx, "pod port-forward: ForwardPorts returned error", "resource_id", name, "resource_namespace", namespace)
			log.Errorw(ctx, "pod port-forward: ForwardPorts returned error", fields...)
			raw := err
			if !errors.As(err, new(*podGoneError)) {
				err = remoteerr.Sanitize("port-forward tunnel", err)
			}
			errCh <- ended(err, raw)
		} else {
			diag.PortForward("ended")
			log.Infow(ctx, "pod port-forward: ForwardPorts exited cleanly", append(fields, "resource_id", name, "resource_namespace", namespace)...)
		}
		close(errCh)
	}()

	return &networker.ForwarderResult{
		LocalHost: localListenAddress,
		Ready:     readyCh,
		ErrCh:     errCh,
	}, nil
}

// WorkloadResourceForwarder implements networker.ResourceForwarder for
// non-Pod workload types (Service, Deployment, StatefulSet, etc.).
// It resolves the workload to a backing pod via label selectors and
// auto-reconnects when the connection to the pod is lost.
type WorkloadResourceForwarder struct{ build bundles }

func (f *WorkloadResourceForwarder) ForwardResource(
	ctx context.Context,
	pctx *types.PluginContext,
	opts networker.ResourcePortForwardHandlerOpts,
) (result *networker.ForwarderResult, resultErr error) {
	log := loggerFromCtx(pctx)
	span := startForwardSetupSpan(ctx, "workload", opts.Resource.ResourceKey)
	defer func() {
		class := diag.EndSpan(span, resultErr, false)
		if resultErr != nil {
			log.Warnw(ctx, "workload port-forward: setup failed", class.LogFields()...)
		}
		resultErr = refused("workload port-forward setup", resultErr)
	}()

	log.Info(ctx, "workload port-forward: starting",
		logging.String("resource_key", opts.Resource.ResourceKey),
		logging.String("resource_id", opts.Resource.ResourceID),
		logging.Int("local_port", int(opts.Options.LocalPort)),
		logging.Int("remote_port", int(opts.Options.RemotePort)),
	)

	clients, err := f.build.of(ctx, pctx)
	if err != nil {
		log.Errorw(ctx, "workload port-forward: failed to get kube clients", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}

	name, namespace, err := nativeForwardTarget(pctx, opts.Resource, opts.Resource.ResourceKey)
	if err != nil {
		return nil, err
	}
	resourceKey := opts.Resource.ResourceKey
	selector, err := extractPodSelector(resourceKey, opts.Resource.ResourceData)
	if err != nil {
		log.Debugw(ctx, "workload port-forward: failed to extract pod selector", "resource_key", resourceKey)
		log.Errorw(ctx, "workload port-forward: failed to extract pod selector", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	log.Info(ctx, "workload port-forward: extracted selector",
		logging.Any("selector", selector),
	)

	// For Services, resolve the target port through spec.ports[].targetPort. A named one is a number only on a pod, so it waits for the pod.
	target := targetOf(resourceKey, opts.Resource.ResourceData, opts.Options.RemotePort)
	if target.name != "" {
		log.Info(ctx, "workload port-forward: service targetPort is named",
			logging.Int("service_port", int(opts.Options.RemotePort)),
			logging.String("target_port", target.name),
		)
	} else if target.number != opts.Options.RemotePort {
		log.Info(ctx, "workload port-forward: resolved service targetPort",
			logging.Int("service_port", int(opts.Options.RemotePort)),
			logging.Int("target_port", int(target.number)),
		)
	}

	// Resolve the initial backing pod.
	owner := workloadOf(clients.Dynamic, resourceKey, namespace, name, selector, opts.Options.RemotePort, opts.Resource.ResourceData)
	podName, err := resolveBackingPod(ctx, clients.Clientset, namespace, selector)
	if errors.Is(err, errNoRunningPod) {
		// What the host kept can be old. The workload as it is now may have a pod, or says why it has none: it is scaled to 0, or gone.
		again, now := owner.pod(ctx, clients.Clientset, namespace)
		if errors.As(now, new(forwardEnd)) || errors.Is(now, errNoRunningPod) {
			now = fmt.Errorf("%w: %w", now, err)
		}
		podName, target, err = again, owner.target, now
	}
	if err != nil {
		log.Debugw(ctx, "workload port-forward: failed to resolve backing pod", "resource_namespace", namespace)
		log.Errorw(ctx, "workload port-forward: failed to resolve backing pod", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	log.Info(ctx, "workload port-forward: resolved backing pod",
		logging.String("pod", podName),
		logging.String("namespace", namespace),
	)

	// A named port the pod does not declare ends the setup here, as it does kubectl, and does not leave a forward that never opens.
	if _, err := resolvePodPort(ctx, clients.Clientset, namespace, podName, target); err != nil {
		log.Debugw(ctx, "workload port-forward: failed to resolve target port on backing pod", "pod", podName)
		log.Errorw(ctx, "workload port-forward: failed to resolve target port on backing pod",
			append([]any{"target_port", target.name}, diag.ClassifyError(err, false).LogFields()...)...)
		return nil, err
	}

	// The forward runs as the identity of the kubeconfig file, so it ends, and stops listening, when the connection stops signing in as that identity.
	session, _, err := utils.FileIdentitySession(ctx, pctx.Connection.ID)
	if err != nil {
		log.Errorw(ctx, "workload port-forward: not admitted", diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	ctx = session

	loop := workloadLoop(log, pctx.Connection, resourceKey, namespace,
		func(ctx context.Context) (string, error) {
			var podName string
			err := logins.pass(ctx, pctx.Connection.ID, time.Now, func() (err error) {
				podName, err = owner.pod(ctx, clients.Clientset, namespace)
				return err
			})
			return podName, err
		},
		func(ctx context.Context, podName string, ready chan struct{}) error {
			remotePort, err := reconnectPort(ctx, clients.Clientset, namespace, podName, owner.target)
			if err != nil {
				log.Debugw(ctx, "workload port-forward: failed to resolve target port on backing pod", "pod", podName)
				log.Errorw(ctx, "workload port-forward: failed to resolve target port on backing pod",
					append([]any{"target_port", owner.target.name}, diag.ClassifyError(err, false).LogFields()...)...)
				return err
			}
			return f.forwardToPod(ctx, log, clients, pctx.Connection, namespace, podName, opts.Options.LocalPort, remotePort, ready)
		})
	loop.reach = func(ctx context.Context) bool { return kubeauth.Reachable(ctx, clients.RestConfig) }
	loop.signsIn = kubeauth.RunsLoginCommand(clients.RestConfig)
	// The pod was found, so the login works.
	logins.worked(pctx.Connection.ID)
	return loop.start(ctx, podName), nil
}

// reconnectPort is resolvePodPort for a tunnel the reconnect loop opens: the loop found podName a moment ago, so any failed read of
// that pod (gone by now, a timeout, a throttled call) is a lost connection to try again, and not an end to the forward. So is a pod
// without the named port: in the middle of a rollout the next one may have it.
func reconnectPort(ctx context.Context, clientset kubernetes.Interface, namespace, podName string, target containerPort) (int32, error) {
	if target.name == "" {
		return target.number, nil
	}
	pod, err := clientset.CoreV1().Pods(namespace).Get(ctx, podName, metav1.GetOptions{})
	if err != nil {
		return 0, fmt.Errorf("read pod %s: %w: %w", podName, err, portforward.ErrLostConnectionToPod)
	}
	port, err := portOnPod(pod, target)
	if err != nil {
		return 0, fmt.Errorf("%w: %w: %w", errPortNotOnPod, err, portforward.ErrLostConnectionToPod)
	}
	return port, nil
}

// workloadLoop is the reconnect loop of a workload forward: every search for the backing pod and every tunnel it opens first asks
// whether the connection may still run as the identity of the kubeconfig file.
func workloadLoop(
	log logging.Logger,
	connection *types.Connection,
	resourceKey, namespace string,
	resolve func(ctx context.Context) (string, error),
	forward func(ctx context.Context, podName string, ready chan struct{}) error,
) *reconnectLoop {
	loop := newReconnectLoop(log, resourceKey, namespace)
	loop.resolve = gatedResolve(connection, resolve)
	loop.forward = gated(connection, forward)
	return loop
}

// gated is forward, but each tunnel that the reconnect loop opens first asks whether the connection may still run as the
// identity of the kubeconfig file (utils.RequireFileIdentity): the clients were built from the file when the forward was set up,
// and every tunnel after the first is a new use of them, which the connection may no longer be admitted to.
func gated(connection *types.Connection, forward func(ctx context.Context, podName string, ready chan struct{}) error) func(ctx context.Context, podName string, ready chan struct{}) error {
	return func(ctx context.Context, podName string, ready chan struct{}) error {
		if err := utils.RequireFileIdentity(connection); err != nil {
			return err
		}
		return forward(ctx, podName, ready)
	}
}

// gatedResolve is resolve, but each call of the reconnect loop first asks whether the connection may still run as the identity of the
// kubeconfig file: the pod list that finds the backing pod again is a request that authenticates as the file.
func gatedResolve(connection *types.Connection, resolve func(ctx context.Context) (string, error)) func(ctx context.Context) (string, error) {
	return func(ctx context.Context) (string, error) {
		if err := utils.RequireFileIdentity(connection); err != nil {
			return "", err
		}
		return resolve(ctx)
	}
}

// forwardToPod establishes an SPDY port-forward tunnel to a specific pod and
// blocks until the tunnel closes. Returns nil on clean shutdown, or the error
// from ForwardPorts.
func (f *WorkloadResourceForwarder) forwardToPod(
	ctx context.Context,
	log logging.Logger,
	clients *kubeauth.KubeClientBundle,
	connection *types.Connection,
	namespace, podName string,
	localPort, remotePort int32,
	readyCh chan struct{},
) error {
	path := fmt.Sprintf("/api/v1/namespaces/%s/pods/%s/portforward", namespace, podName)
	regexURLScheme := regexp.MustCompile(`(?i)^https?://`)
	hostIP := regexURLScheme.ReplaceAllString(clients.RestConfig.Host, "")

	log.Debug(ctx, "forwardToPod: dialing API server",
		logging.String("host", hostIP),
		logging.String("path", path),
		logging.String("pod", podName),
	)

	stopCh := make(chan struct{}, 1)
	out, errOut := newLineCountWriter(), newLineCountWriter()

	fw, err := utils.NewPortForwarder(
		ctx,
		clients.RestConfig,
		&url.URL{Scheme: "https", Path: path, Host: hostIP},
		listenAddresses(loopback.ListenOnce),
		[]string{fmt.Sprintf("%d:%d", localPort, remotePort)},
		stopCh,
		readyCh,
		out,
		errOut,
	)
	if err != nil {
		log.Errorw(ctx, "forwardToPod: failed to create portforward", diag.ClassifyError(err, false).LogFields()...)
		return err
	}

	log.Info(ctx, "forwardToPod: ForwardPorts starting",
		logging.String("pod", podName),
		logging.Int("local_port", int(localPort)),
		logging.Int("remote_port", int(remotePort)),
	)

	started := time.Now()
	diag.PortForward("started")
	fwErr := whilePodLives(ctx, log, lifeOf(clients, connection, namespace, podName, out.used), func(tunnel context.Context) error {
		// Stop when the parent context is cancelled, or the pod is gone.
		defer context.AfterFunc(tunnel, func() {
			log.Info(ctx, "forwardToPod: stopping tunnel",
				logging.String("pod", podName),
				logging.String("reason", forwardStopReason(tunnel)),
			)
			close(stopCh)
		})()
		return fw.ForwardPorts()
	})
	if fwErr != nil {
		diag.PortForward("failed")
	} else {
		diag.PortForward("ended")
	}

	// Tunnel output can carry remote data; only line counts are logged.
	stdoutLines, stderrLines := out.Lines(), errOut.Lines()
	if stderrLines > 0 {
		log.Debugw(ctx, "forwardToPod: stderr", "resource_id", podName)
		log.Warnw(ctx, "forwardToPod: stderr", "stdout_lines", stdoutLines, "stderr_lines", stderrLines)
	} else if stdoutLines > 0 {
		log.Debugw(ctx, "forwardToPod: stdout", "resource_id", podName, "stdout_lines", stdoutLines)
	}

	fields := append([]any{
		"duration_ms", time.Since(started).Milliseconds(),
	}, diag.ClassifyError(fwErr, false).LogFields()...)
	if fwErr != nil {
		log.Debugw(ctx, "forwardToPod: ForwardPorts returned error", "resource_id", podName)
		log.Errorw(ctx, "forwardToPod: ForwardPorts returned error", fields...)
	} else {
		log.Infow(ctx, "forwardToPod: ForwardPorts exited cleanly", append(fields, "resource_id", podName)...)
	}

	return fwErr
}

// startForwardSetupSpan starts the span covering port-forward setup only; the
// tunnel itself outlives it and is described by logs.
func startForwardSetupSpan(ctx context.Context, kind, resourceKey string) trace.Span {
	_, span := diag.Tracer().Start(ctx, "kubernetes.portforward.session.open", trace.WithAttributes(
		diag.KindClassOfType(resourceKey),
		attribute.String("forward.kind", kind),
	))
	return span
}

// forwardStopReason maps the context end into a closed vocabulary.
func forwardStopReason(ctx context.Context) string {
	cause := context.Cause(ctx)
	if cause == nil {
		return "context_canceled"
	}
	if errors.As(cause, new(*podGoneError)) {
		return "pod_gone"
	}
	switch class := diag.ClassifyError(cause, false); class.Class {
	case "canceled", "deadline_exceeded":
		return class.Class
	default:
		return "cancel_cause"
	}
}

// loggerFromCtx returns the logger from the plugin context, or a nop logger.
func loggerFromCtx(pctx *types.PluginContext) logging.Logger {
	if pctx != nil && pctx.Logger != nil {
		return pctx.Logger.Named("networker.kubernetes")
	}
	return logging.NewNop()
}

func nativeForwardTarget(ctx *types.PluginContext, target networker.PortForwardResourceConnection, resourceType string) (string, string, error) {
	if target.PluginID != "" && target.PluginID != "kubernetes" {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "port-forward resource belongs to another provider")
	}
	if target.ConnectionID != "" && (ctx == nil || ctx.Connection == nil || target.ConnectionID != ctx.Connection.ID) {
		return "", "", resourcev2.NewError("INVALID_REQUEST", "port-forward connection does not match the selected connection")
	}
	return utils.NativeResourceTarget(ctx, target.ResourceData, target.Reference, target.Route, resourceType, true)
}
