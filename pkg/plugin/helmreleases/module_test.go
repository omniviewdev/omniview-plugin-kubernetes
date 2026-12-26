package helmreleases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const releaseType = "helm:releases"

// provider serves the module the way the plugin does: one type, in front of the code that it replaces.
type provider struct {
	*resource.Controller[helmtest.Connection]
}

type unavailable struct{}

func (unavailable) ClassifyError(err error) error {
	return resource.NewError("UNCLASSIFIED", err.Error())
}

var formerFormat = resource.Representation{ID: "former", Revision: "1"}

func typeOf() resource.ResourceType {
	scope := resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}}
	return Describe(resource.ResourceType{
		Type: releaseType, DisplayName: "Release", IdentityDimensions: []resource.Dimension{{Name: "namespace"}}, QueryDimensions: []resource.Dimension{{Name: "namespace"}},
		Representations: []resource.Representation{formerFormat}, DefaultRepresentation: formerFormat.ID, AgentValues: resource.AgentValuesHidden,
		Capabilities: []resource.Capability{{Operation: resource.OperationGet, Scope: scope}, {Operation: resource.OperationEnumerate, Scope: scope}, {Operation: resource.OperationAction, Scope: scope}},
	})
}

// formerOf is the code that the module replaces.
func formerOf(never *bool) resource.Registration[helmtest.Connection] {
	return resource.Registration[helmtest.Connection]{
		Type: releaseType,
		Get: func(_ context.Context, _ *helmtest.Connection, req resource.GetRequest) (resource.Record, error) {
			body, err := resource.ValueFromNative(map[string]any{"from": "former"})
			return resource.Record{Reference: req.Reference, Body: body, Representation: formerFormat, Coverage: resource.Coverage{Kind: "complete"}}, err
		},
		Enumerate: func(context.Context, *helmtest.Connection, resource.EnumerateRequest) (resource.SourcePage, error) {
			return resource.SourcePage{Records: []resource.Record{}, Count: resource.Count{Kind: "unknown"}, Coverage: resource.Coverage{Kind: "complete"}, Consistency: resource.ConsistencyBestEffort}, nil
		},
		Action: func(context.Context, *helmtest.Connection, resource.ActionRequest) (resource.Value, error) {
			return resource.ValueFromNative("former")
		},
		Actions: []sdkaction.Descriptor{{ID: "former", Label: "Former", Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Presentation: &sdkaction.Presentation{Agent: never}, ParamsSchema: &sdkaction.Schema{}}},
	}
}

func testProviderOn(t *testing.T, config *rest.Config) *provider {
	t.Helper()
	never := false
	typ := typeOf()
	clients := make(map[*helmtest.Connection]*Client)
	loans := NewLoans()
	var mu sync.Mutex
	client := func(_ context.Context, from *helmtest.Connection, _ resource.AccessRoute) (*Client, error) {
		mu.Lock()
		defer mu.Unlock()
		if clients[from] == nil {
			clients[from] = NewClient(from, NewOperations(), loans)
		}
		return clients[from], nil
	}
	registration := Registration(formerOf(&never), client)
	controller, err := resource.NewController(resource.Config[helmtest.Connection]{
		Catalog: func(context.Context, resource.CatalogRequest) (resource.Catalog, error) {
			return resource.Catalog{Provider: "kubernetes", Revision: "1", Coverage: resource.Coverage{Kind: "complete"}, Types: []resource.ResourceType{typ, RunResourceType()}}, nil
		},
		Registrations: []resource.Registration[helmtest.Connection]{registration, RunRegistration(client)}, ErrorClassifier: unavailable{},
		Lifecycle: &resource.Lifecycle[helmtest.Connection]{
			LoadConnections: func(context.Context) ([]types.Connection, error) {
				return []types.Connection{{ID: "lab", Name: "lab"}}, nil
			},
			CreateClient: func(context.Context, types.Connection) (*helmtest.Connection, error) {
				return helmtest.Connect(config)
			},
			DestroyClient: func(context.Context, *helmtest.Connection) error { return nil },
			CheckConnection: func(_ context.Context, c types.Connection, _ *helmtest.Connection) (types.ConnectionStatus, error) {
				return types.ConnectionStatus{Connection: &c, Status: types.ConnectionStatusConnected}, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := controller.Close(); err != nil {
			t.Error(err)
		}
	})
	if _, err := controller.LoadConnections(t.Context()); err != nil {
		t.Fatal(err)
	}
	return &provider{controller}
}

func start(t *testing.T, p *provider) (context.Context, resource.ReadTarget) {
	t.Helper()
	ctx := t.Context()
	if _, err := p.StartConnection(ctx, "lab"); err != nil {
		t.Fatal(err)
	}
	route := resource.AccessRoute{Connection: "lab"}
	catalog, err := p.Catalog(ctx, resource.CatalogRequest{Route: route})
	if err != nil {
		t.Fatal(err)
	}
	target := resource.ReadTarget{
		Provider: catalog.Provider, Authority: "test-host", Route: route, Type: releaseType, Representation: catalog.Types[0].DefaultRepresentation,
		Scope: resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}, {Dimension: "name", Match: resource.ScopeAny}},
	}
	return resource.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision), target
}

func (p *provider) from(target resource.ReadTarget) origin {
	return origin{target.Provider, target.Authority, target.Type}
}

func oneOf(dimension string, values ...string) resource.ScopeConstraint {
	return resource.ScopeConstraint{Dimension: dimension, Match: resource.ScopeOneOf, Values: &values}
}

func clusterWith(t *testing.T, stored ...v1.Secret) (*kubetest.Server, *provider, context.Context, resource.ReadTarget) {
	t.Helper()
	server := kubetest.InMemory(t)
	server.Put(stored...)
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	server.Requests()
	return server, p, ctx, target
}

func deployed(namespace, name string, revision int) v1.Secret {
	return helmtest.Release(namespace, name, revision, "deployed", map[string]any{"config": map[string]any{"private": "not for the host"}})
}

func asked(t *testing.T, server *kubetest.Server, want map[string]int) {
	t.Helper()
	if got, _ := server.Requests(); !maps.Equal(got, want) {
		t.Fatalf("requests: %v, want %v", got, want)
	}
}

func TestReleasePagesKeepNamespaceAndAuthority(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 2), deployed("billing", "checkout", 2), deployed("payments", "other", 1))
	target.Scope[1] = oneOf("name", "checkout", "checkout")
	req := resource.EnumerateRequest{Target: target, PageSize: 1}
	first, err := p.Enumerate(ctx, req)
	if err != nil || len(first.Records) != 1 || first.NextCursor == nil || first.Count.Value == nil || *first.Count.Value != "2" {
		t.Fatalf("wrong first release page: %v", err)
	}
	req.Cursor = first.NextCursor
	req.Target.Authority = "different-host"
	if _, err := p.Enumerate(ctx, req); resource.ErrorCode(err) != "CONTINUATION_EXPIRED" {
		t.Fatalf("cursor escaped its target: %v", err)
	}
	req.Target.Authority = target.Authority
	req.Target.Scope = resource.QueryScope{oneOf("name", "checkout"), target.Scope[0]}
	second, err := p.Enumerate(ctx, req)
	if err != nil || len(second.Records) != 1 || second.NextCursor != nil {
		t.Fatalf("expected continuation: %v", err)
	}
	asked(t, server, map[string]int{"list secrets metadata": 1, "list configmaps metadata": 1, "list secrets in payments": 1, "list secrets in billing": 1, "list secrets in payments metadata": 1, "list secrets in billing metadata": 1})
	for i, record := range []resource.Record{first.Records[0], second.Records[0]} {
		address := record.Reference.Address
		if address.Authority != target.Authority || address.ID != "checkout" || address.Scope[0].Value != []string{"billing", "payments"}[i] {
			t.Fatalf("wrong address: %+v", address)
		}
	}
	if _, err := p.Enumerate(ctx, req); resource.ErrorCode(err) != "CONTINUATION_EXPIRED" {
		t.Fatalf("accepted a consumed continuation: %v", err)
	}
}

func TestCountingReleasesReadsOneRecord(t *testing.T) {
	stored := make([]v1.Secret, 40)
	for i := range stored {
		stored[i] = deployed("payments", fmt.Sprintf("app-%02d", i), 1)
	}
	server, p, ctx, target := clusterWith(t, stored...)
	page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target, PageSize: 1})
	if err != nil || len(page.Records) != 1 || *page.Count.Value != "40" || page.Records[0].Body.Map["payload"].String != "read" {
		t.Fatalf("%+v %v", page, err)
	}
	asked(t, server, map[string]int{"list secrets metadata": 1, "list configmaps metadata": 1, "list secrets in payments metadata": 1, "list secrets in payments": 1})
}

func TestNarrowQueryPointReadAndReadOnlyAdmission(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 2), deployed("payments", "other", 1))
	for i, dimension := range []string{"namespace", "name"} {
		empty := target
		empty.Scope = slices.Clone(target.Scope)
		empty.Scope[i] = oneOf(dimension)
		page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: empty})
		if err != nil || len(page.Records) != 0 {
			t.Fatalf("empty %s selection read inventory: %v", dimension, err)
		}
	}
	asked(t, server, map[string]int{})
	target.Scope = resource.QueryScope{oneOf("name", "checkout", "gone"), oneOf("namespace", "payments", "payments")}
	page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	if err != nil || len(page.Records) != 1 {
		t.Fatalf("expected one matching release: %v", err)
	}
	asked(t, server, map[string]int{"list secrets in payments metadata": 1, "list configmaps in payments metadata": 1, "list secrets in payments": 1})
	point := resource.GetRequest{Route: target.Route, Reference: page.Records[0].Reference, Representation: target.Representation}
	got, err := p.Get(ctx, point)
	if err != nil || got.Body.Map["revision"].Int != "2" || got.Body.Map["metadata"].Map["namespace"].String != "payments" {
		t.Fatalf("wrong point read: %v", err)
	}
	if _, leaked := got.Body.Map["config"]; leaked {
		t.Fatal("release configuration escaped the projection")
	}
	asked(t, server, map[string]int{"list secrets in payments metadata": 1})
	for _, format := range []string{detailFormat.ID, liveFormat.ID} {
		target.Representation = format
		target.Scope = resource.QueryScope{oneOf("name", "checkout", "gone"), oneOf("namespace", "payments")}
		if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); resource.ErrorCode(err) != "INVALID_REQUEST" {
			t.Fatalf("%s listed releases: %v", format, err)
		}
		asked(t, server, map[string]int{})
		target.Scope = resource.QueryScope{oneOf("name", "checkout"), oneOf("namespace", "payments")}
		page, err = p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
		if err != nil || len(page.Records) != 1 {
			t.Fatalf("wrong %s: %+v %v", format, page.Records, err)
		}
		server.Requests()
	}
	for _, verb := range []string{"create", "update", "delete"} {
		_, err := p.Mutate(ctx, resource.MutationRequest{Route: target.Route, Reference: point.Reference, Operation: verb, Input: got.Body})
		if resource.ErrorCode(err) != "UNSUPPORTED" {
			t.Fatalf("%s was not rejected: %v", verb, err)
		}
	}
	point.Reference.Address.ID = "gone"
	if _, err := p.Get(ctx, point); resource.ErrorCode(err) != "NOT_FOUND" {
		t.Fatalf("missing release: %v", err)
	}
}

func TestOneRefusedNamespaceDoesNotHideTheOthers(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 2))
	server.Deny = func(request string) bool { return strings.Contains(request, "in closed") }
	target.Scope[0] = oneOf("namespace", "payments", "closed")
	page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	if err != nil || len(page.Records) != 1 || page.Coverage.Kind != "partial" || page.Coverage.Reason != "1 of 2 namespaces refused to list Secrets: closed." {
		t.Fatalf("%+v %v", page.Coverage, err)
	}
	session := open(t, p, ctx, target)
	if got := session.next(t); got != "payments/checkout 2 read" {
		t.Fatal(got)
	}
	if got := session.next(t); got != "end partial" {
		t.Fatal(got)
	}
}

type session struct {
	events chan string
	done   chan error
}

func (s session) next(t *testing.T) string {
	t.Helper()
	select {
	case event := <-s.events:
		return event
	case err := <-s.done:
		if len(s.events) != 0 { // It ended after it said this.
			s.done <- err
			return <-s.events
		}
		return "failed " + resource.ErrorCode(err)
	case <-time.After(time.Minute):
		t.Fatal("nothing came")
		return ""
	}
}

func (s session) Snapshot(_ context.Context, rows []resource.SourceObservation) error {
	for _, row := range rows {
		s.events <- said(row.Record.Reference, row.Record.Body)
	}
	return nil
}

func said(reference resource.ResourceReference, body resource.Value) string {
	return reference.Address.Scope[0].Value + "/" + reference.Address.ID + " " + body.Map["revision"].Int + " " + body.Map["payload"].String
}

func (s session) EndSnapshot(_ context.Context, coverage resource.SourceCoverage, _ string) error {
	s.events <- "end " + coverage.Enumeration
	return nil
}

func (s session) Changes(_ context.Context, changes []resource.SourceChange, coverage *resource.SourceCoverage) error {
	if coverage != nil {
		s.events <- "coverage " + coverage.Enumeration
	}
	for _, change := range changes {
		if change.Kind == resource.SourceChangeRemove {
			s.events <- "removed " + change.Reference.Address.ID
		} else {
			s.events <- "changed " + said(change.Observation.Record.Reference, change.Observation.Record.Body)
		}
	}
	return nil
}

func (s session) Reset(_ context.Context, reason, _ string) error {
	s.events <- "reset " + reason
	return nil
}

func open(t *testing.T, p *provider, ctx context.Context, target resource.ReadTarget) session {
	t.Helper()
	s := session{make(chan string, 4096), nil}
	s.done = follow(t, p, ctx, target, s)
	return s
}

func follow(t *testing.T, p *provider, ctx context.Context, target resource.ReadTarget, emit resource.SourceEmitter) chan error {
	t.Helper()
	ctx, cancel := context.WithCancel(ctx)
	done, ended := make(chan error, 1), make(chan struct{})
	t.Cleanup(func() { cancel(); <-ended })
	revision := map[string]string{releaseFormat.ID: releaseFormat.Revision, detailFormat.ID: detailFormat.Revision, liveFormat.ID: liveFormat.Revision, healthFormat.ID: healthFormat.Revision, indexFormat.ID: indexFormat.Revision, runFormat.ID: runFormat.Revision}[target.Representation]
	go func() {
		defer close(ended)
		done <- p.OpenSource(ctx, resource.SourceOpenRequest{
			SessionID: "s", Generation: "g", Target: target, Mode: resource.SourceModeSnapshotAndUpdates,
			Acquisition: resource.SourceAcquisition{Kind: resource.SourceAcquisitionEnumerate},
			Limits:      resource.SourceLimits{MaxFrameBytes: resource.MaxSourceFrameBytes, MaxBatchItems: resource.MaxSourceBatchItems},
			Binding:     resource.RepresentationBinding{Representation: resource.Representation{ID: target.Representation, Revision: revision}},
		}, emit)
	}()
	return done
}

// arrive takes a snapshot and the records of these releases. A record can be there before the snapshot is sent, and
// is told with it then, or afterwards.
func arrive(t *testing.T, s session, releases ...string) {
	t.Helper()
	want := map[string]bool{"end exhausted": true}
	for _, release := range releases {
		want[release+" read"] = true
	}
	for len(want) != 0 {
		event := s.next(t)
		if strings.HasPrefix(event, "failed") || strings.HasPrefix(event, "removed") {
			t.Fatal(event)
		}
		delete(want, strings.TrimPrefix(event, "changed "))
	}
}

func expect(t *testing.T, s session, want ...string) {
	t.Helper()
	for _, event := range want {
		if got := s.next(t); got != event {
			t.Fatalf("%q, want %q", got, event)
		}
	}
}

func TestTheListIsLiveAndCostsOneReadForEachChange(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1), deployed("shop", "web", 1))
		list := open(t, p, ctx, target)
		// Rows come before anything of their records, and again with it.
		arrive(t, list, "payments/checkout 1", "shop/web 1")
		synctest.Wait() // The watch is open.
		asked(t, server, map[string]int{"list secrets metadata": 1, "list configmaps metadata": 1, "watch secrets metadata": 1, "list secrets in payments": 1, "list secrets in shop": 1})
		// The open release page joins the watch of the list.
		one := target
		one.Scope = resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
		one.Representation = detailFormat.ID
		detail := open(t, p, ctx, one)
		one.Representation = liveFormat.ID
		live := open(t, p, ctx, one)
		expect(t, detail, "payments/checkout 1 read", "end exhausted")
		expect(t, live, "payments/checkout 1 read", "end exhausted")
		synctest.Wait()
		asked(t, server, map[string]int{"list secrets in payments": 1})
		server.Put(deployed("payments", "checkout", 2))
		for _, s := range []session{list, detail, live} {
			expect(t, s, "changed payments/checkout 2 read")
		}
		synctest.Wait()
		// The row and the open release each need the new record, and at most once.
		if got, _ := server.Requests(); got["list secrets in payments"] > 2 || len(got) != 1 {
			t.Fatalf("%v", got)
		}
		// An older revision is news for the history alone.
		server.Put(helmtest.Release("payments", "checkout", 1, "superseded", nil))
		expect(t, detail, "changed payments/checkout 2 read")
		server.Delete("payments", "sh.helm.release.v1.checkout.v1")
		server.Delete("payments", "sh.helm.release.v1.checkout.v2")
		for _, s := range []session{list, detail, live} {
			expect(t, s, "removed checkout")
		}
	})
}

func TestTheSearchOfNamesReadsNoPayload(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1), deployed("shop", "web", 1))
	catalog, err := p.Catalog(ctx, resource.CatalogRequest{Route: target.Route})
	if err != nil {
		t.Fatal(err)
	}
	target.Representation = catalog.Types[0].ModelRepresentation
	page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	if err != nil || len(page.Records) != 2 || page.Records[0].Body.Map["payload"].String != "skipped" || page.Records[0].Coverage.Kind != "partial" {
		t.Fatalf("%+v %v", page.Records, err)
	}
	got, err := p.Get(ctx, resource.GetRequest{Route: target.Route, Reference: page.Records[0].Reference, Representation: target.Representation})
	if err != nil || got.Body.Map["status"].String != "deployed" {
		t.Fatalf("%+v %v", got, err)
	}
	expect(t, open(t, p, ctx, target), "payments/checkout 1 skipped", "shop/web 1 skipped", "end exhausted")
	until(t, func() bool { return server.Watches() == 1 }, func() string { return "the watch is not open" })
	if counts, _ := server.Requests(); len(counts) != 4 || counts["list configmaps metadata"] != 1 || counts["list secrets metadata"] != 2 || counts["watch secrets metadata"] != 1 || counts["list secrets in payments metadata"] != 1 {
		t.Fatalf("%v", counts)
	}
}

func TestARefusedWatchLeavesTheSnapshot(t *testing.T) {
	server := kubetest.Unserved(t)
	server.Put(deployed("payments", "checkout", 1))
	server.Deny = func(request string) bool { return strings.HasPrefix(request, "watch") }
	// The record is read by a request of its own, which can answer before the first row is told. It waits for that row.
	told := make(chan struct{})
	p := testProviderOn(t, kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.RawQuery, "metadata.name") {
			select {
			case <-told:
			case <-r.Context().Done():
			}
		}
		server.ServeHTTP(w, r)
	})))
	ctx, target := start(t, p)
	expect(t, open(t, p, ctx, target), "payments/checkout 1 pending", "end exhausted", "failed FORBIDDEN")
	close(told)
	target.Representation = releaseFormat.ID
	if page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); err != nil || page.Records[0].Body.Map["payload"].String != "read" {
		t.Fatalf("%v", err)
	}
}

// broken puts a switch before the API server: while it is set, matching requests answer its code.
func broken(t *testing.T, match func(*http.Request) bool, stored ...v1.Secret) (*kubetest.Server, *atomic.Int32, *provider, context.Context, resource.ReadTarget) {
	t.Helper()
	server := kubetest.Unserved(t)
	server.Put(stored...)
	var code atomic.Int32
	front := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n := int(code.Load()); n != 0 && match(r) {
			http.Error(w, "private", n)
			return
		}
		server.ServeHTTP(w, r)
	}))
	p := testProviderOn(t, front)
	ctx, target := start(t, p)
	return server, &code, p, ctx, target
}

func TestOneFailedPayloadDoesNotEndTheLiveList(t *testing.T) {
	server, code, p, ctx, target := broken(t, func(r *http.Request) bool { return strings.Contains(r.URL.RawQuery, "metadata.name") }, deployed("payments", "checkout", 1))
	list := open(t, p, ctx, target)
	arrive(t, list, "payments/checkout 1")
	code.Store(500)
	server.Put(deployed("payments", "checkout", 2))
	expect(t, list, "changed payments/checkout 2 failed")
	code.Store(0)
	expect(t, list, "changed payments/checkout 2 read")
}

func TestAnOutageKeepsTheRowsAndSaysSo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server, code, p, ctx, target := broken(t, func(*http.Request) bool { return true }, deployed("payments", "checkout", 1))
		list := open(t, p, ctx, target)
		arrive(t, list, "payments/checkout 1")
		synctest.Wait() // The watch is open.
		code.Store(503)
		server.CloseWatches()
		// A host tells a window of a coverage only beside a row.
		expect(t, list, "coverage unknown", "changed payments/checkout 1 read")
		code.Store(0)
		expect(t, list, "coverage exhausted", "changed payments/checkout 1 read")
		server.Put(deployed("payments", "checkout", 2))
		expect(t, list, "changed payments/checkout 2 read")
	})
}

func TestAnUnreadableRevisionIsNoFailureOfTheCluster(t *testing.T) {
	bad := deployed("payments", "checkout", 1)
	bad.Data["release"] = []byte("bad")
	_, p, ctx, target := clusterWith(t, bad)
	input, err := resource.ValueFromNative(map[string]any{"revision": 1, "apiVersion": "v1", "kind": "Pod", "name": "a"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: p.from(target).reference(releases.Key{Namespace: "payments", Name: "checkout"}), Action: manifestAction, Input: input})
	if resource.ErrorCode(err) != "UNSUPPORTED" || !strings.Contains(err.Error(), "record cannot be read") {
		t.Fatalf("%v", err)
	}
}

func TestADisconnectLeavesNoWork(t *testing.T) {
	var held atomic.Int32
	server, code, p, ctx, target := broken(t, func(r *http.Request) bool {
		if strings.Contains(r.URL.RawQuery, "metadata.name") {
			held.Add(1)
			defer held.Add(-1)
			<-r.Context().Done()
		}
		return false
	}, deployed("payments", "checkout", 1))
	code.Store(1)
	list := open(t, p, ctx, target)
	expect(t, list, "payments/checkout 1 pending", "end exhausted")
	for held.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := p.StopConnection(ctx, target.Route.Connection); err != nil {
		t.Fatal(err)
	}
	until(t, func() bool { return held.Load() == 0 && server.Watches() == 0 }, func() string {
		return fmt.Sprintf("%d reads and %d watches are left", held.Load(), server.Watches())
	})
}

func TestReadActionsAnswerMaskedAndOnlyToPeople(t *testing.T) {
	manifest := func(tag string) map[string]any {
		return map[string]any{"manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {containers: [{name: a, image: 'x:" + tag + "', args: [private" + tag + "]}]}"}
	}
	_, p, ctx, target := clusterWith(t, helmtest.Release("payments", "checkout", 1, "superseded", manifest("1")), helmtest.Release("payments", "checkout", 2, "deployed", manifest("2")))
	offered, err := p.GetActions(ctx, target.Route, releaseType)
	if err != nil || len(offered) != 19 {
		t.Fatalf("%v %v", offered, err)
	}
	for _, action := range offered {
		if writes := action.ID == "helm.release.install" || action.ID == "helm.release.rollback" || action.ID == "helm.release.upgrade" || action.ID == "helm.release.uninstall" || action.ID == "helm.release.recover"; action.AgentEligible() || writes == (action.Effect == "read") || writes && action.Confirmation == nil {
			t.Errorf("%s is offered to agents, or writes without a question", action.ID)
		}
	}
	run := func(action string, input map[string]any) (string, error) {
		value, err := resource.ValueFromNative(input)
		if err != nil {
			t.Fatal(err)
		}
		answer, err := p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: p.from(target).reference(releases.Key{Namespace: "payments", Name: "checkout"}), Action: action, Input: value})
		raw, _ := json.Marshal(answer)
		if strings.Contains(string(raw), "private") {
			t.Errorf("%s leaked: %s", action, raw)
		}
		return string(raw), err
	}
	if answer, err := run(compareAction, map[string]any{"from": 1, "to": 2}); err != nil || !strings.Contains(answer, `x:2`) || !strings.Contains(answer, `containers[a].args`) {
		t.Errorf("%s %v", answer, err)
	}
	if answer, err := run(manifestAction, map[string]any{"revision": 2, "apiVersion": "v1", "kind": "Pod", "name": "p"}); err != nil || !strings.Contains(answer, `image: x:2`) {
		t.Errorf("%s %v", answer, err)
	}
	for code, input := range map[string]map[string]any{"NOT_FOUND": {"from": 1, "to": 9}, "INVALID_INPUT": {"from": 1, "to": 1}} {
		if _, err := run(compareAction, input); resource.ErrorCode(err) != code {
			t.Errorf("%s: %v", code, err)
		}
	}
}

func TestDeniedReadsAreNotEmptyInventory(t *testing.T) {
	server, p, ctx, target := clusterWith(t)
	server.Deny = func(string) bool { return true }
	if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); resource.ErrorCode(err) != "FORBIDDEN" || strings.Contains(err.Error(), "private") {
		t.Fatalf("expected a public-safe denial: %v", err)
	}
}

func TestAnActionOfTheFormerCodeGoesToTheFormerCode(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1))
	reference := p.from(target).reference(releases.Key{Namespace: "payments", Name: "checkout"})
	value, err := p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: reference, Action: "former", Input: resource.Value{Kind: "map"}})
	if err != nil || value.String != "former" {
		t.Fatalf("%+v %v", value, err)
	}
	asked(t, server, map[string]int{})
}

// What a server or a client library says can name a cluster and quote an object.
func TestAnUnknownErrorIsNotQuoted(t *testing.T) {
	for _, err := range []error{errors.New("dial tcp cluster.internal: hunter2"), fmt.Errorf("list: %w", errors.New("hunter2"))} {
		if told := classify(err); resource.ErrorCode(told) != "UNAVAILABLE" || strings.Contains(told.Error(), "hunter2") {
			t.Errorf("%v", told)
		}
	}
}
