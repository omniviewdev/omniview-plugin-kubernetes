package resource

import (
	"context"
	"slices"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

// kustomizeFolders are the folders that the person added in the settings.
func kustomizeFolders(ctx context.Context) []string {
	session, ok := resourcev2.SessionFromContext(ctx)
	if !ok || session.PluginConfig == nil {
		return nil
	}
	folders, _ := session.PluginConfig.GetStringSlice(kustomize.FoldersSetting)
	return folders
}

// kustomizeAction compares a folder of Kustomize with a cluster, for a page. It is an action of the namespaces, which every cluster
// has: the host lets no page ask a connection without naming a type.
func (p *kubernetesProvider) kustomizeAction(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	if client == nil || client.DynamicClient == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "The Kubernetes connection is not available.")
	}
	if request.TypeTarget == nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "This action is about no single namespace.")
	}
	return observedKustomize(ctx, request.Action, func(ctx context.Context) (resourcev2.Value, error) {
		ctx, cancel := withInformers(ctx, client) // It ends with the connection.
		defer cancel()
		return kustomize.AnswerLive(ctx, kustomizeFolders(ctx), kustomizeCluster{newModuleCluster(p, client, request.Route.Connection), &kindSchemas{read: map[schema.GroupVersion]*versionSchemas{}}}, request)
	})
}

// kustomizeCluster reads whole objects by name, as the comparison of a folder needs them. What the watches of the connection
// hold can lack the content of a Secret, so the cluster is asked each time.
type kustomizeCluster struct {
	*moduleCluster
	schemas *kindSchemas
}

func (c kustomizeCluster) Body(ctx context.Context, apiVersion string, ref cluster.Ref) (*unstructured.Unstructured, error) {
	gv, err := schema.ParseGroupVersion(apiVersion)
	if err != nil {
		return nil, cluster.ErrNotServed
	}
	gvr := gv.WithResource(ref.Resource)
	return c.client.DynamicClient.Resource(gvr).Namespace(ref.Namespace).Get(diag.ResourceRead(ctx, gvr, "get"), ref.Name, metav1.GetOptions{})
}

func (c kustomizeCluster) Namespaces(ctx context.Context) (names []string, err error) {
	err = c.List(ctx, cluster.Query{Kind: cluster.Kind{Resource: "namespaces"}}, func(object *unstructured.Unstructured) error {
		names = append(names, object.GetName())
		return nil
	})
	return names, err
}

// observedKustomize gives an action a span with its name, and with nothing of its input.
func observedKustomize(ctx context.Context, action string, does func(context.Context) (resourcev2.Value, error)) (resourcev2.Value, error) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.kustomize.action")
	span.SetAttributes(attribute.String("action", action), attribute.String("plugin", "kubernetes"))
	value, err := does(ctx)
	diag.EndSpan(span, err, false)
	return value, err
}

// pluginActions are what a person does with no connection: with charts and their sources, and with folders of Kustomize.
func (p *kubernetesProvider) pluginActions() *resourcev2.PluginActionRegistration {
	ofHelm, ofKustomize := p.helmPluginActions(), kustomize.PluginActions(kustomizeFolders)
	return provenPluginActions(&resourcev2.PluginActionRegistration{
		Actions: slices.Concat(ofHelm.Actions, ofKustomize.Actions),
		Action: func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
			if !kustomize.IsAction(request.Action) {
				return ofHelm.Action(ctx, request)
			}
			return observedKustomize(ctx, request.Action, func(ctx context.Context) (resourcev2.Value, error) { return ofKustomize.Action(ctx, request) })
		},
	})
}
