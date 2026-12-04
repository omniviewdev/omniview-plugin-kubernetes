package resource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"sort"
)

// assembleNativeCatalog builds support and body-format contracts only. The
// catalog is complete: an API group that did not answer is not support to declare.
func (p *kubernetesProvider) assembleNativeCatalog(ctx context.Context, connectionID string, client *clients.ClientSet, bindings map[string]nativeType, identity *nativeIdentity, watchScope resourcev2.QueryScope) (*nativeCatalogSnapshot, error) {
	identityHint, environment := identity.parts()
	registrations := make(map[string]resourcev2.Registration[clients.ClientSet], len(bindings))
	kinds := facts.NewKinds(len(bindings))
	for token, binding := range bindings {
		kinds.Add(binding.GVR.Group, binding.API.Kind, token, binding.API.Namespaced)
	}
	for token, binding := range bindings {
		binding.Facts = facts.NewNative(binding.GVR.Group, binding.GVR.Resource, binding.API.Kind, kinds)
		versions := nativeServedVersions(binding)
		podPhase := nativePodPhaseServed(binding.GVR, binding.API)
		representations := 2 * len(versions)
		if podPhase {
			representations++
		}
		binding.Descriptor.Representations = make([]resourcev2.Representation, 0, representations)
		for _, served := range versions {
			gv := served.GVR.GroupVersion().String()
			representation := resourcev2.Representation{
				ID:       nativeRepresentationVersion + "/" + gv,
				Revision: nativeRepresentationVersion + "/" + gv,
			}
			model := representation
			model.ID = nativeModelRepresentationVersion + "/" + gv
			model.Revision = nativeModelRepresentationVersion + "/" + gv
			binding.Descriptor.Representations = append(binding.Descriptor.Representations, representation, model)
		}
		if podPhase {
			binding.Descriptor.Representations = append(binding.Descriptor.Representations, nativePodPhaseRepresentation)
		}
		if actions, ok := p.helpers[token].(nativeActionHelper); ok {
			descriptors, err := actions.GetActions(ctx, client)
			if err != nil {
				return nil, err
			}
			binding.Actions = descriptors
		}
		binding.Actions = append(binding.Actions, editorActionDescriptors(binding)...)
		served := nativeServedScope(binding.API.Namespaced, watchScope)
		if len(binding.Actions) != 0 {
			binding.Descriptor.Capabilities = append(binding.Descriptor.Capabilities, resourcev2.Capability{Operation: resourcev2.OperationAction, Scope: served})
		}
		binding.Descriptor.DefaultRepresentation = nativeRepresentationVersion + "/" + binding.GVR.GroupVersion().String()
		binding.Descriptor.ModelRepresentation = nativeModelRepresentationVersion + "/" + binding.GVR.GroupVersion().String()
		binding.Descriptor.NativeAuthorityHint = identityHint
		binding.Descriptor.Environment = cloneNativeEnvironment(environment)
		if verbSliceContains(binding.API.Verbs, "list") && verbSliceContains(binding.API.Verbs, "watch") {
			binding.Descriptor.Capabilities = append(binding.Descriptor.Capabilities, resourcev2.Capability{Operation: resourcev2.OperationSourceUpdates, Scope: served, Guarantee: resourcev2.ContinuityBestEffort})
		}
		if binding.API.Namespaced {
			for index := range binding.Descriptor.Capabilities {
				binding.Descriptor.Capabilities[index].Scope = served
			}
		}
		bindings[token] = binding
		registrations[token] = p.nativeRegistration(resourcev2.AccessRoute{Connection: connectionID}, binding)
	}
	catalog := resourcev2.Catalog{Provider: "kubernetes", Types: sortedNativeTypes(bindings), Coverage: nativeCompleteCoverage()}
	catalog.Types = append(catalog.Types, p.helmTypes...)
	catalog.Types = append(catalog.Types, auditResourceType())
	catalog.Types = append(catalog.Types, editorQueryResourceType())
	for index := range catalog.Types {
		if catalog.Types[index].Type == "helm:releases" {
			catalog.Types[index].NativeAuthorityHint = identityHint
			catalog.Types[index].Environment = cloneNativeEnvironment(environment)
			capabilities := append([]resourcev2.Capability(nil), catalog.Types[index].Capabilities...)
			for capability := range capabilities {
				capabilities[capability].Scope = watchScope
			}
			catalog.Types[index].Capabilities = capabilities
		}
	}
	encoded, err := json.Marshal(struct {
		Provider string                    `json:"provider"`
		Types    []resourcev2.ResourceType `json:"types"`
		Coverage resourcev2.Coverage       `json:"coverage"`
	}{catalog.Provider, catalog.Types, catalog.Coverage})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	catalog.Revision = hex.EncodeToString(digest[:])
	if err := resourcev2.ValidateCatalog(catalog); err != nil {
		return nil, err
	}
	return &nativeCatalogSnapshot{catalog: catalog, bindings: bindings, registrations: registrations, identityHint: identityHint, kinds: kinds}, nil
}

// Keep the preferred raw representation first for existing UI/watch consumers.
func nativeServedVersions(binding nativeType) []nativeServedType {
	if len(binding.Served) == 0 {
		return []nativeServedType{{GVR: binding.GVR, API: binding.API}}
	}
	versions := make([]string, 0, len(binding.Served))
	for version := range binding.Served {
		versions = append(versions, version)
	}
	sort.Strings(versions)
	result := make([]nativeServedType, 0, len(versions))
	result = append(result, binding.Served[binding.GVR.GroupVersion().String()])
	for _, version := range versions {
		if version != binding.GVR.GroupVersion().String() {
			result = append(result, binding.Served[version])
		}
	}
	return result
}
