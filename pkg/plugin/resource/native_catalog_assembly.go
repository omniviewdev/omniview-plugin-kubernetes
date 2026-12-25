package resource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// assembleNativeCatalog builds the catalog and pins its action declarations
// from local metadata. API groups that did not answer do not declare support; the catalog names them as unread.
func (p *kubernetesProvider) assembleNativeCatalog(ctx context.Context, connectionID string, bindings map[string]nativeType, identity *nativeIdentity, watchScope resourcev2.QueryScope) (*nativeCatalogSnapshot, error) {
	identityHint, environment := identity.parts()
	release, serving := identity.releaseOf(), identity.servingOf()
	route := resourcev2.AccessRoute{Connection: connectionID}
	registrations := make(map[string]resourcev2.Registration[clients.ClientSet], len(bindings))
	kinds := facts.NewKinds(len(bindings))
	for token, binding := range bindings {
		kinds.Add(binding.GVR.Group, binding.API.Kind, token, binding.API.Namespaced)
	}
	for token, binding := range bindings {
		binding.Facts = facts.NewNative(binding.GVR.Group, binding.GVR.Resource, binding.API.Kind, kinds)
		versions := nativeServedVersions(binding)
		binding.Descriptor.Representations = make([]resourcev2.Representation, 0, 2*len(versions))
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
		if actions, ok := p.helpers[token].(nativeActionHelper); ok {
			descriptors, err := actions.GetActions(ctx, nil)
			if err != nil {
				return nil, err
			}
			// A server that is not known to honour a dry run is offered no preview: it may store what it was asked only to try.
			if !release.servesDryRun() {
				descriptors = withoutPreviews(descriptors)
			}
			if session, ok := resourcev2.SessionFromContext(ctx); ok && session.Connection != nil && session.Connection.ID == connectionID {
				resourcers.NameNodeShellCluster(descriptors, session.Connection.Name)
			}
			binding.Actions = descriptors
		}
		binding.Actions = append(binding.Actions, editorActionDescriptors(binding)...)
		if binding.Descriptor.Type == namespaceType {
			followNamespaceSummary(binding.Actions, bindings)
		}
		if supportsWorkloadRBAC(binding) {
			followWorkloadRBAC(binding.Actions, bindings)
		}
		served := nativeServedScope(binding.API.Namespaced, watchScope)
		if len(binding.Actions) != 0 {
			binding.Descriptor.Capabilities = append(binding.Descriptor.Capabilities, resourcev2.Capability{Operation: resourcev2.OperationAction, Scope: served})
		}
		binding.Descriptor.DefaultRepresentation = nativeRepresentationVersion + "/" + binding.GVR.GroupVersion().String()
		binding.Descriptor.ModelRepresentation = nativeModelRepresentationVersion + "/" + binding.GVR.GroupVersion().String()
		binding.Descriptor.NativeAuthorityHint = identityHint
		binding.Descriptor.Environment = cloneNativeEnvironment(environment)
		binding.Descriptor.Keys = p.keysOf(token, binding.GVR.Group)
		binding.Descriptor.Presentation = nil
		if verbSliceContains(binding.API.Verbs, "list") && verbSliceContains(binding.API.Verbs, "watch") {
			binding.Descriptor.Capabilities = append(binding.Descriptor.Capabilities, resourcev2.Capability{Operation: resourcev2.OperationSourceUpdates, Scope: served, Guarantee: resourcev2.ContinuityBestEffort})
		}
		if binding.API.Namespaced {
			for index := range binding.Descriptor.Capabilities {
				binding.Descriptor.Capabilities[index].Scope = served
			}
		}
		// A server that is not known to honour a dry run is offered none, and no patch: an old one, and another than the
		// API server (native_serving.go). A patch reads the object first.
		local := serving.local(binding.GVR)
		for index := range binding.Descriptor.Capabilities {
			capability := &binding.Descriptor.Capabilities[index]
			switch capability.Operation {
			case resourcev2.OperationCreate:
				capability.DryRun = local && release.servesDryRun()
			case resourcev2.OperationMutationUpdate:
				capability.DryRun = local && release.servesDryRun()
				capability.Patch = local && release.servesPatch() && verbSliceContains(binding.API.Verbs, "get")
			}
		}
		bindings[token] = binding
		registrations[token] = p.nativeRegistration(route, binding)
	}

	catalog := resourcev2.Catalog{Provider: "kubernetes", Types: sortedNativeTypes(bindings), Coverage: nativeCompleteCoverage(), Unread: identity.unreadOf(), ConnectionKeys: nativeConnectionKeys(identityHint)}
	var helmActions map[string][]sdkaction.Descriptor
	if len(p.helmTypes) != 0 {
		helmActions = make(map[string][]sdkaction.Descriptor, len(p.helmTypes))
		for _, typ := range p.helmTypes {
			helmActions[typ.Type] = p.helmActions(typ.Type)
			if typ.Type == helm.ReleaseType {
				typ.NativeAuthorityHint = identityHint
				typ.Environment = cloneNativeEnvironment(environment)
				served := watchScope
				if slices.ContainsFunc(typ.QueryDimensions, func(d resourcev2.Dimension) bool { return d.Name == nativeNameDimension.Name }) {
					served = nativeServedScope(true, watchScope)
				}
				typ.Capabilities = slices.Clone(typ.Capabilities)
				for i := range typ.Capabilities {
					typ.Capabilities[i].Scope = served
				}
			}
			catalog.Types = append(catalog.Types, typ)
		}
	}
	catalog.Types = append(catalog.Types, auditResourceType())
	snapshot := &nativeCatalogSnapshot{bindings: bindings, registrations: registrations, helmActions: helmActions, identityHint: identityHint, kinds: kinds}
	p.presentNativeTypes(&catalog, bindings)

	// Use catalog type order and each declaration's order. The revision itself
	// and discovery's refresh key are not inputs to the digest.
	var actionDigests []nativeTypeActionDigests
	for _, typ := range catalog.Types {
		if !slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool {
			return capability.Operation == resourcev2.OperationAction
		}) {
			continue
		}
		actions, _ := snapshot.actions(typ.Type)
		digests, err := nativeActionDigests(route, typ.Type, actions)
		if err != nil {
			return nil, fmt.Errorf("catalog actions for %s: %w", typ.Type, err)
		}
		actionDigests = append(actionDigests, nativeTypeActionDigests{Type: typ.Type, Descriptors: digests})
	}
	connectionDigests, err := nativeActionDigests(route, "", editorConnectionActions.Actions)
	if err != nil {
		return nil, fmt.Errorf("connection catalog actions: %w", err)
	}
	encoded, err := json.Marshal(struct {
		Provider          string                    `json:"provider"`
		Types             []resourcev2.ResourceType `json:"types"`
		Coverage          resourcev2.Coverage       `json:"coverage"`
		Actions           []nativeTypeActionDigests `json:"actions"`
		ConnectionActions []string                  `json:"connectionActions"`
	}{catalog.Provider, catalog.Types, catalog.Coverage, actionDigests, connectionDigests})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	catalog.Revision = hex.EncodeToString(digest[:])
	if err := resourcev2.ValidateCatalog(catalog); err != nil {
		return nil, err
	}
	snapshot.catalog = catalog
	return snapshot, nil
}

// presentNativeTypes gives the native types of a catalog their presentations, in the room the rest of the catalog leaves.
func (p *kubernetesProvider) presentNativeTypes(catalog *resourcev2.Catalog, bindings map[string]nativeType) {
	// The revision is a digest of the catalog with its presentations: it is measured with a stand-in of the same length.
	measured := *catalog
	measured.Revision = strings.Repeat("0", 2*sha256.Size)
	presentations, left := nativeCatalogPresentations(bindings, nativeCatalogRoom(measured))
	if left != 0 {
		providerLog(p).Warnw("presentation hints left out: the catalog leaves them no room", "types", left)
	}
	unprotected := 0
	for i := range catalog.Types {
		typ := &catalog.Types[i]
		binding, native := bindings[typ.Type]
		if !native {
			continue
		}
		presentation := presentations[typ.Type]
		typ.Presentation, binding.Descriptor.Presentation = presentation, presentation
		// A host edits a type by what its presentation says the server owns: a type the frame has no room to say that of offers no update.
		if presentation == nil || len(presentation.ReadOnlyPaths) == 0 {
			capabilities := slices.DeleteFunc(slices.Clone(typ.Capabilities), func(capability resourcev2.Capability) bool {
				return capability.Operation == resourcev2.OperationMutationUpdate
			})
			if len(capabilities) != len(typ.Capabilities) {
				typ.Capabilities, binding.Descriptor.Capabilities = capabilities, capabilities
				unprotected++
			}
		}
		bindings[typ.Type] = binding
	}
	if unprotected != 0 {
		providerLog(p).Warnw("updates left out: the catalog has no room to say what the server owns", "types", unprotected)
	}
}

// keysOf returns the keys a type declares: its row of the table, or, for a discovered type the table has no row for, the keys of its API group (resourcers.GroupKeys).
func (p *kubernetesProvider) keysOf(token, group string) []link.KeyField {
	if keys, found := p.keys[token]; found {
		return slices.Clone(keys)
	}
	return resourcers.GroupKeys(group)
}

type nativeTypeActionDigests struct {
	Type        string   `json:"type"`
	Descriptors []string `json:"descriptors"`
}

func nativeActionDigests(route resourcev2.AccessRoute, typ string, actions []sdkaction.Descriptor) ([]string, error) {
	if err := resourcev2.ValidateActionCatalogResponse(route, typ, actions); err != nil {
		return nil, err
	}
	digests := make([]string, len(actions))
	for i, descriptor := range actions {
		digest, err := sdkaction.DescriptorDigest(descriptor)
		if err != nil {
			return nil, err
		}
		digests[i] = digest
	}
	return digests, nil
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
