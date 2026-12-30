package resource

import (
	"k8s.io/client-go/rest"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/internal/checktrace"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/sensitive"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	utilnet "k8s.io/apimachinery/pkg/util/net"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkutils "github.com/omniviewdev/plugin-sdk/pkg/utils"
	"github.com/omniviewdev/plugin-sdk/settings"
)

// lookEvery is how often a watch looks for a folder that it could not watch, or lost: that of a kubeconfig or of an AWS
// profile file that is made later, or removed and made again.
const lookEvery = 10 * time.Second

type kubeConnectionProvider struct {
	logger *zap.SugaredLogger
	// credentials is the credential broker's registry. It is nil while the broker is off, and a provider with none starts
	// every connection from its kubeconfig, as it always did.
	credentials *credentials.Registry
	// build builds the clients of a connection from its kubeconfig. It is LoadBoundedResourceClients when it is nil.
	build func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error)
	// connected is told of every connection that starts. It may be nil.
	connected ConnectedHook
	// look is how often a watch looks for a folder that it does not watch. Zero is lookEvery.
	look time.Duration
	// answerBy brings the end of a request forward, so that there is time to say why it has no answer. It is beforeTheCallerStops when it is nil.
	answerBy func(context.Context) (context.Context, context.CancelFunc)
	// stale holds a signal for the watch to read the kubeconfigs again (listStale).
	stale     chan struct{}
	staleOnce sync.Once
}

// listStale is signalled when a start finds that the list the host holds is not what the files say, which the watch may not have heard of: a file that an entry
// names can lie outside every watched folder.
func (p *kubeConnectionProvider) listStale() chan struct{} {
	p.staleOnce.Do(func() { p.stale = make(chan struct{}, 1) })
	return p.stale
}

// loadClients builds the clients of the connection from its kubeconfig.
func (p *kubeConnectionProvider) loadClients(ctx context.Context, conn *types.Connection) (*kubeauth.KubeClientBundle, error) {
	// Read ahead of the clients: a file that changes in between has them refuse to write rather than write elsewhere.
	built, guard := writeGuard(conn)
	// What a person opens is the cluster that is listed: its grants and its drafts are of that one.
	if conn.Target != "" && built != "" && built != conn.Target {
		select {
		case p.listStale() <- struct{}{}:
		default:
		}
		return nil, errClusterChanged
	}
	build := p.build
	if build == nil {
		build = LoadBoundedResourceClients
	}
	bundle, err := build(ctx, conn)
	if bundle != nil {
		bundle.GuardWrites(guard)
	}
	return bundle, err
}

// connectionLogger returns the SDK logger for connection diagnostics.
func connectionLogger() logging.Logger { return logging.Default().Named("connections") }

// kubeconfigLoadCause maps a kubeconfig load failure to a closed vocabulary; it never exposes paths.
func kubeconfigLoadCause(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "not_found"
	case errors.Is(err, fs.ErrPermission):
		return "permission"
	default:
		return "other"
	}
}

// logKubeconfigSkipped records a kubeconfig that could not be loaded. The path is never logged.
func logKubeconfigSkipped(ctx context.Context, level logging.Level, index int, err error) {
	fields := append([]any{"kubeconfig_index", index, "cause", kubeconfigLoadCause(err)}, diag.ClassifyError(err, false).LogFields()...)
	if level == logging.LevelWarn {
		connectionLogger().Warnw(ctx, "kubeconfig context skipped", fields...)
		return
	}
	connectionLogger().Debugw(ctx, "kubeconfig context skipped", fields...)
}

// CreateClient creates a new ClientSet from the connection in context.
//
// With the credential broker on, a connection that the host bound to a credential is authenticated by the token that the
// host leases to it, and by nothing of its kubeconfig's user; one that no credential is bound to is built as it always
// was. The host is told the origin of the server that the connection's clients send the token to, so that it can refuse a
// connection that was pointed at another server than the one its credential was approved for, and the clients are built from the very
// endpoint that the origin was taken from: the kubeconfig is read once for a bound start. A bound connection whose credential cannot
// be had, whose server cannot be told to the host as an origin, or whose cluster is one that a credential is not sent to (it skips
// the verification of its certificate, or is reached through a proxy), does not start.
func (p *kubeConnectionProvider) CreateClient(ctx context.Context) (*clients.ClientSet, error) {
	session, ok := resource.SessionFromContext(ctx)
	if !ok || session.Connection == nil {
		return nil, fmt.Errorf("no session/connection in context")
	}

	var generation *credentials.Generation
	buildCtx := ctx
	if p.credentials != nil {
		var err error
		endpoint, endpointErr := boundEndpointOf(session.Connection)
		server := func() (string, error) {
			if endpointErr != nil {
				return "", endpointErr
			}
			return endpoint.Server()
		}
		if generation, err = p.credentials.Open(ctx, session.Connection.ID, server); err != nil {
			return nil, err
		}
		if generation.Bound() {
			buildCtx = kubeauth.WithBoundAuth(ctx, endpoint, generation.Wrap)
		}
	}

	bundle, err := p.loadClients(buildCtx, session.Connection)
	if err != nil {
		_ = generation.Close()
		return nil, err
	}

	set := &clients.ClientSet{
		Clientset:           bundle.Clientset,
		KubeClient:          bundle.Clientset,
		DiscoveryClient:     bundle.Discovery,
		DynamicClient:       bundle.Dynamic,
		MetadataClient:      bundle.Metadata,
		RESTConfig:          bundle.RestConfig,
		HTTPClient:          bundle.HTTPClient,
		StreamingClientset:  bundle.StreamingClientset,
		StreamingHTTPClient: bundle.StreamingHTTPClient,
		WriteRefusal:        bundle.WriteRefusal,
		StartAgain:          bundle.StartAgain,
	}
	if generation != nil {
		set.Credential = generation
		if err := generation.Commit(); err != nil {
			// A newer start of the connection began while this one was building, so this one is not the connection's:
			// it is not served, and what it built is ended.
			_ = p.DestroyClient(ctx, set)
			return nil, err
		}
	}
	return set, nil
}

// DestroyClient stops and evicts every leased native informer source, and ends the generation's hold on its credential.
func (p *kubeConnectionProvider) DestroyClient(_ context.Context, client *clients.ClientSet) error {
	if client == nil {
		return nil
	}
	client.ShutdownInformers()
	if client.StreamingHTTPClient != nil {
		utilnet.CloseIdleConnectionsFor(client.StreamingHTTPClient.Transport)
	}
	if client.Credential != nil {
		return client.Credential.Close()
	}
	return nil
}

// LoadConnections loads all available kubeconfig connections. It runs when the plugin starts and
// after the settings change, and builds the inventory the same way as the refresh of a watched
// file does (see buildInventory).
func (p *kubeConnectionProvider) LoadConnections(ctx context.Context) ([]types.Connection, error) {
	session, ok := resource.SessionFromContext(ctx)
	if !ok || session.PluginConfig == nil {
		return nil, fmt.Errorf("no session in context")
	}

	kubeconfigs, err := session.PluginConfig.GetStringSlice("kubeconfigs")
	if err != nil {
		return nil, fmt.Errorf("failed to get kubeconfigs from settings: %w", err)
	}

	return buildInventory(ctx, kubeconfigs, logging.LevelWarn), nil
}

// CheckConnection validates connectivity to the cluster.
func (p *kubeConnectionProvider) CheckConnection(ctx context.Context, conn *types.Connection, client *clients.ClientSet) (types.ConnectionStatus, error) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.connection.check")
	started := time.Now()
	connectionID := ""
	if conn != nil {
		connectionID = conn.ID
	}
	result, cause, err := p.checkInTime(checktrace.WithOperation(ctx), conn, client)
	if ctx.Err() == nil {
		diag.ConnectionChecked(connectionID, result.Status)
	}
	span.SetAttributes(attribute.String("status", string(result.Status)), attribute.String("cause", cause))
	c := diag.EndSpan(span, err, false)
	fields := append([]any{"status", string(result.Status), "cause", cause,
		"duration_ms", time.Since(started).Milliseconds()}, c.LogFields()...)
	if result.Status != types.ConnectionStatusConnected && ctx.Err() == nil {
		connectionLogger().Debugw(ctx, "connection check did not succeed", "connection", connectionID)
		connectionLogger().Warnw(ctx, "connection check did not succeed", fields...)
	} else {
		connectionLogger().Debugw(ctx, "connection checked", append(fields, "connection", connectionID)...)
	}
	return result, err
}

// checkPatience is how long a check takes at most whose caller sets no limit, as that of a page does: as long as one of the host. A login that waits for a person
// would else be waited for until the request ran out of time, and read as a cluster that does not answer. Tests replace it.
var checkPatience = 10 * time.Second

func (p *kubeConnectionProvider) checkInTime(ctx context.Context, conn *types.Connection, client *clients.ClientSet) (types.ConnectionStatus, string, error) {
	own := ctx
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		own, cancel = context.WithTimeout(ctx, checkPatience)
		defer cancel()
	}
	result, cause, err := p.checkConnection(own, conn, client)
	if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		// The limit is that of the check: it was not the caller who gave up.
		result.Status, result.Error = types.ConnectionStatusTimeout, conn.Name+" does not answer."
		cause, err = "timeout", nil
	}
	return result, cause, err
}

// looksForCluster says that requests wait for the cluster and not for a login.
func looksForCluster(conn *types.Connection) bool {
	path, name, ok := contextOf(conn)
	return ok && kubeauth.LooksForCluster(path, name)
}

func loginIsMade(conn *types.Connection) types.ConnectionStatus {
	// Neither unauthorized nor silent, after which the host asks no more or speaks of the cluster: a person may be signing in, and all goes on by itself then.
	return types.ConnectionStatus{
		Connection: conn, Status: types.ConnectionStatusPending, Error: loginPending + signInAgain, Details: loggingIn, WaitsFor: types.ConnectionWaitsForLogin,
	}
}

func (p *kubeConnectionProvider) checkConnection(ctx context.Context, conn *types.Connection, client *clients.ClientSet) (types.ConnectionStatus, string, error) {
	if conn == nil {
		return types.ConnectionStatus{
			Connection: conn,
			Status:     types.ConnectionStatusError,
			Details:    "No connection was provided to check",
			Error:      "connection is required",
		}, "no_connection", nil
	}
	if client == nil {
		return types.ConnectionStatus{
			Connection: conn,
			Status:     types.ConnectionStatusError,
			Details:    "No client was provided to check the connection",
			Error:      "client is required",
		}, "no_client", nil
	}

	// A connection that the host still holds as connected, such as a saved one with a configuration of its own, leads elsewhere than its file does: it is not healthy.
	if err := client.RefuseWrite(); err != nil {
		return types.ConnectionStatus{Connection: conn, Status: types.ConnectionStatusError, Details: err.Error(), Error: err.Error()}, "cluster_changed", nil
	}

	if client.DiscoveryClient == nil {
		return types.ConnectionStatus{
			Connection: conn,
			Status:     types.ConnectionStatusError,
			Details:    "DiscoveryClient is not initialized",
			Error:      "DiscoveryClient is nil",
		}, "no_discovery_client", nil
	}
	if client.DynamicClient == nil {
		return types.ConnectionStatus{
			Connection: conn,
			Status:     types.ConnectionStatusError,
			Details:    "DynamicClient is not initialized",
			Error:      "DynamicClient is nil",
		}, "no_dynamic_client", nil
	}

	result := types.ConnectionStatus{
		Connection: conn,
		Status:     types.ConnectionStatusUnknown,
	}

	response, sent := p.ask(ctx, conn, client.RESTConfig, func(ctx context.Context) rest.Result {
		// One request: client-go would ask a server that limits requests again until the check's time was over, and the check would read as unanswered.
		return client.DiscoveryClient.RESTClient().Get().AbsPath("/apis").MaxRetries(0).Do(ctx)
	})
	if !sent {
		if looksForCluster(conn) {
			result.Status, result.Error = types.ConnectionStatusTimeout, conn.Name+" does not answer."
			return result, "timeout", nil
		}
		return loginIsMade(conn), "login_pending", nil
	}
	var decode trace.Span
	if body, _ := response.Raw(); len(body) != 0 && trace.SpanFromContext(ctx).IsRecording() {
		decode = checktrace.StartDecode(ctx)
	}
	err := response.Into(&metav1.APIGroupList{})
	if decode != nil {
		decode.End()
	}
	if err != nil {
		if ctx.Err() != nil {
			return result, "canceled", ctx.Err()
		}
		cause := "other"
		switch {
		case errors.Is(err, kubeauth.ErrLoggingIn):
			result.Status, result.Error, result.Details = types.ConnectionStatusPending, loggingIn, loggingIn
			result.WaitsFor = types.ConnectionWaitsForLogin
			return result, "logging_in", nil
		case errors.Is(err, kubeauth.ErrRedirectNotFollowed):
			result.Status, result.Error, result.Details = types.ConnectionStatusError, kubeauth.RedirectNotFollowed, kubeauth.RedirectNotFollowed
			return result, "redirect", nil
		case k8serrors.IsUnauthorized(err):
			cause = "unauthorized"
			result.Status = types.ConnectionStatusUnauthorized
			result.Error = "Unauthorized"
			result.Details = "You are not currently authorized to access this connection. Please check your credentials and try again."
		case k8serrors.IsForbidden(err):
			cause = "forbidden"
			result.Status = types.ConnectionStatusForbidden
			result.Error = "Forbidden"
			result.Details = "You are forbidden from accessing this connection. Please check your permissions and try again."
		case strings.Contains(err.Error(), "getting credentials: exec: executable aws failed with exit code 255"):
			cause = "aws_exec_failed"
			result.Status = types.ConnectionStatusUnauthorized
			result.Error = "Unauthorized"
			result.Details = "You are not currently authorized to access this connection. Please check your AWS credentials and try again."
		case strings.Contains(err.Error(), "executable aws-iam-authenticator failed with exit code 1"):
			cause = "aws_iam_authenticator_failed"
			result.Status = types.ConnectionStatusUnauthorized
			result.Error = "Unauthorized"
			result.Details = "You are not currently authorized to access this connection. Please check your AWS credentials and try again."
		case strings.Contains(err.Error(), "no such host"):
			cause = "no_such_host"
			result.Status = types.ConnectionStatusError
			result.Error = "Error"
			result.Details = "The host was not found. Please check the host and try again."
		case strings.Contains(err.Error(), "connection refused"):
			cause = "connection_refused"
			result.Status = types.ConnectionStatusError
			result.Error = "Connection Refused"
			result.Details = "The connection was refused. Please check the host and try again."
		case strings.Contains(err.Error(), "certificate signed by unknown authority"):
			cause = "unknown_authority"
			result.Status = types.ConnectionStatusError
			result.Error = "Unknown Authority"
			result.Details = "The certificate for this connection was signed by an unknown authority. Please check the certificate and try again."
		case strings.Contains(err.Error(), "certificate has expired"):
			cause = "certificate_expired"
			result.Status = types.ConnectionStatusUnauthorized
			result.Error = "Certificate Expired"
			result.Details = "The certificate for this connection has expired. Please check/refresh the certificate and try again."
		default:
			result.Status = types.ConnectionStatusError
			result.Error = "Error"
			result.Details = fmt.Sprintf("Error checking connection: %v", err)
		}
		// The host words a cluster as silent by TIMEOUT and UNAVAILABLE alone: no answer, or a refused or broken connection. Whatever else failed keeps its own words.
		var answered k8serrors.APIStatus
		failure, transport := diag.ClassifyTransport(err)
		switch {
		case result.Status == types.ConnectionStatusForbidden || result.Status == types.ConnectionStatusNotFound:
		case diag.LoginFailed(err):
			result.Status, result.Error, result.Details = types.ConnectionStatusUnauthorized, signInAgain, "Login failed"
		case transport && failure.Class == diag.ClassCertificate: // a status has no word for it, and it may be another server than the one that was trusted
			result.Status = types.ConnectionStatusError
			return result, cause, &resource.ResourceOperationError{Code: failure.Code, Message: sentenceOf(failure), Err: err}
		case result.Status == types.ConnectionStatusUnauthorized:
		case errors.As(err, &answered):
			code := answered.Status().Code
			result.Error = fmt.Sprintf("The server answered with status %d.", code)
			// A server that cannot serve now is not one that says something of the cluster: what was read of it stays.
			if code == http.StatusTooManyRequests || code >= http.StatusInternalServerError {
				result.Status = types.ConnectionStatusUnavailable
			}
		default:
			if _, network := networkFailure(err); !network {
				break
			}
			if failure.Code == "TIMEOUT" { // a window that learns of it by this check shows these words
				result.Status, result.Error = types.ConnectionStatusTimeout, conn.Name+" does not answer."
				break
			}
			result.Status = types.ConnectionStatusUnavailable
			if result.Error == "Error" {
				result.Error = sentenceOf(failure)
			}
		}
		return result, cause, nil
	}

	if err := ctx.Err(); err != nil {
		return result, "canceled", err
	}

	result.Status = types.ConnectionStatusConnected
	result.Details = "Connection is valid"
	return result, "connected", nil
}

// GetNamespaces returns the available namespaces for the connection.
func (p *kubeConnectionProvider) GetNamespaces(ctx context.Context, client *clients.ClientSet) ([]string, error) {
	if client == nil || client.KubeClient == nil {
		return nil, fmt.Errorf("client is required")
	}

	namespaces := []string{}
	continuation, bytes := "", 2
	for {
		page, err := client.KubeClient.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: resource.MaxPageRecords, Continue: continuation})
		if err != nil {
			return nil, fmt.Errorf("failed to list namespaces: %w", err)
		}
		for _, namespace := range page.Items {
			bytes += len(namespace.Name) + 3
			if len(namespaces) >= resource.MaxValueNodes || bytes > resource.MaxDocumentBytes {
				return nil, resource.NewError("RESOURCE_LIMIT", "Namespace discovery exceeds the finite output policy")
			}
			sensitive.Namespace(namespace.Name)
			namespaces = append(namespaces, namespace.Name)
		}
		continuation = page.Continue
		if continuation == "" {
			return namespaces, ctx.Err()
		}
	}
}

// WatchConnections watches kubeconfig files for changes. The watched set follows the kubeconfigs setting: a path
// that is added is watched from then on, and one that is removed is not. Re-running discovery after the setting
// changes is the job of the setting's connection discovery effect (see main.go), not of this watch.
func (p *kubeConnectionProvider) WatchConnections(ctx context.Context) (<-chan []types.Connection, error) {
	session, ok := resource.SessionFromContext(ctx)
	if !ok || session.PluginConfig == nil {
		return nil, fmt.Errorf("no session in context")
	}

	// Subscribed before the setting is read: a change that lands during the set-up is signalled, and handled once the
	// watch runs, so the watched set never stays on a stale value.
	configChanged := make(chan struct{}, 1)
	cancelSubscription := session.PluginConfig.Subscribe(settings.Keys("kubeconfigs"), func(context.Context, settings.ChangeSet) {
		select {
		case configChanged <- struct{}{}:
		default:
		}
	})

	kubeconfigs, err := session.PluginConfig.GetStringSlice("kubeconfigs")
	if err != nil {
		cancelSubscription()
		return nil, fmt.Errorf("failed to get kubeconfigs from settings: %w", err)
	}

	w, err := fsnotify.NewWatcher()
	if err != nil {
		cancelSubscription()
		return nil, fmt.Errorf("failed to create fsnotify watcher: %w", err)
	}

	out := make(chan []types.Connection, 1)

	type watchSet struct {
		mu    sync.Mutex
		paths []string
		// files and dirs are what is watched, each with what stood there when it was: nil for a file that was not there.
		files map[string]fs.FileInfo
		dirs  map[string]fs.FileInfo
		// refused are the folders that could not be watched, which is warned of once.
		refused map[string]struct{}
	}
	ws := &watchSet{
		paths:   kubeconfigs,
		files:   make(map[string]fs.FileInfo),
		dirs:    make(map[string]fs.FileInfo),
		refused: make(map[string]struct{}),
	}

	configured := func() []string {
		ws.mu.Lock()
		defer ws.mu.Unlock()
		return slices.Clone(ws.paths)
	}

	// What a connection says of its sign-in is read from these too.
	profiles := awsProfileFiles()

	addWatch := func(path string) {
		ws.mu.Lock()
		defer ws.mu.Unlock()

		expandedPath, _ := sdkutils.ExpandTilde(path)

		dir := filepath.Dir(expandedPath)
		if _, ok := ws.dirs[dir]; !ok {
			// Read ahead of the watch: a folder that is replaced in between is then taken for another at the next look.
			there, _ := os.Stat(dir)
			if err := w.Add(dir); err != nil {
				// A folder that is not there yet is looked for (look), and is no fault to warn of.
				if _, warned := ws.refused[dir]; !warned && !errors.Is(err, fs.ErrNotExist) {
					ws.refused[dir] = struct{}{}
					connectionLogger().Warnw(ctx, "kubeconfig watch add failed", append([]any{"target", "dir", "cause", kubeconfigLoadCause(err)}, diag.ClassifyError(err, false).LogFields()...)...)
				}
				return
			}
			ws.dirs[dir] = there
			delete(ws.refused, dir)
		}

		if ws.files[expandedPath] == nil {
			there, err := os.Stat(expandedPath)
			if err == nil {
				err = w.Add(expandedPath)
			}
			switch {
			case err == nil:
				ws.files[expandedPath] = there
			case errors.Is(err, fs.ErrNotExist):
				// It may come where the folder watch does not see it, as the target of a link does: it is looked for.
				ws.files[expandedPath] = nil
			default:
				// the directory watch still reports changes to this file.
				delete(ws.files, expandedPath)
				connectionLogger().Debugw(ctx, "kubeconfig watch add failed", append([]any{"target", "file", "cause", kubeconfigLoadCause(err)}, diag.ClassifyError(err, false).LogFields()...)...)
			}
		}
	}

	// watchProfiles watches the profile files. A path that is there and is no regular file (AWS_CONFIG_FILE=/dev/null, which
	// switches the file off) says nothing of a sign-in.
	watchProfiles := func() {
		for _, path := range profiles {
			if info, err := os.Stat(path); err == nil && !info.Mode().IsRegular() {
				continue
			}
			addWatch(path)
		}
	}

	// look watches what is to be watched and is not: a folder that was not there, or what was removed, renamed or replaced,
	// a folder or a file. It says whether what the files say may have changed unseen: something watched is gone or another,
	// or a folder is watched that was not.
	look := func() bool {
		held := w.WatchList()
		ws.mu.Lock()
		replaced := false
		for _, set := range []map[string]fs.FileInfo{ws.dirs, ws.files} {
			for path, watched := range set {
				replaced = replaced || !stillWatched(path, watched, held)
			}
		}
		if replaced {
			// A watch stays on what stood there, and fsnotify keeps what it had open of it under the same names: a new
			// watcher has neither.
			if fresh, err := fsnotify.NewWatcher(); err != nil {
				connectionLogger().Warnw(ctx, "kubeconfig watcher error", diag.ClassifyError(err, false).LogFields()...)
				replaced = false
			} else {
				_ = w.Close()
				w = fresh
				clear(ws.dirs)
				clear(ws.files)
			}
		}
		before := len(ws.dirs)
		ws.mu.Unlock()
		unwatched := func(path string) bool {
			expanded, _ := sdkutils.ExpandTilde(path)
			ws.mu.Lock()
			defer ws.mu.Unlock()
			_, watched := ws.dirs[filepath.Dir(expanded)]
			return !watched
		}
		for _, path := range configured() {
			if unwatched(path) {
				addWatch(path)
			}
		}
		if slices.ContainsFunc(profiles, unwatched) {
			watchProfiles()
		}
		ws.mu.Lock()
		defer ws.mu.Unlock()
		return replaced || len(ws.dirs) > before
	}

	// followSetting makes the watched set the configured set: new paths are watched, paths no longer configured are not.
	followSetting := func(paths []string) {
		wantFiles := make(map[string]struct{}, len(paths))
		wantDirs := make(map[string]struct{}, len(paths))
		watched := append(slices.Clone(paths), profiles...)
		for _, path := range watched {
			expanded, _ := sdkutils.ExpandTilde(path)
			wantFiles[expanded] = struct{}{}
			wantDirs[filepath.Dir(expanded)] = struct{}{}
		}
		ws.mu.Lock()
		ws.paths = slices.Clone(paths)
		for file := range ws.files {
			if _, keep := wantFiles[file]; !keep {
				_ = w.Remove(file)
				delete(ws.files, file)
			}
		}
		for dir := range ws.dirs {
			if _, keep := wantDirs[dir]; !keep {
				_ = w.Remove(dir)
				delete(ws.dirs, dir)
			}
		}
		ws.mu.Unlock()
		for _, path := range paths {
			addWatch(path)
		}
		watchProfiles()
	}

	for _, p := range kubeconfigs {
		addWatch(p)
	}

	watchProfiles()
	looks := time.NewTicker(cmp.Or(p.look, lookEvery))

	pushRefresh := func() {
		conns, err := p.loadConnectionsFromPaths(configured())
		if err != nil {
			connectionLogger().Warnw(ctx, "connection refresh failed", diag.ClassifyError(err, false).LogFields()...)
			return
		}
		select {
		case out <- conns:
		default:
			select {
			case <-out:
			default:
			}
			select {
			case out <- conns:
			default:
			}
		}
	}

	pushRefresh()

	const debounce = 250 * time.Millisecond
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		<-timer.C
	}

	stale := p.listStale()

	go func() {
		defer func() {
			cancelSubscription()
			_ = w.Close()
			looks.Stop()
			close(out)
		}()

		trigger := func() {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(debounce)
		}

		for {
			select {
			case <-ctx.Done():
				return

			case <-stale:
				pushRefresh()

			case <-looks.C:
				if look() {
					trigger()
				}

			case <-configChanged:
				paths, err := session.PluginConfig.GetStringSlice("kubeconfigs")
				if err != nil {
					connectionLogger().Warnw(ctx, "kubeconfigs setting unreadable; keeping the watched files", diag.ClassifyError(err, false).LogFields()...)
					continue
				}
				followSetting(paths)
				// The snapshot of the new set goes out now, so a host that does not run the connection discovery
				// effect rediscovers from what this watch sends all the same.
				pushRefresh()

			case ev := <-w.Events:
				ofKubeconfig := false
				for _, p := range configured() {
					ep, _ := sdkutils.ExpandTilde(p)
					if filepath.Dir(ep) == filepath.Dir(ev.Name) || ep == ev.Name {
						ofKubeconfig = true
						addWatch(p)
					}
				}
				// A folder that is watched for a profile file alone may be a busy one, and every trigger starts the wait
				// again: only the file counts there.
				ofProfiles := slices.ContainsFunc(profiles, func(path string) bool { return filepath.Dir(path) == filepath.Dir(ev.Name) })
				if !ofKubeconfig && ofProfiles && !slices.Contains(profiles, ev.Name) {
					continue
				}
				if ev.Op&(fsnotify.Write|fsnotify.Create|fsnotify.Remove|fsnotify.Rename|fsnotify.Chmod) != 0 {
					trigger()
				}

			case err := <-w.Errors:
				// fsnotify errors are filesystem-level; log only the classification.
				connectionLogger().Warnw(ctx, "kubeconfig watcher error", diag.ClassifyError(err, false).LogFields()...)

			case <-timer.C:
				pushRefresh()
			}
		}
	}()

	return out, nil
}

// stillWatched says that what was watched at path stands there still, under a watch of the list held. A nil watched is of
// a file that was not there, and holds while it is not.
func stillWatched(path string, watched fs.FileInfo, held []string) bool {
	now, err := os.Stat(path)
	if watched == nil {
		return err != nil
	}
	// Neither the list nor the file says it alone: on macOS the list keeps the name of a link, whatever the link leads to
	// by now, and a file that is made again may get the number of the removed one, whose watch has ended.
	if err != nil || !os.SameFile(watched, now) {
		return false
	}
	// The list may have it under another name only: on Linux what two names lead to has one watch.
	return slices.Contains(held, path) || slices.ContainsFunc(held, func(name string) bool {
		other, err := os.Stat(name)
		return err == nil && os.SameFile(now, other)
	})
}

// RefreshClient re-reads the kubeconfig and replaces all client components in-place.
func (p *kubeConnectionProvider) RefreshClient(ctx context.Context, client *clients.ClientSet) error {
	if client == nil {
		return fmt.Errorf("nil client passed to RefreshClient")
	}
	session, ok := resource.SessionFromContext(ctx)
	if !ok || session.Connection == nil {
		return fmt.Errorf("no session/connection in context")
	}

	if client.Credential != nil && client.Credential.Bound() {
		// The clients it would build run as the identity of the kubeconfig, which is not the one this connection is bound to.
		return resource.NewError("UNSUPPORTED", "A connection that signs in with a stored credential is refreshed by starting it again.")
	}

	fresh, err := p.loadClients(ctx, session.Connection)
	if err != nil {
		return fmt.Errorf("failed to refresh client: %w", err)
	}

	// Stop old native sources before replacing clients.
	client.ShutdownInformers()

	client.Clientset = fresh.Clientset
	client.KubeClient = fresh.Clientset
	client.DiscoveryClient = fresh.Discovery
	client.WriteRefusal = fresh.WriteRefusal
	client.DynamicClient = fresh.Dynamic
	client.MetadataClient = fresh.Metadata
	client.RESTConfig = fresh.RestConfig
	client.HTTPClient = fresh.HTTPClient
	client.ResetInformerLifecycle()
	return nil
}

// ResolveScope makes the configured namespace selection explicit. Failed
// discovery and an empty selection never widen acquisition to all namespaces.
func (p *kubeConnectionProvider) ResolveScope(ctx context.Context, client *clients.ClientSet) (resource.QueryScope, error) {
	session, ok := resource.SessionFromContext(ctx)
	if !ok || session.Connection == nil {
		return nil, resource.NewError("INVALID_REQUEST", "An explicit connection is required for namespace scope")
	}
	mode, _ := session.Connection.Data["watchScopeMode"].(string)
	switch mode {
	case "", "all":
		return resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}}, nil
	case "explicit":
		values := extractStringSlice(session.Connection.Data, "watchPartitions")
		if values == nil {
			values = []string{}
		}
		return resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &values}}, nil
	case "auto":
		values, err := p.discoverAccessibleNamespaces(ctx, client)
		if err != nil {
			return nil, err
		}
		if values == nil {
			values = []string{}
		}
		return resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &values}}, nil
	default:
		return nil, resource.NewError("INVALID_REQUEST", "Unknown Kubernetes namespace scope mode")
	}
}

// discoverAccessibleNamespaces lists namespaces the current user can access.
func (p *kubeConnectionProvider) discoverAccessibleNamespaces(ctx context.Context, client *clients.ClientSet) ([]string, error) {
	namespaces, err := p.GetNamespaces(ctx, client)
	if err != nil {
		return nil, err
	}
	sort.Strings(namespaces)
	return namespaces, nil
}

// extractStringSlice extracts a []string from a map[string]any value.
// Handles both []string and []any (JSON-decoded) representations.
func extractStringSlice(data map[string]any, key string) []string {
	val, ok := data[key]
	if !ok {
		return nil
	}

	switch v := val.(type) {
	case []string:
		return v
	case []any:
		result := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok {
				result = append(result, s)
			}
		}
		return result
	default:
		return nil
	}
}

// loadConnectionsFromPaths loads connections from a set of kubeconfig paths (no session needed).
func (p *kubeConnectionProvider) loadConnectionsFromPaths(kubeconfigs []string) ([]types.Connection, error) {
	// refreshes run on every file event; a missing file, or a repeated one, would warn repeatedly.
	return buildInventory(context.Background(), kubeconfigs, logging.LevelDebug), nil
}
