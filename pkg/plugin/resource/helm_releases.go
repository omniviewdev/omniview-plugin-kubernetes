package resource

import (
	"context"
	"crypto/rand"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"
)

// This file is where the Helm module (pkg/plugin/helmreleases) and the plugin meet. Releases are one type,
// helm:releases, with one registration: the module answers every read, and pkg/plugin/helm the other actions.

// helmResourceTypes are the Helm types of a catalog.
func helmResourceTypes() []resourcev2.ResourceType {
	types := helm.HelmResourceTypes()
	for i := range types {
		if types[i].Type == helm.ReleaseType {
			types[i] = helmreleases.Describe(types[i])
		}
	}
	return append(types, helmreleases.RunResourceType())
}

func helmResourceDefinitions() map[string]resourcev2.ResourceDefinition {
	definitions := helm.HelmResourceDefinitions()
	definitions[helm.ReleaseType] = helmreleases.Definition()
	definitions[helmreleases.RunType] = helmreleases.RunDefinition()
	return definitions
}

func (p *kubernetesProvider) helmRegistrations() []resourcev2.Registration[clients.ClientSet] {
	registrations := p.helmAncillary.Registrations()
	for i := range registrations {
		if registrations[i].Type == helm.ChartType {
			registrations[i] = p.chartCatalog(registrations[i])
		}
		if registrations[i].Type == helm.ReleaseType {
			registrations[i] = helmreleases.Registration(registrations[i], p.helmClient)
			registrations[i].Source = labelSource(untilInformersStop(registrations[i].Source))
			registrations[i].Action = observedHelmAction(helm.ReleaseType, helmreleases.IsAction, registrations[i].Action)
			registrations[i].StreamAction = observedHelmStream(registrations[i].StreamAction)
			registrations[i].Enumerate = observedHelmPage(registrations[i].Enumerate)
			registrations[i].Source = observedHelmSource(registrations[i].Source)
		}
	}
	runs := helmreleases.RunRegistration(p.helmClient)
	runs.Source = labelSource(untilInformersStop(runs.Source))
	runs.Action = observedHelmAction(helmreleases.RunType, func(string) bool { return true }, runs.Action)
	registrations = append(registrations, runs)
	for i := range registrations {
		registrations[i] = proven(registrations[i])
	}
	return registrations
}

func (p *kubernetesProvider) helmActions(token string) []sdkaction.Descriptor {
	for _, registration := range p.helmRegistrations() {
		if registration.Type == token {
			return registration.Actions
		}
	}
	return nil
}

// untilInformersStop ends a source with the clients it was opened on, as every other source of the plugin ends.
func untilInformersStop(next func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error) func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error {
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.SourceRequest, emit resourcev2.SourceEmitter) error {
		ctx, cancel := withInformers(ctx, client)
		defer cancel()
		return next(ctx, client, request, emit)
	}
}

// observedHelmAction gives the actions of the module the span that the Helm package gives its own.
func observedHelmAction(typ string, observed func(action string) bool, next func(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (resourcev2.Value, error)) func(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (resourcev2.Value, error) {
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		if !observed(request.Action) {
			return next(ctx, client, request)
		}
		ctx, span := diag.Tracer().Start(ctx, "kubernetes.helm.action")
		span.SetAttributes(attribute.String("action", request.Action), attribute.String("plugin", "kubernetes"), attribute.String("resource.type", typ))
		value, err := next(ctx, client, request)
		diag.EndSpan(span, err, false)
		return value, err
	}
}

// observedHelmStream is the same for a change, whose span is as long as somebody follows it.
func observedHelmStream(next func(context.Context, *clients.ClientSet, resourcev2.ActionRequest, chan<- helmreleases.Event) error) func(context.Context, *clients.ClientSet, resourcev2.ActionRequest, chan<- helmreleases.Event) error {
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, events chan<- helmreleases.Event) error {
		_, err := observedHelmAction(helm.ReleaseType, func(string) bool { return true }, func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
			return resourcev2.Value{}, next(ctx, client, request, events)
		})(ctx, client, request)
		return err
	}
}

// helmClients are the module's clients, one for each generation of a connection.
type helmClients struct {
	mu   sync.Mutex
	open map[*clients.ClientSet]*helmClient
	// operations are the plans and runs of each connection. A run that ended can be read after a reconnect.
	operations map[string]*helmreleases.Operations
	loans      *helmreleases.Loans
}

type helmClient struct {
	client *helmreleases.Client
	stop   <-chan struct{}
}

func (p *kubernetesProvider) helmClient(_ context.Context, client *clients.ClientSet, route resourcev2.AccessRoute) (*helmreleases.Client, error) {
	if client == nil || client.Clientset == nil || client.MetadataClient == nil {
		return nil, resourcev2.NewError("UNAVAILABLE", "The Kubernetes connection is not available.")
	}
	stop := client.InformerShutdown()
	p.helmClients.mu.Lock()
	defer p.helmClients.mu.Unlock()
	if known := p.helmClients.open[client]; known != nil && known.stop == stop {
		return known.client, nil
	}
	if p.helmClients.open == nil {
		p.helmClients.open = make(map[*clients.ClientSet]*helmClient)
	}
	operations := p.helmClients.operations[route.Connection]
	if operations == nil {
		if operations = helmreleases.NewOperations(); p.helmClients.operations == nil {
			p.helmClients.operations = make(map[string]*helmreleases.Operations)
		}
		p.helmClients.operations[route.Connection] = operations
	}
	if p.helmClients.loans == nil {
		p.helmClients.loans = helmreleases.NewLoans()
	}
	loans, session := p.helmClients.loans, rand.Text()
	opened := &helmClient{client: helmreleases.NewClient(&helmConnection{newModuleCluster(p, client, route.Connection), session}, operations, loans), stop: stop}
	p.helmClients.open[client] = opened
	go func() {
		<-stop
		operations.Forget(session) // The next opening can have another login.
		loans.Forget(opened.client, route.Connection)
		p.helmClients.mu.Lock()
		defer p.helmClients.mu.Unlock()
		if p.helmClients.open[client] == opened {
			delete(p.helmClients.open, client)
		}
	}()
	return opened.client, nil
}

// helmConnection is all that the module gets of the plugin.
type helmConnection struct {
	*moduleCluster
	// session names this opening of the connection.
	session string
}

var _ host.Connection = (*helmConnection)(nil)

func (c *helmConnection) Secrets() core.SecretsGetter {
	return helmSecrets{c.client.Clientset.CoreV1()}
}
func (c *helmConnection) ConfigMaps() core.ConfigMapsGetter {
	return helmConfigMaps{c.client.Clientset.CoreV1()}
}
func (c *helmConnection) Metadata() metadata.Interface { return helmMetadata{c.client.MetadataClient} }

// Operate holds the clients of the connection for a change of the cluster. The streaming transport has the login and no
// limit of its own, and still answers when the connection is being closed, so that a change can store its result.
func (c *helmConnection) Operate(ctx context.Context, work func(context.Context, host.Access)) error {
	return c.provider.WithClient(context.WithoutCancel(ctx), resourcev2.AccessRoute{Connection: c.connection}, func(ctx context.Context, client *clients.ClientSet) error {
		if client != c.client || client.RESTConfig == nil || client.StreamingHTTPClient == nil {
			return resourcev2.NewError("RESET_REQUIRED", "The connection was opened again. Read the release once more.")
		}
		if err := client.RefuseWrite(); err != nil {
			return err
		}
		work(ctx, host.Access{Config: client.RESTConfig, Client: client.StreamingHTTPClient, Session: c.session})
		return nil
	})
}

// Lease holds the connection open for one read: it is a lease of the connection for one read, by the client that asked for it and by no other.
func (c *helmConnection) Lease(ctx context.Context, work func(context.Context) error) error {
	return c.provider.WithClient(ctx, resourcev2.AccessRoute{Connection: c.connection}, func(ctx context.Context, client *clients.ClientSet) error {
		if client != c.client {
			return resourcev2.NewError("RESET_REQUIRED", "The connection was opened again.")
		}
		return work(ctx)
	})
}

// The module reads records through these, which count each request as every other read of the plugin.
type (
	helmSecrets    struct{ core.SecretsGetter }
	helmConfigMaps struct{ core.ConfigMapsGetter }
	helmConfigsIn  struct{ core.ConfigMapInterface }
	helmSecretsIn  struct{ core.SecretInterface }
	helmMetadata   struct{ metadata.Interface }
	helmMetadataOf struct {
		metadata.Getter
		gvr schema.GroupVersionResource
	}
	helmMetadataIn struct {
		metadata.ResourceInterface
		gvr schema.GroupVersionResource
	}
)

func (s helmSecrets) Secrets(namespace string) core.SecretInterface {
	return helmSecretsIn{s.SecretsGetter.Secrets(namespace)}
}

func (s helmSecretsIn) List(ctx context.Context, options metav1.ListOptions) (*v1.SecretList, error) {
	return s.SecretInterface.List(diag.ResourceRead(ctx, v1.SchemeGroupVersion.WithResource("secrets"), "list"), options)
}

func (s helmConfigMaps) ConfigMaps(namespace string) core.ConfigMapInterface {
	return helmConfigsIn{s.ConfigMapsGetter.ConfigMaps(namespace)}
}

func (s helmConfigsIn) List(ctx context.Context, options metav1.ListOptions) (*v1.ConfigMapList, error) {
	return s.ConfigMapInterface.List(diag.ResourceRead(ctx, v1.SchemeGroupVersion.WithResource("configmaps"), "list"), options)
}

func (m helmMetadata) Resource(gvr schema.GroupVersionResource) metadata.Getter {
	return helmMetadataOf{m.Interface.Resource(gvr), gvr}
}

func (m helmMetadataOf) Namespace(namespace string) metadata.ResourceInterface {
	return helmMetadataIn{m.Getter.Namespace(namespace), m.gvr}
}

func (m helmMetadataIn) List(ctx context.Context, options metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
	return m.ResourceInterface.List(diag.ResourceRead(ctx, m.gvr, "list"), options)
}

func (m helmMetadataIn) Watch(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
	return m.ResourceInterface.Watch(diag.ResourceRead(ctx, m.gvr, "watch"), options)
}

func (c *helmConnection) Keep(record []byte, objects []manifests.Entry) any {
	if kept := helm.KeepFacts(record, objects); kept != nil {
		return kept
	}
	return nil
}

func (c *helmConnection) Derive(kept any, release resourcev2.ResourceReference) *resourcev2.DerivedFacts {
	facts, _ := kept.(*helm.KeptFacts)
	return facts.Derive(release, c.provider.nativeKinds(c.connection))
}

func (*helmConnection) Look(icon string, sources []string) (string, []string) {
	return facts.IconAddress(icon), facts.SourceLocations(sources)
}

// Chart answers a package as the Helm client of this machine would fetch it. The pages of charts share it.
func (c *helmConnection) Chart(ctx context.Context, ref host.ChartRef) (host.Package, error) {
	return c.provider.helmCharts.Chart(ctx, ref)
}

func (c *helmConnection) KeepSource(name, address, chart, version string) (string, error) {
	return helm.KeepSource(name, address, chart, version)
}

func (c *helmConnection) Home(ref host.ChartRef, kept string) host.Home {
	return c.provider.helmCharts.Home(ref, kept)
}

func (c *helmConnection) TookFrom(revision int, uid string, home host.Home) {
	c.provider.helmCharts.TookFrom(revision, uid, home)
}

func (c *helmConnection) Origin(revision int, uid string) host.Home {
	return c.provider.helmCharts.Origin(revision, uid)
}
