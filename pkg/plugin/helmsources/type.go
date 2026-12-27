package helmsources

import (
	"context"
	"slices"
	"strconv"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"

	"github.com/omniview/kubernetes/pkg/diag"
)

const (
	// Type is the resource type of a source.
	Type   = "helm:sources"
	domain = "helm-client"

	listAction        = "helm.source.list"
	probeAction       = "helm.source.probe"
	suggestionsAction = "helm.source.suggestions"
	progressAction    = "helm.source.progress"
	addAction         = "helm.source.add"
	refreshAction     = "helm.source.refresh"
	testAction        = "helm.source.test"
	editAction        = "helm.source.edit"
	removeAction      = "helm.source.remove"
	checkAction       = "helm.source.login.check"
	forgetAction      = "helm.source.login.forget"
	allowAction       = "helm.source.login.allow"
	addressAction     = "helm.source.address"
	addressesAction   = "helm.source.addresses"
	loginAction       = "helm.source.login"
	logoutAction      = "helm.source.logout"

	maxPage = 256
)

var format = resource.Representation{ID: "helm.source", Revision: "1"}

// ResourceType describes the type. Agents may read it: no login is in it. No host records it and no other plugin gets it.
func ResourceType() resource.ResourceType {
	dimensions := []resource.Dimension{{Name: "domain"}}
	scope := resource.QueryScope{{Dimension: "domain", Match: resource.ScopeAny}}
	return resource.ResourceType{
		Type: Type, DisplayName: "Chart source", Plural: "Chart sources", Description: "A chart repository or registry of the Helm client of this machine.", Keywords: []string{"helm", "repository", "registry"},
		IdentityDimensions: dimensions, QueryDimensions: dimensions,
		Representations: []resource.Representation{format}, DefaultRepresentation: format.ID,
		Capabilities: []resource.Capability{{Operation: resource.OperationGet, Scope: scope}, {Operation: resource.OperationEnumerate, Scope: scope}, {Operation: resource.OperationSourceUpdates, Scope: scope, Guarantee: resource.ContinuityBestEffort}},
		History:      &resource.HistoryPolicy{Sensitive: true}, AgentValues: resource.AgentValuesReadable,
	}
}

// Definition is how a plain table shows the type.
func Definition() resource.ResourceDefinition {
	return resource.ResourceDefinition{ColumnDefs: []resource.ColumnDefinition{
		{ID: "name", Header: "Name", Accessors: "name"}, {ID: "address", Header: "Address", Accessors: "address"}, {ID: "state", Header: "State", Accessors: "state"},
	}}
}

// actions are of the plugin itself. A source belongs to the machine, so no connection is needed for one, and no question about it names a connection.
func actions() []sdkaction.Descriptor {
	never := false
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	yes := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaBoolean, Description: description}
	}
	params := func(required []string, properties map[string]sdkaction.SchemaProperty) *sdkaction.Schema {
		return sdkaction.Schema{Properties: properties, Required: required, AdditionalProperties: &never}.Ptr()
	}
	// What is about one source has its id as a parameter. The title of a question can name a parameter, so what asks the
	// person has the name of the source too.
	about := func(more map[string]sdkaction.SchemaProperty, required ...string) *sdkaction.Schema {
		if more == nil {
			more = map[string]sdkaction.SchemaProperty{}
		}
		more["source"] = text("The id of the source.")
		if slices.Contains(required, "name") {
			more["name"] = text("The name of the source, for the question.")
			more["source"] = text("The id of the source, where two have the name.")
			return params(required, more)
		}
		return params(append(required, "source"), more)
	}
	// The options of a connection go with every action that can set them.
	options := func(more map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		more["caFile"], more["certFile"], more["keyFile"] = text("The file of the certificate authority."), text("The file of the client certificate."), text("The file of its key.")
		more["insecure"], more["plainHttp"] = yes("Do not verify the certificate."), yes("Ask a registry without encryption.")
		return more
	}
	// Each one is only for a page of this plugin. No agent changes a source, asks an address or gets near a login.
	page := &sdkaction.Presentation{Agent: &never, Palette: &never}
	return []sdkaction.Descriptor{
		{
			ID: listAction, Group: "inspection", Order: 90, Label: "List sources", Description: "List the sources that are configured, as the files on this machine say.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 30, Presentation: page, ParamsSchema: params(nil, nil),
		},
		{
			ID: probeAction, Group: "inspection", Order: 10, Label: "Look at an address", Description: "Say what is at an address, without storing it.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, OpenWorld: true, Hidden: true, DeadlineSeconds: 300, Presentation: page,
			ParamsSchema: params([]string{"address"}, options(map[string]sdkaction.SchemaProperty{"address": text("The address."), "name": text("The name that it would get."), "username": text("The user name."), "password": text("The password. It is stored only by the action that stores a login.")})),
		},
		{
			ID: suggestionsAction, Group: "inspection", Order: 20, Label: "Well-known repositories", Description: "List public repositories that many people use.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 10, Presentation: page, ParamsSchema: params(nil, nil),
		},
		{
			ID: progressAction, Group: "inspection", Order: 30, Label: "Progress of a refresh", Description: "Say how far the refresh of each source is.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 10, Presentation: page, ParamsSchema: params(nil, nil),
		},
		{
			ID: addAction, Group: "helm", Order: 10, Label: "Add source", Description: "Add a chart repository or a registry.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, OpenWorld: true, Hidden: true, DeadlineSeconds: 300, Presentation: page,
			ParamsSchema: params([]string{"address", "name"}, options(map[string]sdkaction.SchemaProperty{"address": text("The address."), "place": text("What stands for an address that is masked."), "name": text("The name."), "untested": yes("Store it also when it does not answer.")})),
		},
		{
			ID: refreshAction, Group: "helm", Order: 20, Label: "Refresh sources", Description: "Fetch the indexes of repositories again and ask registries.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, OpenWorld: true, Idempotent: true, Hidden: true, DeadlineSeconds: 3600, Presentation: page,
			ParamsSchema: params(nil, map[string]sdkaction.SchemaProperty{"sources": {Type: sdkaction.SchemaArray, Description: "The sources. Every one when it is missing.", Items: &sdkaction.SchemaProperty{Type: sdkaction.SchemaString}}}),
		},
		{
			ID: testAction, Group: "inspection", Order: 40, Label: "Test source", Description: "Ask the source, and keep the index as it is.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, OpenWorld: true, Hidden: true, DeadlineSeconds: 300, Presentation: page, ParamsSchema: about(nil),
		},
		{
			ID: editAction, Group: "helm", Order: 30, Label: "Edit source", Description: "Change the name, the address or the certificates.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, Hidden: true, DeadlineSeconds: 60, Presentation: page,
			ParamsSchema: about(options(map[string]sdkaction.SchemaProperty{"revision": text("The revision that was read."), "address": text("The address."), "place": text("What stands for an address that is masked."), "name": text("The name."), "allHosts": yes("False: the Helm client no longer sends the login to every host that the index names.")}), "revision"),
		},
		{
			ID: removeAction, Group: "helm", Order: 40, Label: "Remove source", Description: "Remove the source from this machine.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, Hidden: true, DeadlineSeconds: 60, Presentation: page, ParamsSchema: about(nil, "name"),
			Confirmation: &sdkaction.Confirmation{Title: "Remove chart source {params.name}?", Message: "On this computer. Helm loses it too.", Label: "Remove"},
		},
		{
			ID: checkAction, Group: "inspection", Order: 50, Label: "Check a login", Description: "Try a login against the source, without storing it.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, OpenWorld: true, Hidden: true, DeadlineSeconds: 300, Presentation: page,
			ParamsSchema: about(map[string]sdkaction.SchemaProperty{"username": text("The user name."), "password": text("The password or the token.")}, "username", "password"),
		},
		{
			ID: forgetAction, Group: "inspection", Order: 60, Label: "Forget a checked login", Description: "Forget a login that was checked and is not stored.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 10, Presentation: page,
			ParamsSchema: params([]string{"check"}, map[string]sdkaction.SchemaProperty{"check": text("What the check answered.")}),
		},
		{
			ID: addressAction, Group: "inspection", Order: 70, Label: "Read an address", Description: "Answer an address as a change of a source takes it.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Hidden: true, DeadlineSeconds: 10, Presentation: page,
			ParamsSchema: params([]string{"address"}, map[string]sdkaction.SchemaProperty{"address": text("The address.")}),
		},
		{
			ID: addressesAction, Group: "inspection", Order: 80, Label: "Masked addresses", Description: "Answer the addresses of which the records mask a part that only can be a token.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 10, Presentation: page, ParamsSchema: params(nil, nil),
		},
		{
			ID: allowAction, Group: "helm", Order: 70, Label: "Send login to address", Description: "Let the login of the source go to one more address.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, Hidden: true, DeadlineSeconds: 60, Presentation: page,
			ParamsSchema: about(map[string]sdkaction.SchemaProperty{"address": text("The address that asked for it.")}, "name", "address"),
			Confirmation: &sdkaction.Confirmation{Title: "Send login of {params.name} to {params.address}?", Label: "Send login"},
		},
		{
			ID: loginAction, Group: "helm", Order: 50, Label: "Log in", Description: "Store a login that was checked, where the Helm client keeps it.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, OpenWorld: true, Hidden: true, DeadlineSeconds: 300, Presentation: page,
			ParamsSchema: params([]string{"address", "store"}, map[string]sdkaction.SchemaProperty{"address": text("The address of the source."), "store": text("Where the login goes.")}),
			Confirmation: &sdkaction.Confirmation{Title: "Store login for {params.address}: {params.store}?", Label: "Store"},
		},
		{
			ID: logoutAction, Group: "helm", Order: 60, Label: "Log out", Description: "Delete the stored login of the source.",
			Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectWrite, Hidden: true, DeadlineSeconds: 120, Presentation: page, ParamsSchema: about(nil, "name"),
			Confirmation: &sdkaction.Confirmation{Title: "Log out of {params.name}?", Message: "Every program with this login loses it.", Label: "Log out"},
		},
	}
}

// Registration serves the type. T is the plugin's client of a connection. A source belongs to the machine, so it is not asked.
func Registration[T any](m *Manager) resource.Registration[T] {
	return resource.Registration[T]{
		Type: Type,
		Get: func(_ context.Context, _ *T, request resource.GetRequest) (resource.Record, error) {
			return m.get(request)
		},
		Enumerate: func(ctx context.Context, _ *T, request resource.EnumerateRequest) (resource.SourcePage, error) {
			return m.enumerate(ctx, request)
		},
		Source: func(ctx context.Context, _ *T, request resource.SourceRequest, emit resource.SourceEmitter) error {
			return m.follow(ctx, request, emit)
		},
	}
}

// Actions serves what a person does with the sources.
func (m *Manager) Actions() *resource.PluginActionRegistration {
	return &resource.PluginActionRegistration{Actions: actions(), Action: func(ctx context.Context, request resource.ActionRequest) (resource.Value, error) {
		// The span has the name of the action, and nothing of its input.
		ctx, span := diag.Tracer().Start(ctx, "kubernetes.helm.action")
		span.SetAttributes(attribute.String("action", request.Action), attribute.String("plugin", "kubernetes"), attribute.String("resource.type", Type))
		value, err := m.act(ctx, request)
		diag.EndSpan(span, err, false)
		return value, err
	}}
}

func inDomain(scope []resource.ScopeEntry) bool {
	return len(scope) == 1 && scope[0].Dimension == "domain" && scope[0].Value == domain
}

func (m *Manager) get(request resource.GetRequest) (resource.Record, error) {
	if !inDomain(request.Reference.Address.Scope) || request.Representation != "" && request.Representation != format.ID {
		return resource.Record{}, resource.NewError("INVALID_REQUEST", "A source is in the domain of the Helm client.")
	}
	list, held, err := m.listed()
	if err != nil {
		return resource.Record{}, err
	}
	for _, source := range list {
		if source.id == request.Reference.Address.ID {
			return record(request.Reference, m.facts(source, m.surrounding(list, held)))
		}
	}
	return resource.Record{}, resource.NewError("NOT_FOUND", "This source is not configured.")
}

func record(reference resource.ResourceReference, body map[string]any) (resource.Record, error) {
	value, err := resource.ValueFromNative(body)
	return resource.Record{Reference: reference, Body: value, Representation: format, Coverage: resource.Coverage{Kind: "complete"}}, err
}

// enumerate reads files alone.
func (m *Manager) enumerate(ctx context.Context, request resource.EnumerateRequest) (resource.SourcePage, error) {
	target := request.Target
	if target.Representation != "" && target.Representation != format.ID {
		return resource.SourcePage{}, resource.NewError("UNSUPPORTED", "The type has no such format.")
	}
	size, offset := int(request.PageSize), 0
	if size <= 0 || size > maxPage {
		size = maxPage
	}
	if request.Cursor != nil {
		var err error
		if offset, err = strconv.Atoi(*request.Cursor); err != nil || offset < 0 {
			return resource.SourcePage{}, resource.NewError("INVALID_REQUEST", "This is no cursor of the type.")
		}
	}
	page := resource.SourcePage{Records: []resource.Record{}, Count: resource.Count{Kind: "unknown"}, Coverage: resource.Coverage{Kind: "complete"}, Consistency: resource.ConsistencyBestEffort}
	if covered, err := covers(target.Scope); err != nil || !covered {
		return page, err
	}
	list, held, err := m.listed()
	if err != nil {
		return page, err
	}
	by := m.surrounding(list, held)
	for at := offset; at < min(offset+size, len(list)); at++ {
		if err := ctx.Err(); err != nil {
			return page, err
		}
		next, err := record(resource.ResourceReference{Address: resource.ResourceAddress{
			Provider: target.Provider, Authority: target.Authority, Type: target.Type, ID: list[at].id, Scope: []resource.ScopeEntry{{Dimension: "domain", Value: domain}},
		}}, m.facts(list[at], by))
		if err != nil {
			return page, err
		}
		page.Records = append(page.Records, next)
	}
	if offset+size < len(list) {
		next := strconv.Itoa(offset + size)
		page.NextCursor = &next
	}
	return page, nil
}

// given are the members of an input. The descriptor says which there are, and of which type.
type given map[string]resource.Value

func (g given) text(name string) string { return g[name].String }
func (g given) optional(name string) *string {
	if value, ok := g[name]; ok && value.Kind == "string" {
		return &value.String
	}
	return nil
}

func (g given) yes(name string) *bool {
	if value, ok := g[name]; ok && value.Kind == "bool" {
		return &value.Bool
	}
	return nil
}

func (g given) certificates() certificates {
	return certificates{ca: g.optional("caFile"), cert: g.optional("certFile"), key: g.optional("keyFile"), insecure: g.yes("insecure"), plainHTTP: g.yes("plainHttp"), allHosts: g.yes("allHosts")}
}

func (m *Manager) act(ctx context.Context, request resource.ActionRequest) (resource.Value, error) {
	none := resource.Value{}
	found := false
	for _, descriptor := range actions() {
		if descriptor.ID == request.Action {
			if err := resource.ValidateActionDescriptorRequest(request, descriptor, false); err != nil {
				return none, err
			}
			found = true
		}
	}
	if !found {
		return none, resource.NewError("INVALID_REQUEST", "A source has no such action.")
	}
	switch request.Action {
	case addAction, refreshAction, testAction, editAction, removeAction, loginAction, logoutAction, allowAction:
		defer m.tell()
	}
	in := given(request.Input.Map)
	id := in.text("source")
	switch request.Action {
	case removeAction, allowAction, logoutAction:
		var err error
		if id, err = m.named(id, in.text("name")); err != nil {
			return none, err
		}
	}
	if id == hubID && request.Action != removeAction {
		return none, resource.NewError("UNSUPPORTED", "Artifact Hub has nothing to change.")
	}
	answer := func(body map[string]any, err error) (resource.Value, error) {
		if err != nil {
			return none, err
		}
		return resource.ValueFromNative(body)
	}
	switch request.Action {
	case listAction:
		return answer(m.list())
	case probeAction:
		return answer(m.probe(ctx, in.text("address"), in.text("name"), in.certificates(), in.text("username"), in.text("password")))
	case suggestionsAction:
		list := make([]any, 0, len(suggestions)+1)
		if !m.Hub() {
			list = append(list, map[string]any{"name": hubName, "address": hubAddress, "about": "Public charts"})
		}
		for _, one := range suggestions {
			list = append(list, map[string]any{"name": one.Name, "address": one.Address, "about": one.About})
		}
		return answer(map[string]any{"suggestions": list}, nil)
	case progressAction:
		return answer(m.standing(), nil)
	case addressAction:
		return answer(m.stand(in.text("address")))
	case addressesAction:
		return answer(m.addresses())
	case allowAction:
		return answer(map[string]any{}, m.allow(id, in.text("address")))
	case forgetAction:
		m.tried.take(in.text("check"))
		return answer(map[string]any{}, nil)
	case addAction:
		untested := in.yes("untested")
		added, err := m.add(ctx, in.text("address"), in.text("place"), in.text("name"), in.certificates(), untested != nil && *untested)
		return answer(map[string]any{"id": added}, err)
	case refreshAction:
		var wanted []string
		for _, one := range in["sources"].List {
			wanted = append(wanted, one.String)
		}
		came, err := m.refreshAll(ctx, wanted)
		failed := 0
		for _, cause := range came {
			if cause != "ok" && cause != causeStopped {
				failed++
			}
		}
		// Nothing was refreshed, so the one who asked is not told that it worked.
		if err == nil && failed != 0 && failed == len(came) {
			text := "No source was read."
			if failed == 1 {
				text = "The source was not read."
			}
			return none, resource.NewError("UNAVAILABLE", text)
		}
		return answer(map[string]any{"total": int64(len(came)), "failed": int64(failed)}, err)
	case testAction:
		source, _, err := m.find(id)
		if err != nil {
			return none, err
		}
		came := m.ask(ctx, source, noCredential)
		came.end()
		if came.cause == causeStopped {
			return none, ctx.Err()
		}
		m.keep(source, came)
		body := map[string]any{"cause": came.cause}
		if came.charts != nil {
			body["charts"] = int64(*came.charts)
		}
		return answer(body, nil)
	case editAction:
		next, err := m.edit(ctx, id, in.text("revision"), in.optional("name"), in.optional("address"), in.text("place"), in.certificates())
		return answer(map[string]any{"id": next}, err)
	case removeAction:
		kept, err := m.remove(ctx, id)
		return answer(map[string]any{"loginKept": kept}, err)
	case checkAction:
		return answer(m.checkLogin(ctx, id, in.text("username"), in.text("password")))
	case loginAction:
		cause, err := m.login(ctx, in.text("address"), in.text("store"))
		return answer(map[string]any{"cause": cause}, err)
	}
	return answer(map[string]any{}, m.logout(ctx, id))
}

func (m *Manager) list() (map[string]any, error) {
	list, held, err := m.listed()
	if err != nil {
		return nil, err
	}
	by, out := m.surrounding(list, held), make([]any, len(list))
	for i, source := range list {
		out[i] = m.facts(source, by)
	}
	return map[string]any{"sources": out}, nil
}

// named is the id of the source with a name. The id comes along only where two have it: the question lists what an action
// gets, and a person knows a source by its name.
func (m *Manager) named(id, name string) (string, error) {
	list, _, err := m.listed()
	if err != nil {
		return "", err
	}
	var found []string
	for _, source := range list {
		if source.title() == name && (id == "" || source.id == id) {
			found = append(found, source.id)
		}
	}
	if len(found) != 1 {
		return "", resource.NewError("CONFLICT", "Another program changed this source. Open it again.")
	}
	return found[0], nil
}

// standing says how far each source of the last refresh is. Those that wait are only counted.
func (m *Manager) standing() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	states, waiting := make(map[string]any, len(m.progress)), 0
	for id, state := range m.progress {
		if state == "waiting" {
			waiting++
			continue
		}
		states[id] = state
	}
	return map[string]any{"running": m.running > 0, "total": int64(len(m.progress)), "waiting": int64(waiting), "sources": states}
}
