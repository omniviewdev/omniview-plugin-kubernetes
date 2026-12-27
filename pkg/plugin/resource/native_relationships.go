package resource

import (
	"context"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func (p *kubernetesProvider) GetRelationships(ctx context.Context, route resourcev2.AccessRoute, token string) (relationships []resourcev2.RelationshipDescriptor, err error) {
	err = p.WithClient(ctx, route, func(_ context.Context, _ *clients.ClientSet) error {
		snapshot, err := p.snapshot(route)
		if err != nil {
			return err
		}
		if _, native := snapshot.bindings[token]; !native && !snapshot.catalogLists(token) {
			return resourcev2.NewError("NOT_FOUND", "Resource type is not present in this connection catalog")
		}
		relationships = p.declaredRelationships(snapshot, token)
		if relationships == nil {
			relationships = []resourcev2.RelationshipDescriptor{}
		}
		return nil
	})
	diag.RelationshipDeclaration(err)
	return relationships, err
}

// declaredRelationships are what the plugin's table says of a type, and what it declares of the node classes this cluster serves.
func (p *kubernetesProvider) declaredRelationships(snapshot *nativeCatalogSnapshot, token string) []resourcev2.RelationshipDescriptor {
	if _, uses := resourcers.NodeClassSources[token]; !uses {
		return p.relationships[token]
	}
	return slices.Concat(p.relationships[token], resourcers.NodeClassRelationships(token, snapshot.nodeClasses()))
}

// nodeClasses are the kinds of the catalog that a nodeClassRef can name: cluster-scoped kinds of a group whose name ends in "NodeClass", where Karpenter's pools are served.
func (s *nativeCatalogSnapshot) nodeClasses() []resourcers.NodeClass {
	if _, karpenter := s.bindings["k8s:karpenter.sh/nodepools"]; !karpenter {
		return nil
	}
	var classes []resourcers.NodeClass
	for token, binding := range s.bindings {
		if binding.GVR.Group != "" && !binding.API.Namespaced && strings.HasSuffix(binding.API.Kind, "NodeClass") {
			classes = append(classes, resourcers.NodeClass{Type: token, Group: binding.GVR.Group, Kind: binding.API.Kind})
		}
	}
	slices.SortFunc(classes, func(a, b resourcers.NodeClass) int { return strings.Compare(a.Type, b.Type) })
	return classes
}

// Static types (Helm and audit) have no native binding. They are appended
// after the discovered types, so look from the end for those few requests.
func (s *nativeCatalogSnapshot) catalogLists(token string) bool {
	for i := len(s.catalog.Types) - 1; i >= 0; i-- {
		if s.catalog.Types[i].Type == token {
			return true
		}
	}
	return false
}

func (p *kubernetesProvider) GetHealth(ctx context.Context, request resourcev2.GetRequest, body resourcev2.Value) (health *resourcev2.ResourceHealth, err error) {
	if _, err := p.Get(ctx, request); err != nil {
		return nil, err
	}
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return nil, err
	}
	// A type with no native binding (Helm, audit) has no state word either.
	binding := snapshot.bindings[request.Reference.Address.Type]
	return nativeHealth(binding.GVR.Group, binding.GVR.Resource, body)
}

func (p *kubernetesProvider) GetResourceEvents(ctx context.Context, request resourcev2.GetRequest, limit uint32) (events []resourcev2.ResourceEvent, err error) {
	if _, err := p.Get(ctx, request); err != nil {
		return nil, err
	}
	if helper, ok := p.helpers[request.Reference.Address.Type].(nativeEventRetriever); ok {
		err = p.WithClient(ctx, request.Route, func(ctx context.Context, client *clients.ClientSet) error {
			events, err = helper.GetEvents(ctx, client, request, limit)
			return err
		})
		return events, err
	}
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return nil, err
	}
	kind, err := snapshot.nativeEventKind(request.Reference.Address.Type)
	if err != nil {
		return nil, err
	}
	err = p.WithClient(ctx, request.Route, func(ctx context.Context, client *clients.ClientSet) error {
		events, err = resourcers.NativeKindEvents(ctx, client, request, kind, limit)
		return err
	})
	return events, err
}

// nativeEventKind returns the Kubernetes kind whose core events describe the
// token. Catalog types without a native binding (Helm, audit) are UNSUPPORTED.
func (s *nativeCatalogSnapshot) nativeEventKind(token string) (string, error) {
	if binding, ok := s.bindings[token]; ok {
		if binding.API.Kind == "" {
			return "", resourcev2.NewError("UNSUPPORTED", "Resource type does not retrieve native events")
		}
		return binding.API.Kind, nil
	}
	if s.catalogLists(token) {
		return "", resourcev2.NewError("UNSUPPORTED", "Resource type does not retrieve native events")
	}
	return "", resourcev2.NewError("NOT_FOUND", "Resource type is not present in this connection catalog")
}

type nativeEventRetriever interface {
	GetEvents(context.Context, *clients.ClientSet, resourcev2.GetRequest, uint32) ([]resourcev2.ResourceEvent, error)
}
