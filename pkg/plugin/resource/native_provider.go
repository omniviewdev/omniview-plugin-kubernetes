package resource

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/internal/checktrace"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmcharts"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
)

const nativeRepresentationVersion = "kubernetes.object.v1"

type nativeCatalogSnapshot struct {
	catalog           resourcev2.Catalog
	admitted          *resourcev2.Catalog // SDK projection of this snapshot, protected by kubernetesProvider.mu
	bindings          map[string]nativeType
	registrations     map[string]resourcev2.Registration[clients.ClientSet]
	helmActions       map[string][]sdkaction.Descriptor
	identityHint      *resourcev2.NativeAuthorityHint
	watchScope        resourcev2.QueryScope
	generation        *nativeCatalogGeneration
	rbacTargets       rbacTargetCatalog
	environmentFacts  []resourcev2.EnvironmentIdentity
	release           nativeRelease
	serving           nativeServing
	schemas           *nativeSchemaState
	discoveryRevision string
	nextRefresh       time.Time
	refreshError      error
	// unavailable names the API group versions discovery could not read. It is
	// not part of the catalog: their kinds are not support until one is read,
	// unless the catalog knew them before (mergeNativeDiscovery).
	unavailable []nativeUnavailable
	// discovery is what the catalog was built from, kept for the next refresh to
	// merge into when a group version does not answer.
	discovery nativeDiscovery
	// kinds resolves the kinds of this catalog for derived links: controlling
	// owners and the members of Helm releases.
	kinds *facts.Kinds
}

type nativeCatalogLoad struct {
	client *clients.ClientSet
	cancel context.CancelFunc
}

type nativeCatalogGeneration struct {
	client   *clients.ClientSet
	metadata nativeCatalogMetadata // protected by kubernetesProvider.mu

	reviewsOnce sync.Once
	reviews     chan struct{} // one slot for each review reading the connection's RBAC

	// hints is what the connection's definition watch read (native_printer_columns.go).
	hints nativeCRDHints
	// removed says the registration watches read a deletion that no catalog read has begun for.
	removed atomic.Bool
	// removalRead is when a deletion last began a catalog read, protected by kubernetesProvider.mu.
	removalRead time.Time
}

// admitReview waits for one of the connection's workloadRBACMaxReviews slots and returns what gives it back. A caller that is cancelled while it waits gives up and reads nothing.
func (g *nativeCatalogGeneration) admitReview(ctx context.Context) (func(), error) {
	g.reviewsOnce.Do(func() { g.reviews = make(chan struct{}, workloadRBACMaxReviews) })
	select {
	case g.reviews <- struct{}{}:
		return func() { <-g.reviews }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type kubernetesProvider struct {
	*resourcev2.Controller[clients.ClientSet]
	connections      *kubeConnectionProvider
	mu               sync.RWMutex
	catalogs         map[string]*nativeCatalogSnapshot
	catalogLoads     map[string]*nativeCatalogLoad
	catalogRefreshes map[string]*nativeCatalogRefresh
	catalogHeals     map[string]*nativeCatalogHeal
	schemaBudget     nativeSchemaBudget
	helpers          map[string]any
	relationships    map[string][]resourcev2.RelationshipDescriptor
	keys             map[string][]link.KeyField
	helmTypes        []resourcev2.ResourceType
	helmDefinitions  map[string]resourcev2.ResourceDefinition
	helmAncillary    *helm.HelmAncillary
	helmCharts       *helmcharts.Module
	helmClients      helmClients
	catalogChanges   catalogChanges
	logger           *zap.SugaredLogger
}

// providerOption adjusts what newKubernetesProvider builds.
type providerOption func(*kubeConnectionProvider)

// withCredentials turns the credential broker on for the provider's connections, when the registry says it is on. A
// provider without it starts every connection from its kubeconfig, as it did before the broker.
func withCredentials(registry *credentials.Registry) providerOption {
	return func(connections *kubeConnectionProvider) {
		if registry.Enabled() {
			connections.credentials = registry
		}
	}
}

// ConnectedHook is told of a connection that has started. It returns at once.
type ConnectedHook func(context.Context, types.Connection, *clients.ClientSet)

// withConnected tells hook of every connection that starts.
func withConnected(hook ConnectedHook) providerOption {
	return func(connections *kubeConnectionProvider) { connections.connected = hook }
}

func newKubernetesProvider(logger *zap.SugaredLogger, retireMetrics func(string), options ...providerOption) (*kubernetesProvider, error) {
	if retireMetrics == nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Native metric connection retirement is required")
	}
	connections := &kubeConnectionProvider{logger: logger}
	for _, option := range options {
		option(connections)
	}
	relationships := resourcers.RelationshipTable()
	provider := &kubernetesProvider{
		connections:     connections,
		catalogs:        make(map[string]*nativeCatalogSnapshot),
		helpers:         nativeSpecializedHelpers(logger),
		relationships:   relationships,
		keys:            resourcers.KeyTable(),
		helmTypes:       helmResourceTypes(),
		helmDefinitions: helmResourceDefinitions(),
		logger:          logger,
	}
	provider.helmAncillary = helm.NewHelmAncillary(logger)
	provider.helmCharts = helmcharts.New(chartRegistries, helmsources.OpenStore)
	helm.ListVersions(provider.helmCharts.ListVersions)
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		DynamicSources:          true,
		DynamicStreamingActions: true,
		DynamicActionRevision:   true,
		// Every listed connection carries its context's name, the ID it had before (formerIDs).
		ConnectionFormerIDs: true,
		Catalog:             provider.catalog,
		Registrations:       append(provider.helmRegistrations(), auditRegistration()),
		ResolveRegistration: provider.registration,
		ConnectionActions:   &editorConnectionActions,
		PluginActions:       provider.pluginActions(),
		ErrorClassifier:     &kubeErrorClassifier{},
		ConnectionMetadata:  provider.connectionMetadataFacts,
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: provider.connections.LoadConnections,
			CreateClient: func(ctx context.Context, _ types.Connection) (*clients.ClientSet, error) {
				return provider.connections.CreateClient(ctx)
			},
			DestroyClient:   provider.connections.DestroyClient,
			CheckConnection: provider.checkConnection,
			OnStart:         labelConnectStart(provider.startConnection),
			OnStop: func(_ context.Context, connection types.Connection, client *clients.ClientSet) error {
				diag.ConnectionRetired(connection.ID)
				if provider.retireNativeCatalog(connection.ID, client) {
					retireMetrics(connection.ID)
				}
				return nil
			},
		},
	})
	if err != nil {
		return nil, err
	}
	provider.Controller = controller
	return provider, nil
}

// StartConnection starts a connection, or joins one that runs. The SDK makes no clients for the second and tells the plugin nothing of it, so a login that was
// refused would stay refused: a host that does not stop the connection first has no other word for a person's Sign in.
func (p *kubernetesProvider) StartConnection(ctx context.Context, id string) (types.ConnectionStatus, error) {
	var refused error
	// A connection that does not run is started below, with a login of its own.
	if status, err := p.GetConnectionStatus(ctx, id); err != nil || status.Status != types.ConnectionStatusConnected {
		return p.Controller.StartConnection(ctx, id)
	}
	_ = p.WithClient(ctx, resourcev2.AccessRoute{Connection: id}, func(ctx context.Context, client *clients.ClientSet) error {
		if client.StartAgain != nil {
			refused = client.StartAgain(ctx)
		}
		return nil
	})
	if refused != nil {
		return types.ConnectionStatus{}, refused
	}
	return p.Controller.StartConnection(ctx, id)
}

// contextOf is the kubeconfig of a connection and the context in it.
func contextOf(connection *types.Connection) (path, name string, ok bool) {
	if path, ok = connection.Data["kubeconfig"].(string); !ok {
		return "", "", false
	}
	name, err := kubeauth.ConnectionContext(connection.Data)
	return path, name, err == nil
}

// GetConnectionStatus also says that a start waits for its login: the host asks it while the start runs, and a person has to find who opened the browser.
func (p *kubernetesProvider) GetConnectionStatus(ctx context.Context, id string) (types.ConnectionStatus, error) {
	return stateWithLogin(func() (types.ConnectionStatus, error) { return p.Controller.GetConnectionStatus(ctx, id) }, func(connection *types.Connection) bool {
		path, name, ok := contextOf(connection)
		return ok && kubeauth.MakesLogin(path, name)
	})
}

// stateWithLogin decides by the state that is read last: a start can end while it is asked whether its login program runs.
func stateWithLogin(read func() (types.ConnectionStatus, error), makesLogin func(*types.Connection) bool) (types.ConnectionStatus, error) {
	status, err := read()
	if err != nil || status.Status != types.ConnectionStatusPending || status.Connection == nil || !makesLogin(status.Connection) {
		return status, err
	}
	status, err = read()
	if err == nil && status.Status == types.ConnectionStatusPending {
		status.WaitsFor = types.ConnectionWaitsForLogin
	}
	return status, err
}

// StopConnection also ends the login program that the connection waits for: its person gave up on it.
func (p *kubernetesProvider) StopConnection(ctx context.Context, id string) (types.Connection, error) {
	if connection, err := p.GetConnection(ctx, id); err == nil {
		if path, name, ok := contextOf(&connection); ok {
			kubeauth.EndLogin(path, name)
		}
	}
	return p.Controller.StopConnection(ctx, id)
}

func (p *kubernetesProvider) startConnection(ctx context.Context, connection types.Connection, client *clients.ClientSet) error {
	if err := p.startNativeConnectionCatalogWatch(ctx, connection, client); err != nil {
		return err
	}
	if p.connections.connected != nil {
		p.connections.connected(ctx, connection, client)
	}
	return nil
}

func nativeSpecializedHelpers(logger *zap.SugaredLogger) map[string]any {
	return map[string]any{
		"k8s:/nodes":            resourcers.NewNodeResourcer(logger),
		"k8s:/pods":             resourcers.NewPodResourcer(logger),
		"k8s:apps/deployments":  resourcers.NewDeploymentResourcer(logger),
		"k8s:apps/daemonsets":   resourcers.NewDaemonSetResourcer(logger),
		"k8s:apps/statefulsets": resourcers.NewStatefulSetResourcer(logger),
		"k8s:batch/cronjobs":    resourcers.NewCronJobResourcer(logger),
	}
}

func (p *kubernetesProvider) startNativeConnection(ctx context.Context, connection types.Connection, client *clients.ClientSet) error {
	timeout, err := resourcev2.ConnectionAcquisitionTimeout(ctx)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	load := &nativeCatalogLoad{client: client, cancel: cancel}
	p.mu.Lock()
	if p.catalogLoads == nil {
		p.catalogLoads = make(map[string]*nativeCatalogLoad)
	}
	previousLoad, previousSnapshot := p.catalogLoads[connection.ID], p.catalogs[connection.ID]
	p.catalogLoads[connection.ID] = load
	delete(p.catalogs, connection.ID)
	delete(p.catalogRefreshes, connection.ID)
	p.stopCatalogHealLocked(connection.ID)
	p.mu.Unlock()
	if previousLoad != nil {
		previousLoad.cancel()
	}
	if previousSnapshot != nil {
		previousSnapshot.retireFacts()
		p.retireNativeSchemas(previousSnapshot.schemas)
	}
	defer func() {
		cancel()
		p.mu.Lock()
		if p.catalogLoads[connection.ID] == load {
			delete(p.catalogLoads, connection.ID)
		}
		p.mu.Unlock()
	}()
	snapshot, _, err := p.acquireNativeCatalog(ctx, connection.ID, client, nil, false)
	if err != nil {
		return err
	}
	p.mu.Lock()
	if p.catalogLoads[connection.ID] != load || ctx.Err() != nil {
		p.mu.Unlock()
		return resourcev2.NewError("RESET_REQUIRED", "Native connection catalog acquisition was retired")
	}
	snapshot.nextRefresh = time.Now().Add(nativeCatalogRefreshInterval)
	snapshot.schemas = newNativeSchemaState(ctx)
	p.catalogs[connection.ID] = snapshot
	p.followCatalogHealLocked(ctx, connection.ID, snapshot)
	p.mu.Unlock()
	return nil
}

func (p *kubernetesProvider) retireNativeCatalog(connectionID string, client *clients.ClientSet) bool {
	p.mu.Lock()
	load, snapshot := p.catalogLoads[connectionID], p.catalogs[connectionID]
	// The SDK can destroy a late startup after a new client has started.
	if (load != nil && load.client != client) || (snapshot != nil && snapshot.generation.client != client) {
		p.mu.Unlock()
		return false
	}
	delete(p.catalogLoads, connectionID)
	delete(p.catalogs, connectionID)
	delete(p.catalogRefreshes, connectionID)
	p.stopCatalogHealLocked(connectionID)
	p.mu.Unlock()
	if load != nil {
		load.cancel()
	}
	if snapshot != nil {
		snapshot.retireFacts()
		p.retireNativeSchemas(snapshot.schemas)
	}
	return true
}

// retireFacts drops what the facts of the catalog's kinds remembered of the connection's objects: the connection stopped, or is starting again. Nothing is shared with another connection, whose catalog made its own.
func (s *nativeCatalogSnapshot) retireFacts() {
	for _, binding := range s.bindings {
		binding.Facts.Retire()
	}
}

// nativeNameDimension selects the objects of a read by name, within the namespaces it covers. It is a query dimension of every native kind and never an identity
// dimension: an object is identified by its namespace and its id. No object has an empty name, so none is admitted.
var nativeNameDimension = resourcev2.Dimension{Name: "name", AllowEmpty: false}

// nativeServedScope is the scope every operation of a native kind is declared over: the namespaces a connection reads, for a kind that has them, and any name.
func nativeServedScope(namespaced bool, namespaces resourcev2.QueryScope) resourcev2.QueryScope {
	scope := resourcev2.QueryScope{}
	if namespaced {
		scope = append(scope, namespaces...)
	}
	return append(scope, resourcev2.ScopeConstraint{Dimension: nativeNameDimension.Name, Match: resourcev2.ScopeAny})
}

func (p *kubernetesProvider) snapshot(route resourcev2.AccessRoute) (*nativeCatalogSnapshot, error) {
	if route.Connection == "" {
		return nil, resourcev2.NewError("INVALID_REQUEST", "An explicit connection is required")
	}
	p.mu.RLock()
	snapshot := p.catalogs[route.Connection]
	p.mu.RUnlock()
	if snapshot == nil {
		return nil, resourcev2.NewError("UNAVAILABLE", "Connection catalog is not available")
	}
	return snapshot, nil
}

// nativeKinds returns the kinds of a connection's current catalog, or nil
// before its first discovery.
func (p *kubernetesProvider) nativeKinds(connection string) *facts.Kinds {
	p.mu.RLock()
	snapshot := p.catalogs[connection]
	p.mu.RUnlock()
	if snapshot == nil {
		return nil
	}
	return snapshot.kinds
}

// Catalog serves the SDK's validated, capability-filtered catalog, including
// its client-generation revision. The transport checks this revision before
// and after every relationship call. Reprojecting every type for each check
// would make reading declarations quadratic in the size of the catalog.
//
// Registrations and declarations are immutable for a snapshot. Refreshes and
// reconnects install new snapshots; every read still takes a live SDK lease.
func (p *kubernetesProvider) Catalog(ctx context.Context, request resourcev2.CatalogRequest) (resourcev2.Catalog, error) {
	catalog, err := p.ImmutableCatalog(ctx, request)
	if err != nil {
		return resourcev2.Catalog{}, err
	}
	return *catalog, nil
}

// ImmutableCatalog returns the SDK projection owned by the live native snapshot.
func (p *kubernetesProvider) ImmutableCatalog(ctx context.Context, request resourcev2.CatalogRequest) (*resourcev2.Catalog, error) {
	if request.Refresh {
		catalog, err := p.Controller.Catalog(ctx, request)
		return &catalog, err
	}
	started := time.Now()
	var admitted *resourcev2.Catalog
	var cached bool
	err := p.WithClient(ctx, request.Route, func(ctx context.Context, _ *clients.ClientSet) error {
		p.mu.RLock()
		snapshot := p.catalogs[request.Route.Connection]
		if snapshot != nil {
			admitted = snapshot.admitted
		}
		p.mu.RUnlock()
		if snapshot == nil {
			return resourcev2.NewError("UNAVAILABLE", "Connection catalog is not available")
		}
		if admitted != nil {
			cached = true
			return nil
		}

		var projected resourcev2.Catalog
		var err error
		telemetry.Phase(ctx, telemetry.PhaseList, func(ctx context.Context) {
			projected, err = p.Controller.Catalog(ctx, request)
		})
		p.mu.Lock()
		defer p.mu.Unlock()
		// A refresh can replace the registrations while the SDK reads them.
		// Never publish a projection assembled from two snapshots.
		if p.catalogs[request.Route.Connection] != snapshot {
			return resourcev2.NewError("RESET_REQUIRED", "The connection catalog changed during validation.")
		}
		if err != nil {
			return err
		}
		admitted = &projected
		snapshot.admitted = admitted
		return nil
	})
	diag.CatalogRead(time.Since(started), cached, err)
	if err != nil {
		return nil, err
	}
	return admitted, nil
}

func (p *kubernetesProvider) catalog(ctx context.Context, request resourcev2.CatalogRequest) (catalog resourcev2.Catalog, err error) {
	err = p.WithClient(ctx, request.Route, func(ctx context.Context, client *clients.ClientSet) error {
		if request.Refresh && client != nil && client.DiscoveryClient != nil {
			if err := p.refreshNativeCatalog(ctx, request.Route.Connection, client); err != nil {
				return err
			}
		}
		snapshot, err := p.snapshot(request.Route)
		if err != nil {
			return err
		}
		catalog = snapshot.catalog
		return nil
	})
	return catalog, err
}

func (p *kubernetesProvider) registration(_ context.Context, route resourcev2.AccessRoute, token string) (resourcev2.Registration[clients.ClientSet], error) {
	registration := resourcev2.Registration[clients.ClientSet]{Type: token, Connection: route.Connection}
	// Static Helm registrations use their own native operations.
	for _, descriptor := range p.helmTypes {
		if descriptor.Type == token {
			return registration, nil
		}
	}
	if token == auditType {
		return registration, nil
	}
	snapshot, err := p.snapshot(route)
	if err != nil {
		return registration, err
	}
	registration, ok := snapshot.registrations[token]
	if !ok {
		return registration, resourcev2.NewError("NOT_FOUND", "Resource type is not present in this connection catalog")
	}
	return registration, nil
}

func (p *kubernetesProvider) nativeRegistration(route resourcev2.AccessRoute, binding nativeType) resourcev2.Registration[clients.ClientSet] {
	token := binding.Descriptor.Type
	registration := resourcev2.Registration[clients.ClientSet]{Type: token, Connection: route.Connection, Actions: binding.Actions}
	representation := binding.Descriptor.Representations[0]
	if verbSliceContains(binding.API.Verbs, "get") {
		registration.Get = func(ctx context.Context, client *clients.ClientSet, request resourcev2.GetRequest) (resourcev2.Record, error) {
			served, representation, err := nativeRepresentation(binding, request.Representation, "get")
			if err != nil {
				return resourcev2.Record{}, err
			}
			return NativeGet(ctx, binding.Facts, client.DynamicClient, served.GVR, served.API.Namespaced, request, representation)
		}
	}
	if verbSliceContains(binding.API.Verbs, "list") {
		registration.Enumerate = func(ctx context.Context, client *clients.ClientSet, request resourcev2.EnumerateRequest) (resourcev2.SourcePage, error) {
			served, representation, err := nativeRepresentation(binding, request.Target.Representation, "list")
			if err != nil {
				return resourcev2.SourcePage{}, err
			}
			return nativeEnumerateCounted(ctx, binding.Facts, client, binding.GVR, served, representation, request)
		}
		registration.NativeQuery = func(ctx context.Context, client *clients.ClientSet, request resourcev2.NativeQueryRequest) (resourcev2.SourcePage, error) {
			served, representation, err := nativeRepresentation(binding, request.Target.Representation, "list")
			if err != nil {
				return resourcev2.SourcePage{}, err
			}
			return NativeQuery(ctx, binding.Facts, client.DynamicClient, served.GVR, served.API.Namespaced, request, representation)
		}
	}
	if verbSliceContains(binding.API.Verbs, "create") || verbSliceContains(binding.API.Verbs, "update") || verbSliceContains(binding.API.Verbs, "delete") {
		kept := nativeKeptMembers(binding)
		mutate := func(ctx context.Context, client *clients.ClientSet, request resourcev2.MutationRequest) (resourcev2.Record, error) {
			if err := checkPatchOfKeptMembers(kept, request.Patch); err != nil {
				return resourcev2.Record{}, err
			}
			ctx = context.WithValue(ctx, deletesKey{}, &client.Deletes)
			return NativeMutate(ctx, binding.Facts, client.DynamicClient, binding.GVR, binding.API.Kind, binding.API.Namespaced, binding.API.Verbs, request, representation, kept...)
		}
		// The SDK picks the handler by what the request asks and admits it by what the capability declares
		// (assembleNativeCatalog); NativeMutate reads the same request.
		registration.Mutate, registration.MutateDryRun, registration.MutatePatch = mutate, mutate, mutate
	}
	registration.Action = func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		if delegated, ok := ctx.Value(actionAdmissionKey{}).(*bool); ok {
			*delegated = true
		}
		if err := checkRevisionIsHeld(binding.Actions, request); err != nil {
			return resourcev2.Value{}, err
		}
		if request.Action == rbacPermissionsAction {
			return p.rbacPermissionsAction(ctx, client, binding, request)
		}
		if kustomize.IsAction(request.Action) {
			return p.kustomizeAction(ctx, client, request)
		}
		if request.Action == namespaceSummaryAction {
			return p.namespaceSummaryAction(ctx, client, binding, request)
		}
		if request.Action == namespaceLimitsAction {
			return p.namespaceLimitsAction(ctx, client, binding, request)
		}
		if request.Action == workloadRBACAction {
			return p.workloadRBACAction(ctx, client, binding, request)
		}
		if strings.HasPrefix(request.Action, "kubernetes.") {
			return editorAction(ctx, client, binding, request)
		}
		if helper, ok := p.helpers[token].(nativeActionHelper); ok {
			return helper.ExecuteAction(ctx, client, request)
		}
		return resourcev2.Value{}, resourcev2.NewError("UNSUPPORTED", "Unknown Kubernetes action")
	}
	// A dry run is served by the helper's PreviewAction and never by Action. The SDK calls it only for an
	// action whose descriptor declares a preview, and requires it for a registration that declares one. A
	// connection whose server is not known to honour a dry run declares none (withoutPreviews), and so serves none.
	if helper, ok := p.helpers[token].(nativePreviewHelper); ok && slices.ContainsFunc(binding.Actions, func(action sdkaction.Descriptor) bool { return action.Preview != "" }) {
		// The patch of a previewed action is held to the revision of its preview (resourcers/native_patch.go).
		registration.PreviewAction, registration.PinsRevision = helper.PreviewAction, true
	}
	if helper, ok := p.helpers[token].(nativeStreamingActionHelper); ok && slices.ContainsFunc(binding.Actions, func(action sdkaction.Descriptor) bool { return action.Streaming }) {
		registration.StreamAction = func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, stream chan<- sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]) error {
			if err := checkRevisionIsHeld(binding.Actions, request); err != nil {
				return err
			}
			operation, _ := ctx.Value(streamActionPreflightKey{}).(*string)
			if operation != nil {
				*operation = "get_resource"
				if request.Action == "drain" {
					*operation = "get_node"
				}
			}
			if _, err := NativeGet(ctx, nil, client.DynamicClient, binding.GVR, binding.API.Namespaced, resourcev2.GetRequest{Route: request.Route, Reference: request.Reference, Representation: binding.Descriptor.DefaultRepresentation}, representation); err != nil {
				return err
			}
			if operation != nil {
				*operation = "" // The helper owns subsequent diagnostics.
			}
			return helper.StreamAction(ctx, client, request, stream)
		}
	}
	if verbSliceContains(binding.API.Verbs, "list") && verbSliceContains(binding.API.Verbs, "watch") {
		watcher := resourcers.NewKubernetesResourcerBase[resourcers.MetaAccessor](p.logger, binding.GVR, resourcers.WithFacts(binding.Facts))
		registration.Source = labelSource(watcher.Source)
	}
	return proven(registration)
}

// checkRevisionIsHeld refuses a run that brings a revision to an action that declares no preview. A registration pins
// revisions for its whole type, and only the one patch of a previewed action carries the condition: any other action would
// write whatever the object had become. A revision of zero is refused too: the API server reads it as none.
func checkRevisionIsHeld(actions []sdkaction.Descriptor, request resourcev2.ActionRequest) error {
	if request.ExpectedRevision == nil {
		return nil
	}
	if version, err := strconv.ParseUint(*request.ExpectedRevision, 10, 64); err == nil && version == 0 {
		return resourcev2.NewError("INVALID_REQUEST", "A revision of zero pins no object")
	}
	if slices.ContainsFunc(actions, func(action sdkaction.Descriptor) bool {
		return action.ID == request.Action && action.Preview != ""
	}) {
		return nil
	}
	return resourcev2.NewError("UNSUPPORTED", "This action cannot be held to a revision")
}

func nativeRepresentation(binding nativeType, id, verb string) (nativeServedType, resourcev2.Representation, error) {
	for _, representation := range binding.Descriptor.Representations {
		if representation.ID != id {
			continue
		}
		for _, served := range nativeServedVersions(binding) {
			gv := served.GVR.GroupVersion().String()
			if len(binding.Served) == 0 || id == nativeRepresentationVersion+"/"+gv || id == nativeModelRepresentationVersion+"/"+gv {
				if !verbSliceContains(served.API.Verbs, verb) {
					return nativeServedType{}, resourcev2.Representation{}, resourcev2.NewError("UNSUPPORTED", "The served Kubernetes API version does not support this operation")
				}
				return served, representation, nil
			}
		}
	}
	return nativeServedType{}, resourcev2.Representation{}, resourcev2.NewError("INVALID_REQUEST", "The requested Kubernetes representation is not declared")
}

func (p *kubernetesProvider) checkConnection(ctx context.Context, connection types.Connection, client *clients.ClientSet) (types.ConnectionStatus, error) {
	status, err := p.connections.CheckConnection(ctx, &connection, client)
	if err != nil || status.Status != types.ConnectionStatusConnected {
		return status, err
	}
	snapshot, err := p.snapshot(resourcev2.AccessRoute{Connection: connection.ID})
	if err != nil {
		return status, err
	}
	hint := snapshot.identityHint
	if hint == nil {
		// No identity was observed at start, so there is nothing to compare.
		return status, nil
	}
	ctx, identitySpan := diag.Tracer().Start(ctx, "kubernetes.connection.identity")
	defer func() { identitySpan.End(trace.WithTimestamp(time.Now())) }()
	identity, err := nativeClusterIdentity(checktrace.WithOperation(ctx), client.KubeClient)
	if err != nil {
		// A transient failure is reported as retryable. An identity that cannot
		// be read is unknown and never taken for a different one: only a UID
		// that was read and differs resets.
		return status, err
	}
	if identity != nil && hint.ID != *identity {
		return status, resourcev2.NewError("RESET_REQUIRED", "Native Kubernetes backing identity changed; reconnect before acquiring resources")
	}
	return status, nil
}

type nativeActionHelper interface {
	GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
	ExecuteAction(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (resourcev2.Value, error)
}

// nativePreviewHelper is the optional dry run of a helper: it answers the actions whose descriptors
// declare a preview, from the server-side dry run of the patch their write sends, and no other.
type nativePreviewHelper interface {
	PreviewAction(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (sdkaction.Preview, error)
}
