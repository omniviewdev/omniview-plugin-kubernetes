package helmreleases

import (
	"regexp"
	"strings"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

func (p *page) becomes(t *testing.T, member, want string) {
	t.Helper()
	until := time.Now().Add(time.Minute)
	for {
		p.mu.Lock()
		got, _ := p.body[member].(string)
		p.mu.Unlock()
		if got == want {
			return
		}
		if time.Now().After(until) {
			t.Fatalf("%s is %q and not %q", member, got, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// After a restart nothing is known of a run but what Helm stored, and the page has to say so.
func TestWithoutARunItsRecordIsTold(t *testing.T) {
	server, p, ctx, target := clusterWith(t, helmtest.Release("shop", "web", 4, "deployed", nil), helmtest.Release("shop", "web", 5, "pending-rollback", nil))
	target.Type, target.Representation = RunType, runFormat.ID
	record, err := p.Get(ctx, resource.GetRequest{Route: target.Route, Representation: runFormat.ID, Reference: p.from(target).reference(releases.Key{Namespace: "shop", Name: "web"})})
	if err != nil {
		t.Fatal(err)
	}
	body := record.Body.Map
	if body["source"].String != "storage" || body["state"].String != "unknown" || !body["recovery"].Map["possible"].Bool || body["record"].Map["revision"].Int != "5" {
		t.Fatalf("%+v", body)
	}
	target.Scope = resource.QueryScope{oneOf("namespace", "shop"), oneOf("name", "web")}
	shown := &page{}
	follow(t, p, ctx, target, shown)
	shown.becomes(t, "state", "unknown")
	server.Put(helmtest.Release("shop", "web", 5, "failed", nil))
	shown.becomes(t, "state", "recorded")
	// A list tells the runs of Omniview alone, and reads nothing.
	target.Scope = resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}, {Dimension: "name", Match: resource.ScopeAny}}
	list, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	if err != nil || len(list.Records) != 0 {
		t.Fatalf("%+v %v", list, err)
	}
}

func TestAnActionNeedsWhatItAsksFor(t *testing.T) {
	_, p, ctx, target := clusterWith(t, helmtest.Release("shop", "web", 4, "deployed", nil))
	web := p.from(target).reference(releases.Key{Namespace: "shop", Name: "web"})
	run := web
	run.Address.Type = RunType
	for _, c := range []struct {
		at     resource.ResourceReference
		action string
		input  map[string]any
		code   string
	}{
		{web, planRollback, map[string]any{}, "INVALID_REQUEST"},
		{web, planRollback, map[string]any{"to": 1, "wait": "forever"}, "INVALID_REQUEST"},
		{web, planRollback, map[string]any{"to": 1, "timeoutSeconds": 5}, "INVALID_REQUEST"},
		{web, planRollback, map[string]any{"to": 9}, "NOT_FOUND"},
		{web, "helm.release.rollback", map[string]any{"plan": "x", "digest": "x", "release": "shop/web", "from": 4, "to": 1, "result": 5, "summary": "x"}, "CONFLICT"},
		{web, planRecovery, map[string]any{}, "CONFLICT"},
		{run, stopRun, map[string]any{"run": "x"}, "CONFLICT"},
		{run, readLogs, map[string]any{"run": "x"}, "CONFLICT"},
		{run, readLogs, map[string]any{}, "INVALID_REQUEST"},
	} {
		input, err := resource.ValueFromNative(c.input)
		if err != nil {
			t.Fatal(err)
		}
		request := resource.ActionRequest{Route: target.Route, Reference: c.at, Action: c.action, Input: input}
		if c.action == "helm.release.rollback" {
			err = p.StreamAction(ctx, request, make(chan Event))
		} else {
			_, err = p.Action(ctx, request)
		}
		if resource.ErrorCode(err) != c.code {
			t.Errorf("%s %v: %v, want %s", c.action, c.input, err, c.code)
		}
	}
}

// A log can hold a secret. An agent gets neither the question for it nor the run that it belongs to.
func TestNoAgentReadsTheLogsOfARun(t *testing.T) {
	for _, action := range runActions() {
		if shown := action.Presentation; shown == nil || shown.Agent == nil || *shown.Agent || shown.Palette == nil || *shown.Palette {
			t.Errorf("%s is offered: %+v", action.ID, shown)
		}
	}
	if hidden := RunResourceType().AgentValues; hidden != resource.AgentValuesHidden {
		t.Errorf("an agent reads the values of a run: %q", hidden)
	}
}

var camelCase = regexp.MustCompile(`\b[a-z]+[A-Z][A-Za-z]*\b`)

func TestAnInstallNamesOneNamespace(t *testing.T) {
	in := func(names ...string) resource.ScopeConstraint {
		return resource.ScopeConstraint{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &names}
	}
	anyName := resource.ScopeConstraint{Dimension: "name", Match: resource.ScopeAny}
	for _, scope := range []resource.QueryScope{{in("team")}, {in("team"), anyName}} {
		if namespace, err := namespaceOf(&resource.TypeActionTarget{Scope: scope}); err != nil || namespace != "team" {
			t.Errorf("%v: %q, %v", scope, namespace, err)
		}
	}
	web := []string{"web"}
	for _, scope := range []resource.QueryScope{nil, {anyName}, {in("a", "b")}, {in("Not_One")}, {{Dimension: "namespace", Match: resource.ScopeAny}}, {in("team"), {Dimension: "name", Match: resource.ScopeOneOf, Values: &web}}} {
		if namespace, err := namespaceOf(&resource.TypeActionTarget{Scope: scope}); err == nil {
			t.Errorf("%v is %q", scope, namespace)
		}
	}
	reference := resource.ResourceReference{Address: resource.ResourceAddress{ID: "web", Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "team"}}}}
	for _, request := range []resource.ActionRequest{
		{Action: planInstall, Reference: reference}, {Action: planUpgrade, TypeTarget: &resource.TypeActionTarget{Scope: resource.QueryScope{in("team")}}},
	} {
		if _, err := runAction(t.Context(), nil, request); resource.ErrorCode(err) != "INVALID_REQUEST" {
			t.Errorf("%s: %v", request.Action, err)
		}
	}
}

// The host shows these texts as they are in its question, above what the plan does.
func TestTheQuestionsAreShort(t *testing.T) {
	asked := 0
	for _, action := range append(changeActions(), runActions()...) {
		if action.Confirmation == nil {
			continue
		}
		asked++
		if text := action.Confirmation.Message; len(text) > 90 {
			t.Errorf("%s asks with %d characters: %s", action.ID, len(text), text)
		}
		for _, text := range []string{action.Confirmation.Title, action.Confirmation.Message, action.Confirmation.Label} {
			if field := camelCase.FindString(text); field != "" {
				t.Errorf("%s asks with the name of a field: %s", action.ID, field)
			}
		}
		// The target of an install has no name, so its title says what it is asked for.
		if action.ID == "helm.release.install" && action.Confirmation.Title != "Install {params.chart} as {params.release}?" {
			t.Errorf("an install asks %q", action.Confirmation.Title)
		}
		if named := strings.Contains(action.Confirmation.Title, "{name}"); named != (action.Scope == sdkaction.ScopeInstance) && action.ID != stopRun {
			t.Errorf("%s has the title %q", action.ID, action.Confirmation.Title)
		}
	}
	if asked != 6 {
		t.Errorf("%d actions ask", asked)
	}
}

// An older host has no way for a page to follow a stream, and refuses such an action before it asks anybody. The changes
// say so in their declaration, and every other action of the module has an answer.
func TestTheChangesAreStreams(t *testing.T) {
	changes := map[string]bool{"helm.release.rollback": true, "helm.release.upgrade": true, "helm.release.install": true, "helm.release.uninstall": true}
	for _, d := range append(changeActions(), runActions()...) {
		if d.Streaming != changes[d.ID] || d.Streaming && (d.Cancellation != sdkaction.CancellationStop || d.DeadlineSeconds != sdkaction.MaxDeadlineSeconds) {
			t.Errorf("%s: streaming %v, cancellation %q, %d s", d.ID, d.Streaming, d.Cancellation, d.DeadlineSeconds)
		}
	}
}
