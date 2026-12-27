package helmreleases

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

func TestTwoClustersMeetByATicket(t *testing.T) {
	now := time.Now()
	loans := NewLoans()
	loans.clock = limit.Clock{Wall: func() time.Time { return now }, Run: func() time.Time { return now }}
	in := func(namespace, name, replicas string) *Client {
		server := kubetest.InMemory(t)
		// The newest one failed, so it is not what runs.
		server.Put(helmtest.Release(namespace, name, 4, "failed", nil), helmtest.Release(namespace, name, 3, "deployed", map[string]any{
			"manifest": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: " + name + "}\nspec: {replicas: " + replicas + "}\n---\napiVersion: v1\nkind: Secret\nmetadata: {name: login}\ndata: {password: Y2FuYXJ5" + replicas + "}\n",
			"config":   map[string]any{"replicaCount": replicas, "password": "canary" + replicas},
		}))
		from, err := helmtest.Connect(server.Config)
		if err != nil {
			t.Fatal(err)
		}
		return NewClient(from, NewOperations(), loans)
	}
	staging, production := in("pay", "stg", "2"), in("shop", "prod", "6")
	stg, prod := releases.Key{Namespace: "pay", Name: "stg"}, releases.Key{Namespace: "shop", Name: "prod"}
	lend := func() string {
		t.Helper()
		word := func(s string) resource.Value { return resource.Value{Kind: "string", String: s} }
		answer, err := staging.lend(t.Context(), "stg-eu", stg, map[string]resource.Value{"connection": word("prod-us"), "namespace": word("shop"), "name": word("prod")})
		if err != nil || len(answer) != 1 {
			t.Fatalf("%v %v", answer, err)
		}
		return answer["ticket"].(string)
	}
	ticket := lend()
	answer, err := production.compareWith(t.Context(), "prod-us", prod, ticket)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(answer)
	text := string(raw)
	for _, want := range []string{`"revision":3`, `"with":{"name":"stg","namespace":"pay"}`, `"path":"spec.replicas"`, `"from":"2"`, `"to":"6"`, `"path":"replicaCount"`, `"path":"data.password"`, `"added":0`, `"removed":0`, `"differs":2`} {
		if !strings.Contains(text, want) {
			t.Errorf("no %s in %s", want, text)
		}
	}
	if strings.Contains(text, "canary") || strings.Contains(text, "Y2Fu") {
		t.Errorf("a value is told: %s", text)
	}

	refused := func(what string, connection string, k releases.Key, ticket string) {
		t.Helper()
		if _, err := production.compareWith(t.Context(), connection, k, ticket); resource.ErrorCode(err) != "CONFLICT" {
			t.Errorf("%s: %v", what, err)
		}
	}
	refused("another connection", "other", prod, ticket)
	refused("another release", "prod-us", releases.Key{Namespace: "shop", Name: "other"}, ticket)
	refused("no ticket", "prod-us", prod, "")
	now = now.Add(lentFor + time.Second)
	refused("an old ticket", "prod-us", prod, ticket)

	ticket = lend()
	loans.Forget(staging, "stg-eu")
	refused("the first connection was closed", "prod-us", prod, ticket)
	ticket = lend()
	loans.Forget(production, "prod-us")
	refused("the second connection was closed", "prod-us", prod, ticket)
	ticket = lend()
	for range maxLent {
		lend()
	}
	refused("more were lent since", "prod-us", prod, ticket)
	if len(loans.held) != maxLent {
		t.Errorf("%d are held", len(loans.held))
	}
}

// lent is two connections of one plugin, as the SDK opens and closes them. The first one can be made to wait or to refuse.
type lent struct {
	// charts is what the second connection finds in its sources.
	charts func(host.ChartRef) (host.Package, error)
	*resource.Controller[helmtest.Connection]
	t       *testing.T
	wait    atomic.Bool
	deny    atomic.Bool
	arrived chan context.Context
	goOn    chan struct{}
	answer  func()
}

func lending(t *testing.T, more ...v1.Secret) *lent {
	l := &lent{t: t, arrived: make(chan context.Context, 50), goOn: make(chan struct{})}
	l.answer = sync.OnceFunc(func() { close(l.goOn) })
	stg, prod := kubetest.InMemory(t), kubetest.InMemory(t)
	stg.Put(append(more, deployed("pay", "stg", 1))...)
	prod.Put(deployed("shop", "prod", 1))
	transport, err := rest.TransportFor(stg.Config)
	if err != nil {
		t.Fatal(err)
	}
	gate := roundTrip(func(r *http.Request) (*http.Response, error) {
		if l.deny.Load() {
			body := `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401,"message":"token of alice is over"}`
			return &http.Response{StatusCode: http.StatusUnauthorized, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
		}
		if l.wait.Load() {
			l.arrived <- r.Context()
			<-l.goOn // It answers in the end, whoever gave up.
		}
		return transport.RoundTrip(r)
	})
	configs := map[string]*rest.Config{"stg-eu": {Host: stg.Config.Host, Transport: gate}, "prod-us": prod.Config}
	loans, clients, never := NewLoans(), map[*helmtest.Connection]*Client{}, false
	var mu sync.Mutex
	l.Controller, err = resource.NewController(resource.Config[helmtest.Connection]{
		Catalog: func(context.Context, resource.CatalogRequest) (resource.Catalog, error) {
			return resource.Catalog{Provider: "kubernetes", Revision: "1", Coverage: resource.Coverage{Kind: "complete"}, Types: []resource.ResourceType{typeOf()}}, nil
		},
		ErrorClassifier: unavailable{},
		Registrations: []resource.Registration[helmtest.Connection]{Registration(formerOf(&never), func(_ context.Context, from *helmtest.Connection, _ resource.AccessRoute) (*Client, error) {
			mu.Lock()
			defer mu.Unlock()
			if clients[from] == nil {
				clients[from] = NewClient(from, NewOperations(), loans)
			}
			return clients[from], nil
		})},
		Lifecycle: &resource.Lifecycle[helmtest.Connection]{
			LoadConnections: func(context.Context) ([]types.Connection, error) {
				return []types.Connection{{ID: "stg-eu", Name: "stg-eu"}, {ID: "prod-us", Name: "prod-us"}}, nil
			},
			CreateClient: func(_ context.Context, c types.Connection) (*helmtest.Connection, error) {
				from, err := helmtest.Connect(configs[c.ID])
				if err != nil {
					return nil, err
				}
				from.Charts = func(ref host.ChartRef) (host.Package, error) { return l.charts(ref) }
				from.Leases = func(ctx context.Context, work func(context.Context) error) error {
					return l.WithClient(ctx, resource.AccessRoute{Connection: c.ID}, func(ctx context.Context, now *helmtest.Connection) error {
						if now != from {
							return resource.NewError("RESET_REQUIRED", "It was opened again.")
						}
						return work(ctx)
					})
				}
				return from, nil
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
	t.Cleanup(func() { l.answer(); _ = l.Close() })
	if _, err := l.LoadConnections(t.Context()); err != nil {
		t.Fatal(err)
	}
	for id := range configs {
		if _, err := l.StartConnection(t.Context(), id); err != nil {
			t.Fatal(err)
		}
	}
	return l
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (l *lent) ask(connection, namespace, name, action string, input map[string]any) (resource.Value, error) {
	l.t.Helper()
	value, err := resource.ValueFromNative(input)
	if err != nil {
		l.t.Fatal(err)
	}
	route := resource.AccessRoute{Connection: connection}
	catalog, err := l.Catalog(l.t.Context(), resource.CatalogRequest{Route: route})
	if err != nil {
		l.t.Fatal(err)
	}
	ctx := resource.WithCatalogRevisionForRoute(l.t.Context(), catalog.Provider, route, catalog.Revision)
	if name == "" { // An action of the type, as an install is.
		target := &resource.TypeActionTarget{Provider: "kubernetes", Authority: "test-host", Type: releaseType, Scope: resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &[]string{namespace}}, {Dimension: "name", Match: resource.ScopeAny}}}
		return l.Action(ctx, resource.ActionRequest{Route: route, TypeTarget: target, Action: action, Input: value})
	}
	of := origin{"kubernetes", "test-host", releaseType}
	return l.Action(ctx, resource.ActionRequest{Route: route, Reference: of.reference(releases.Key{Namespace: namespace, Name: name}), Action: action, Input: value})
}

func (l *lent) ticket() string {
	l.t.Helper()
	answer, err := l.ask("stg-eu", "pay", "stg", lendAction, map[string]any{"connection": "prod-us", "namespace": "shop", "name": "prod"})
	if err != nil {
		l.t.Fatal(err)
	}
	return answer.Map["ticket"].String
}

func (l *lent) compare(ticket string) error {
	_, err := l.ask("prod-us", "shop", "prod", besideAction, map[string]any{"ticket": ticket})
	return err
}

func (l *lent) refused(what string, err error) {
	l.t.Helper()
	if resource.ErrorCode(err) != "CONFLICT" {
		l.t.Errorf("%s: %v", what, err)
	}
}

// closes begins to close the first connection while something holds it, and answers once it is being closed. end lets go of it.
func (l *lent) closes() (stopped <-chan error, end func()) {
	began, closing, over, done := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		_ = l.WithClient(context.WithoutCancel(l.t.Context()), resource.AccessRoute{Connection: "stg-eu"}, func(ctx context.Context, _ *helmtest.Connection) error {
			close(began)
			<-ctx.Done()
			close(closing)
			<-over
			return nil
		})
	}()
	<-began
	go func() { _, err := l.StopConnection(context.WithoutCancel(l.t.Context()), "stg-eu"); done <- err }()
	<-closing
	return done, sync.OnceFunc(func() { close(over) })
}

func TestTheFirstConnectionHoldsWhatItLent(t *testing.T) {
	soon := func(t *testing.T, what string, done <-chan error) error {
		t.Helper()
		select {
		case err := <-done:
			return err
		case <-time.After(10 * time.Second):
			t.Fatal(what + " does not end")
			return nil
		}
	}
	t.Run("it is closed during the read", func(t *testing.T) {
		l := lending(t)
		ticket := l.ticket()
		if err := l.compare(ticket); err != nil {
			t.Fatal(err)
		}
		l.wait.Store(true)
		compared := make(chan error, 1)
		go func() { compared <- l.compare(ticket) }()
		reading := <-l.arrived
		stopped, end := l.closes()
		end()
		<-reading.Done() // Each holder is told on its own, so closes does not speak for this one.
		l.answer()       // The cluster answers after all. Nobody may get it.
		l.refused("the comparison", soon(t, "the comparison", compared))
		if err := soon(t, "closing", stopped); err != nil {
			t.Error(err)
		}
	})
	t.Run("it was opened again, with another login perhaps", func(t *testing.T) {
		l := lending(t)
		ticket := l.ticket()
		if _, err := l.StopConnection(t.Context(), "stg-eu"); err != nil {
			t.Fatal(err)
		}
		l.refused("while it is closed", l.compare(ticket))
		if _, err := l.StartConnection(t.Context(), "stg-eu"); err != nil {
			t.Fatal(err)
		}
		l.refused("the former ticket", l.compare(ticket))
		if err := l.compare(l.ticket()); err != nil {
			t.Error(err)
		}
	})
	t.Run("a change keeps it from closing", func(t *testing.T) {
		l := lending(t)
		ticket := l.ticket()
		stopped, end := l.closes()
		defer end()
		l.wait.Store(true)
		compared := make(chan error, 1)
		go func() { compared <- l.compare(ticket) }()
		select {
		case <-l.arrived:
			t.Error("a new read began")
			l.answer()
		case err := <-compared:
			l.refused("while it waits for the change", err)
		}
		end()
		if err := soon(t, "closing", stopped); err != nil {
			t.Error(err)
		}
	})
	t.Run("its cluster refuses", func(t *testing.T) {
		l := lending(t)
		ticket := l.ticket()
		l.deny.Store(true)
		err := l.compare(ticket)
		// An answer of the second connection with this code would ask for a new login there.
		if resource.ErrorCode(err) != "UNAVAILABLE" || !strings.Contains(err.Error(), "Release stg in pay") || strings.Contains(err.Error(), "alice") {
			t.Error(err)
		}
	})
}
