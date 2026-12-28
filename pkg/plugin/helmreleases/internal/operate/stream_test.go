package operate

import (
	"context"
	"errors"
	"maps"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"
	"helm.sh/helm/v4/pkg/release/common"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// The changes of these tests go through the stream, as those of the host do. They answer when the run ended, with the
// error that its last event stands for.

func (l lab) Rollback(ctx context.Context, from host.Connection, key Key, input map[string]any) (map[string]any, error) {
	return l.through(ctx, from, key, input, RollbackAction)
}

func (l lab) Upgrade(ctx context.Context, from host.Connection, key Key, input map[string]any) (map[string]any, error) {
	return l.through(ctx, from, key, input, UpgradeAction)
}

func (l lab) Install(ctx context.Context, from host.Connection, key Key, input map[string]any) (map[string]any, error) {
	return l.through(ctx, from, key, input, InstallAction)
}

func (l lab) Uninstall(ctx context.Context, from host.Connection, key Key, input map[string]any) (map[string]any, error) {
	return l.through(ctx, from, key, input, UninstallAction)
}

func (l lab) through(ctx context.Context, from host.Connection, key Key, input map[string]any, action string) (map[string]any, error) {
	l.t.Helper()
	out := make(chan Event, 1)
	told := make(chan error, 1)
	go func() { told <- l.Stream(ctx, from, key, input, action, placeAt, out); close(out) }()
	var events []Event
	for e := range out {
		events = append(events, e)
	}
	if err := <-told; len(events) == 0 {
		return nil, err
	}
	last := events[len(events)-1]
	l.protocol(events)
	run := l.Run(key)
	switch last.Type {
	case sdkaction.EventComplete:
		l.states(run, succeeded)
		return map[string]any{"run": run.id}, nil
	case sdkaction.EventCancelled:
		l.states(run, stopped)
		return nil, sdk.NewError("CANCELLED", run.sentence())
	case sdkaction.EventUnknown:
		if ctx.Err() == nil {
			l.states(run, unknown)
		}
	default:
		l.states(run, map[string]string{"CONFLICT": refused, "PARTIAL_RESULT": failed}[last.Error.Code])
	}
	return nil, last.Error
}

// placeAt is where the host has the release.
var placeAt = Place{ResourceAddress: releaseAt, Route: sdk.AccessRoute{Connection: "lab"}, Representation: "helm.release"}

// releaseAt is where the host has the release.
var releaseAt = sdk.ResourceAddress{Provider: "kubernetes", Authority: "host", Type: wiredType, ID: "web", Scope: []sdk.ScopeEntry{{Dimension: "namespace", Value: "shop"}}}

func (l lab) states(run *Run, want string) {
	l.t.Helper()
	if got := run.state(); got != want {
		l.t.Errorf("the stream says %s, and the run %s", want, got)
	}
}

// withoutLog is an event without the one place for what a program wrote.
func withoutLog(e Event) Event {
	if e.Activity != nil && e.Activity.Run != nil {
		activity, run := *e.Activity, *e.Activity.Run
		run.Log, activity.Run, e.Activity = nil, &run, &activity
	}
	return e
}

// protocol says that the events are one ready, progress, and one end, and tell no value.
func (l lab) protocol(events []Event) {
	l.t.Helper()
	for i, e := range events {
		_, ends := e.Type.Outcome()
		if (e.Type == sdkaction.EventReady) != (i == 0) || ends != (i == len(events)-1) {
			l.t.Errorf("event %d of %d is %s", i, len(events), e.Type)
		}
		if text := printed(withoutLog(e)); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
			l.t.Errorf("an event tells a value: %s", text)
		}
		if e.Activity != nil {
			if err := sdk.ValidateActivityPresentation(*e.Activity); err != nil {
				l.t.Errorf("%s: %v", printed(e), err)
			}
		}
	}
}

// wire is the server of the SDK around the changes of a lab, with a host at the other end.
type wire struct {
	*resourceplugin.Client
	l       lab
	catalog atomic.Int64
	end     func()
}

const wiredType = "helm:releases"

type plainErrors struct{}

func (plainErrors) ClassifyError(err error) error { return err }

func (l lab) wire(action string, deadline uint32) *wire {
	l.t.Helper()
	w := &wire{l: l}
	format := sdk.Representation{ID: "x", Revision: "1"}
	namespace := sdk.QueryScope{{Dimension: "namespace", Match: sdk.ScopeAny}}
	confirm := &sdkaction.Confirmation{Title: "Go?", Message: "Go.", Label: "Go"}
	controller, err := sdk.NewController(sdk.Config[api]{
		Catalog: func(context.Context, sdk.CatalogRequest) (sdk.Catalog, error) {
			return sdk.Catalog{Provider: "kubernetes", Revision: strconv.FormatInt(w.catalog.Load(), 10), Coverage: sdk.Coverage{Kind: "complete"}, Types: []sdk.ResourceType{{
				Type: wiredType, DisplayName: "Release", IdentityDimensions: []sdk.Dimension{{Name: "namespace"}}, QueryDimensions: []sdk.Dimension{{Name: "namespace"}},
				Representations: []sdk.Representation{format}, DefaultRepresentation: format.ID, Capabilities: []sdk.Capability{{Operation: sdk.OperationAction, Scope: namespace}},
			}}}, nil
		},
		Registrations: []sdk.Registration[api]{{
			Type:    wiredType,
			Actions: []sdkaction.Descriptor{{ID: action, Label: "Go", Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive, Confirmation: confirm, Streaming: true, Cancellation: sdkaction.CancellationStop, DeadlineSeconds: deadline, ParamsSchema: &sdkaction.Schema{}}},
			StreamAction: func(ctx context.Context, from *api, req sdk.ActionRequest, out chan<- Event) error {
				native, err := sdk.NativeFromValue(req.Input)
				if err != nil {
					return err
				}
				given := native.(map[string]any)
				for name, value := range given {
					if n, ok := value.(uint64); ok {
						given[name] = int64(n)
					}
				}
				return l.Stream(ctx, from, shop, given, action, placeAt, out)
			},
		}},
		ErrorClassifier: plainErrors{},
		Lifecycle: &sdk.Lifecycle[api]{
			LoadConnections: func(context.Context) ([]types.Connection, error) {
				return []types.Connection{{ID: "lab", Name: "lab"}}, nil
			},
			CreateClient:  func(context.Context, types.Connection) (*api, error) { return l.api, nil },
			DestroyClient: func(context.Context, *api) error { return nil },
			CheckConnection: func(_ context.Context, c types.Connection, _ *api) (types.ConnectionStatus, error) {
				return types.ConnectionStatus{Connection: &c, Status: types.ConnectionStatusConnected}, nil
			},
		},
	})
	if err != nil {
		l.t.Fatal(err)
	}
	server := grpc.NewServer(resourceplugin.ServerOptions()...)
	resourceplugin.RegisterServer(server, controller)
	listener := bufconn.Listen(1 << 20)
	go func() { _ = server.Serve(listener) }()
	connection, err := grpc.NewClient("passthrough:///lab", grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return listener.DialContext(ctx) }), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		l.t.Fatal(err)
	}
	w.Client, w.end = resourceplugin.NewClient(connection), func() { _ = connection.Close() }
	l.t.Cleanup(func() { w.end(); server.Stop(); _ = controller.Close() })
	if _, err := controller.LoadConnections(l.t.Context()); err != nil {
		l.t.Fatal(err)
	}
	if _, err := controller.StartConnection(l.t.Context(), "lab"); err != nil {
		l.t.Fatal(err)
	}
	return w
}

// starts sends an action as the host does. The events come in order, and the channel is closed at the end.
func (w *wire) starts(ctx context.Context, action string, input map[string]any) (<-chan Event, <-chan error) {
	w.l.t.Helper()
	value, err := sdk.ValueFromNative(input)
	if err != nil {
		w.l.t.Fatal(err)
	}
	route := sdk.AccessRoute{Connection: "lab"}
	catalog, err := w.Catalog(ctx, sdk.CatalogRequest{Route: route})
	if err != nil {
		w.l.t.Fatal(err)
	}
	out, told := make(chan Event, 1000), make(chan error, 1)
	go func() {
		told <- w.StreamAction(sdk.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision), sdk.ActionRequest{
			Route: route, Action: action, Input: value, OperationID: "one",
			Reference: sdk.ResourceReference{Address: sdk.ResourceAddress{Provider: "kubernetes", Authority: "host", Type: wiredType, ID: shop.Name, Scope: []sdk.ScopeEntry{{Dimension: "namespace", Value: shop.Namespace}}}},
		}, out)
		close(out)
	}()
	return out, told
}

func (w *wire) ready(events <-chan Event, told <-chan error) {
	w.l.t.Helper()
	select {
	case e, ok := <-events:
		if !ok {
			w.l.t.Fatal("no event: ", <-told)
		}
		expect(w.l.t, e.Type, sdkaction.EventReady)
	case <-time.After(20 * time.Second):
		w.l.t.Fatal("it does not get ready")
	}
}

// last reads the events until they end.
func (w *wire) last(events <-chan Event) Event {
	w.l.t.Helper()
	var last Event
	limit := time.After(60 * time.Second)
	for {
		select {
		case e, ok := <-events:
			if !ok {
				return last
			}
			last = e
		case <-limit:
			w.l.t.Fatal("it does not end")
		}
	}
}

// held is a change of each kind with its first write of an object.
func held() map[string]func(*testing.T) (l lab, given map[string]any, write string) {
	return map[string]func(*testing.T) (lab, map[string]any, string){
		RollbackAction: func(t *testing.T) (lab, map[string]any, string) {
			l := newLab(t)
			return l, input(t, l.planned(options())), "patch configmaps a"
		},
		UpgradeAction: func(t *testing.T) (lab, map[string]any, string) {
			l := newUpgradeLab(t, nil)
			return l.lab, input(t, l.plans(upgradeOptions(), ofRepository(""))), "patch configmaps a"
		},
		InstallAction: func(t *testing.T) (lab, map[string]any, string) {
			l := newInstallLab(t, nil)
			return l.lab, input(t, l.plans(installOptions(), "")), "create configmaps a"
		},
		UninstallAction: func(t *testing.T) (lab, map[string]any, string) {
			l := newLab(t)
			return l, input(t, l.plansAway(awayOptions())), "delete configmaps a"
		},
	}
}

// The record of the host ends when the change ended, and by what became of it. The catalog changes meanwhile, as it does
// when a chart installs definitions.
func TestAChangeEndsWhenItIsDone(t *testing.T) {
	for action, make_ := range held() {
		for _, refuses := range []bool{false, true} {
			t.Run(action+" refused="+strconv.FormatBool(refuses), func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					l, given, write := make_(t)
					reached, hold := make(chan struct{}), make(chan struct{})
					var once atomic.Bool
					l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
						if it.String() != write || it.dry || !once.CompareAndSwap(false, true) {
							return false
						}
						close(reached)
						<-hold
						if refuses {
							answer(w, 403, problem(403, "Forbidden", `configmaps "a" is forbidden: User "x" cannot patch resource "configmaps": PRIVATE`))
						}
						return refuses
					}
					w := l.wire(action, 600)
					events, told := w.starts(t.Context(), action, given)
					w.ready(events, told)
					<-reached
					w.catalog.Add(1)
					time.Sleep(3 * progressEvery)
					if l.Run(shop).ended() {
						t.Fatal("it ended while its write was held")
					}
					for len(events) != 0 {
						if e := <-events; e.Type != sdkaction.EventProgress {
							t.Fatalf("%s while a write is held", e.Type)
						}
					}
					close(hold)
					last := w.last(events)
					expect(t, []any{last.Type, l.Run(shop).state(), <-told}, map[bool][]any{
						false: {sdkaction.EventComplete, succeeded, nil}, true: {sdkaction.EventError, failed, nil},
					}[refuses])
					if refuses && (last.Error.Code != "PARTIAL_RESULT" || strings.Contains(printed(last), "PRIVATE")) {
						t.Error(printed(last))
					}
				})
			})
		}
	}
}

// Ready comes before the plan is checked again. What the check finds is the end of the run.
func TestReadyDoesNotWaitForTheCheck(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	hold := make(chan struct{})
	l.at("get configmaps new", func() { <-hold })
	w := l.wire(RollbackAction, 600)
	l.put(objectsAt+"a", func(o map[string]any) { o["data"] = map[string]any{"color": "other"} })
	events, told := w.starts(t.Context(), RollbackAction, given)
	w.ready(events, told)
	close(hold)
	last := w.last(events)
	expect(t, []any{last.Type, last.Error.Code, last.Error.Message, l.Run(shop).state()}, []any{sdkaction.EventError, "CONFLICT", "ConfigMap/a changed since the plan was made.", refused})
}

func TestAPlanThatIsNotTakenIsNeverReady(t *testing.T) {
	l := newLab(t)
	given := maps.Clone(input(t, l.planned(options())))
	w := l.wire(RollbackAction, 600)
	given["summary"] = "something else"
	events, told := w.starts(t.Context(), RollbackAction, given)
	expect(t, w.last(events).Type, sdkaction.EventType(""))
	expect(t, sdk.ErrorCode(<-told), "INVALID_INPUT")
	expect(t, l.Run(shop) == nil, true)
}

// A person stops it in the host's own list.
func TestAStopThatTheHostAskedFor(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		reached, hold := make(chan struct{}), make(chan struct{})
		l.at("patch configmaps a", func() { close(reached); <-hold })
		w := l.wire(RollbackAction, 600)
		events, told := w.starts(t.Context(), RollbackAction, given)
		w.ready(events, told)
		<-reached
		found, err := w.CancelAction(t.Context(), "one")
		expect(t, []any{found, err}, []any{true, nil})
		for l.Run(shop).state() != stopping {
			time.Sleep(time.Millisecond)
		}
		time.Sleep(2 * progressEvery)
		for len(events) != 0 {
			if _, ends := (<-events).Type.Outcome(); ends {
				t.Fatal("it ended before the write that was on its way")
			}
		}
		close(hold)
		expect(t, w.last(events).Type, sdkaction.EventCancelled)
		expect(t, []any{l.Run(shop).state(), l.status(3), l.color("b")}, []any{stopped, "failed", "same"})
	})
}

// Every end of the call that nobody asked for as a stop leaves the run alone, and none is told as a success.
func TestAHostThatGoesAwayStopsNothing(t *testing.T) {
	for name, leaves := range map[string]func(*wire, context.CancelFunc){
		"the call is left":     func(_ *wire, leave context.CancelFunc) { leave() },
		"the host is gone":     func(w *wire, _ context.CancelFunc) { w.end() },
		"the deadline is over": func(*wire, context.CancelFunc) {},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				given := input(t, l.planned(options()))
				reached, hold := make(chan struct{}), make(chan struct{})
				l.at("patch configmaps a", func() { close(reached); <-hold })
				w := l.wire(RollbackAction, 2)
				ctx, leave := context.WithCancel(t.Context())
				defer leave()
				events, told := w.starts(ctx, RollbackAction, given)
				w.ready(events, told)
				<-reached
				leaves(w, leave)
				last := w.last(events)
				if name == "the deadline is over" {
					expect(t, last.Type, sdkaction.EventUnknown)
				} else if _, ends := last.Type.Outcome(); ends {
					t.Error(last.Type)
				}
				expect(t, l.Run(shop).state(), running)
				close(hold)
				<-l.Run(shop).done
				expect(t, []any{l.seen()["state"], l.status(3)}, []any{succeeded, "deployed"})
			})
		})
	}
}

// The connection is closed in Omniview. The run stops, and the host is told that end.
func TestAClosedConnectionIsToldAsStopped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.at("patch configmaps a", func() { l.close(); time.Sleep(lastFor) }) // Longer than the first look at the run.
		ctx, leave := context.WithCancel(t.Context())
		defer leave()
		defer context.AfterFunc(l.closed, leave)()
		out := make(chan Event, 1000)
		_ = l.Stream(ctx, l.api, shop, given, RollbackAction, placeAt, out)
		close(out)
		var last Event
		for e := range out {
			last = e
		}
		expect(t, []any{last.Type, outcomeOf(l.seen())["code"]}, []any{sdkaction.EventCancelled, "connectionClosed"})
	})
}

// Nobody accepted the first event, so nothing began, and the plan can still be used.
func TestAPlanThatNobodyWaitsForIsGivenBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.reset()
		ctx, leave := context.WithCancel(t.Context())
		out := make(chan Event, 1) // The queue of the server. It takes ready, and the server refuses it.
		time.AfterFunc(50*time.Millisecond, leave)
		if err := l.Stream(ctx, l.api, shop, given, RollbackAction, placeAt, out); !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
		expect(t, []any{l.Run(shop) == nil, l.wrote(), l.running(shop), together.Load()}, []any{true, []string(nil), false, int32(0)})
		if _, err := l.Rollback(t.Context(), l.api, shop, given); err != nil {
			t.Error(err)
		}
	})
}

// Many objects make no flood: the events have a distance, whatever the run does between them.
func TestProgressIsBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		var many strings.Builder
		for i := range 150 {
			many.WriteString(configMap("many-"+strconv.Itoa(i), "x"))
		}
		l.record(3, "deployed", many.String())
		l.install(many.String())
		l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
			if it.verb == "delete" && !it.dry {
				time.Sleep(10 * time.Millisecond)
			}
			return false
		}
		given := input(t, l.plansAway(awayOptions()))
		out := make(chan Event, 10_000)
		began := time.Now()
		if err := l.Stream(t.Context(), l.api, shop, given, UninstallAction, placeAt, out); err != nil {
			t.Fatal(err)
		}
		took := time.Since(began)
		close(out)
		var events []Event
		for e := range out {
			events = append(events, e)
		}
		l.protocol(events)
		if most := int(took/progressEvery) + 4; len(events) > most || len(events) < 6 {
			t.Errorf("%d events in %s", len(events), took)
		}
		done := make([]int, 0, len(events))
		for _, e := range events[3:] {
			n, _ := strconv.Atoi(e.Activity.Progress.Current)
			done = append(done, n)
		}
		last := events[len(events)-1].Activity
		expect(t, []any{slices.IsSorted(done), last.Title, last.Message, last.Progress.Current == last.Progress.Total}, []any{true, "Uninstall web", "Uninstalled web.", true})
	})
}

// An upgrade that failed is a failure also when its rollback succeeded.
func TestAnUpgradeThatRolledBackIsNoSuccess(t *testing.T) {
	l := newUpgradeLab(t, nil)
	o := upgradeOptions()
	o.OnFailure = RollBack
	given := input(t, l.plans(o, ofRepository("extra: true")))
	l.on = refuse("create configmaps extra", 403, problem(403, "Forbidden", "PRIVATE"))
	out := make(chan Event, 1000)
	err := l.Stream(t.Context(), l.api, shop, given, UpgradeAction, placeAt, out)
	close(out)
	var last Event
	for e := range out {
		last = e
	}
	expect(t, []any{last.Type, sdk.ErrorCode(err), outcomeOf(l.seen())["rolledBack"]}, []any{sdkaction.EventError, "PARTIAL_RESULT", succeeded})
	expect(t, []any{last.Error.Message, strings.HasSuffix(last.Error.Message, " Rolled back to r2 (r4).")}, []any{last.Activity.Message, true})
}

// An install is about a type, so nothing but its events names the release that a person wants to open.
func TestAnInstallSaysWhatToOpen(t *testing.T) {
	opened := func(e Event) string {
		if e.Activity == nil || len(e.Activity.Actions) == 0 {
			return ""
		}
		return printed(e.Activity.Actions)
	}
	for name, c := range map[string]struct {
		refuses string
		falls   string // what follows a failure
		stays   bool
	}{
		"that succeeds":           {"", Leave, true},
		"that fails":              {"create configmaps a", Leave, true},
		"that is uninstalled":     {"create configmaps b", Uninstall, false},
		"that stores no revision": {"create secrets " + keyOf("web", 1), Leave, false},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newInstallLab(t, nil)
				o := installOptions()
				o.OnFailure = c.falls
				given := input(t, l.plans(o, ""))
				if c.refuses != "" {
					l.on = refuse(c.refuses, 403, problem(403, "Forbidden", "PRIVATE"))
				}
				out := make(chan Event, 1000)
				_ = l.Stream(t.Context(), l.api, shop, given, InstallAction, placeAt, out)
				close(out)
				var events []Event
				for e := range out {
					events = append(events, e)
				}
				l.protocol(events)
				if first := events[0].Activity.Actions; len(first) != 1 {
					t.Fatal("ready opens nothing")
				} else {
					expect(t, []any{first[0].Kind, first[0].Label, first[0].Target.PluginID, first[0].Target.Route.Connection, printed(first[0].Target.Reference.Address)},
						[]any{"navigate-resource", "Open web", "kubernetes", "lab", printed(releaseAt)})
				}
				last := opened(events[len(events)-1])
				expect(t, []any{last != "", l.Run(shop).status != ""}, []any{c.stays, c.stays})
				if c.stays {
					expect(t, last, opened(events[0]))
				}
			})
		})
	}
	l := newLab(t)
	out := make(chan Event, 1000)
	_ = l.Stream(t.Context(), l.api, shop, input(t, l.planned(options())), RollbackAction, placeAt, out)
	close(out)
	for e := range out {
		expect(t, opened(e), "") // The host has the release of these already.
	}
}

// The run of an action knows of Helm's writes, though Helm hands its requests out without the context of the run.
func TestTheActionKnowsWhatItsRunSent(t *testing.T) {
	stream := func(ctx context.Context, l lab, given map[string]any) (*writeoutcome.Sent, error) {
		ctx, sent := writeoutcome.Watch(ctx)
		out := make(chan Event, 1000)
		return sent, l.Stream(ctx, l.api, shop, given, RollbackAction, placeAt, out)
	}
	t.Run("nothing, for the check refused it", func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.put(objectsAt+"a", func(o map[string]any) { o["data"] = map[string]any{"color": "other"} })
		l.reset()
		sent, err := stream(t.Context(), l, given)
		expect(t, []any{l.wrote(), sdk.ErrorCode(err), sdk.IsWriteRefused(sent.Prove(err, false))}, []any{[]string(nil), "CONFLICT", true})
	})
	t.Run("a write that was refused", func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.on = refuse("patch configmaps a", 403, problem(403, "Forbidden", "PRIVATE"))
		_, other := writeoutcome.Watch(t.Context())
		sent, err := stream(t.Context(), l, given)
		expect(t, []any{err != nil, sdk.IsWriteRefused(sent.Prove(err, false))}, []any{true, false})
		// It is no write of another action that is at work meanwhile.
		expect(t, sdk.IsWriteRefused(other.Prove(errors.New("away"), false)), true)
	})
	t.Run("nothing yet, and it goes on without its caller", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			hold := make(chan struct{})
			l.at("get configmaps new", func() { <-hold })
			ctx, leave := context.WithCancel(t.Context())
			time.AfterFunc(time.Second, leave)
			sent, err := stream(ctx, l, given)
			err = sent.Prove(err, false)
			expect(t, []any{err != nil, sdk.IsWriteRefused(err)}, []any{true, false})
			expect(t, sdk.IsWriteRefused(sent.Prove(errors.New("away"), false)), false)
			close(hold)
			<-l.Run(shop).done
			expect(t, l.seen()["state"], succeeded)
		})
	})
}

// Every change of a release, with an API server that is away once the plan was made: none of them wrote, and each says so.
func TestAChangeThatFindsTheClusterAwayWroteNothing(t *testing.T) {
	away := func(l lab) {
		l.reset()
		l.on = func(w http.ResponseWriter, _ *http.Request, _ call) bool {
			answer(w, 503, problem(503, "ServiceUnavailable", "away"))
			return true
		}
	}
	for action, make_ := range held() {
		t.Run(action, func(t *testing.T) {
			l, given, _ := make_(t)
			away(l)
			ctx, sent := writeoutcome.Watch(t.Context())
			out := make(chan Event, 1000)
			err := l.Stream(ctx, l.api, shop, given, action, placeAt, out)
			close(out)
			var last Event
			for e := range out {
				last = e
			}
			expect(t, []any{err != nil, l.wrote(), sdk.IsWriteRefused(sent.Prove(err, false)), last.Type}, []any{true, []string(nil), true, sdkaction.EventError})
		})
	}
	t.Run("recover", func(t *testing.T) {
		l := newLab(t)
		l.record(3, common.StatusPendingUpgrade, second)
		plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
		if err != nil {
			t.Fatal(err)
		}
		away(l)
		ctx, sent := writeoutcome.Watch(t.Context())
		_, err = l.Recover(ctx, l.api, shop, input(t, plan))
		expect(t, []any{err != nil, l.wrote(), sdk.IsWriteRefused(sent.Prove(err, false))}, []any{true, []string(nil), true})
	})
}
