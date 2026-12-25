package resource

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

// ended reads the events up to the last one.
func ended(t *testing.T, events <-chan helmreleases.Event) helmreleases.Event {
	t.Helper()
	var last helmreleases.Event
	for limit := time.After(90 * time.Second); ; {
		select {
		case e, ok := <-events:
			if !ok {
				return last
			}
			last = e
		case <-limit:
			t.Fatal("it does not end")
		}
	}
}

// One write of each change is held on its way. The host is told nothing but progress until it is let go.
func TestKindStreamEndsWithTheChange(t *testing.T) {
	l := newInstallLab(t, "stream")
	w := &way{}
	l.by(w)
	for _, c := range []struct {
		name, method string
		plan         func() map[string]any
	}{
		{"install", http.MethodPost, func() map[string]any { return l.plan("color: red", nil) }},
		{"upgrade", http.MethodPatch, func() map[string]any { return l.upgradeLab.plan("color: blue", nil) }},
		{"rollback", http.MethodPatch, func() map[string]any { return l.rollbackLab.plan(1, nil) }},
		{"uninstall", http.MethodDelete, func() map[string]any { return l.away(nil) }},
	} {
		plan := c.plan()
		reached, hold := make(chan struct{}), make(chan struct{})
		end := "/configmaps/web-config"
		if c.method == http.MethodPost {
			end = "/configmaps"
		}
		at := first(c.method, end)
		w.before = func(method, path string) {
			if at(method, path) {
				close(reached)
				<-hold
			}
		}
		events := l.begins(plan)
		<-reached
		time.Sleep(3 * time.Second)
		for len(events) != 0 {
			require.Equal(t, sdkaction.EventProgress, (<-events).Type, c.name)
		}
		require.Equal(t, "running", l.follow()()["state"], c.name)
		close(hold)
		last := ended(t, events)
		require.Equal(t, sdkaction.EventComplete, last.Type, "%s: %s", c.name, mustJSON(t, last))
		t.Log(c.name, last.Activity.Message)
		if c.name != "install" {
			require.Empty(t, last.Activity.Actions, c.name)
			continue
		}
		require.Len(t, last.Activity.Actions, 1)
		opens := last.Activity.Actions[0].Target
		require.Equal(t, []string{"helm:releases", "web", l.namespace}, []string{opens.Reference.Address.Type, opens.Reference.Address.ID, opens.Reference.Address.Scope[0].Value})
		require.Equal(t, "helm:releases", opens.TargetID)
		require.NoError(t, resourcev2.ValidateActivityPresentation(*last.Activity))
	}
	require.Empty(t, l.objects()+l.records())
}

// The host asks for a stop, or goes away.
func TestKindStreamStopsOnlyWhenAsked(t *testing.T) {
	l := newInstallLab(t, "stream-stop")
	l.upgrade("helm", "many=150")
	plan := l.rollbackLab.plan(1, nil)
	events := l.begins(plan)
	l.until("some are applied", func() bool { return strings.Count(mustJSON(t, l.follow()()["steps"]), `"passed"`) > 10 })
	l.cancel()
	require.Equal(t, sdkaction.EventCancelled, ended(t, events).Type)
	require.Equal(t, "stopped", l.follow()()["state"])
	require.True(t, strings.HasSuffix(l.history(), " failed"), l.history())

	execute := l.rollbackLab.plan(1, nil)["execute"].(map[string]any)
	ctx, leave := context.WithCancel(t.Context())
	left, _ := l.streams(ctx, execute["action"].(string), execute["input"].(map[string]any))
	require.Equal(t, sdkaction.EventReady, (<-left).Type)
	leave()
	last := ended(t, left)
	require.NotEqual(t, sdkaction.EventComplete, last.Type)
	state, err := l.waits(nil)
	require.NoError(t, err)
	require.Equal(t, "succeeded", state)
}
