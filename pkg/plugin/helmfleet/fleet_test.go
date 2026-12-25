package helmfleet

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"
)

func indexOf(t *testing.T, charts ...*chart.Metadata) *repo.IndexFile {
	t.Helper()
	index := repo.NewIndexFile()
	for _, m := range charts {
		m.APIVersion = "v2"
		if err := index.MustAdd(m, m.Name+".tgz", "https://unused.invalid", ""); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(t.TempDir(), "index.yaml")
	if err := index.WriteFile(path, 0o600); err != nil {
		t.Fatal(err)
	}
	read, err := repo.LoadIndexFile(path) // As the plugin has it: Helm sorts and checks it.
	if err != nil {
		t.Fatal(err)
	}
	return read
}

func TestTheStepToTheNewestVersion(t *testing.T) {
	index := indexOf(t,
		&chart.Metadata{Name: "shop", Version: "1.9.0"}, &chart.Metadata{Name: "shop", Version: "1.10.2", AppVersion: "7"}, &chart.Metadata{Name: "shop", Version: "2.0.0-rc.1"},
		&chart.Metadata{Name: "built", Version: "1.0.1+build-7"},
		&chart.Metadata{Name: "early", Version: "0.1.0-alpha"},
		&chart.Metadata{Name: "old", Version: "1.0.0"}, &chart.Metadata{Name: "old", Version: "1.0.1", Deprecated: true},
		&chart.Metadata{Name: "back", Version: "1.0.0", Deprecated: true}, &chart.Metadata{Name: "back", Version: "1.0.1"},
	)
	for _, c := range []struct {
		name, version string
		want          entry
	}{
		{"shop", "2.0.0-beta.1", entry{newest: "1.10.2", app: "7", step: preRelease}}, // There is a newer one, and it is no release.
		{"shop", "1.10.1", entry{newest: "1.10.2", app: "7", step: patch}},
		{"shop", "1.9.0", entry{newest: "1.10.2", app: "7", step: minor, listed: true}},
		{"shop", "0.9.0", entry{newest: "1.10.2", app: "7", step: major}},
		{"shop", "1.10.2", entry{newest: "1.10.2", app: "7", step: current, listed: true}},
		{"shop", "2.0.0-rc.1", entry{newest: "1.10.2", app: "7", step: current, listed: true}},
		{"shop", "1.10.2-rc.1", entry{newest: "1.10.2", app: "7", step: patch}},
		{"shop", "1.10.2+other", entry{newest: "1.10.2", app: "7", step: current}},
		{"shop", "main", entry{newest: "1.10.2", app: "7", step: unknown}},
		{"built", "1.0.0", entry{newest: "1.0.1+build-7", step: patch}}, // The dash is in the build, so it is no pre-release.
		{"early", "0.0.9", entry{step: preRelease}},
		{"old", "1.0.0", entry{newest: "1.0.1", step: patch, deprecated: true, listed: true}},
		{"back", "1.0.1", entry{newest: "1.0.1", step: current, listed: true}},
	} {
		if got, ok := look(index.Entries[c.name], installed{c.name, c.version, ""}); !ok || got != c.want {
			t.Errorf("%s %s: %+v, want %+v", c.name, c.version, got, c.want)
		}
	}
	if _, ok := look(index.Entries["stranger"], installed{"stranger", "1.0.0", ""}); ok {
		t.Error("a chart that no index names was found")
	}
}

// Two charts can have one name and one version. The app that they run tells them apart, where both say it.
func TestAnotherAppUnderTheSameVersionIsAnotherChart(t *testing.T) {
	index := indexOf(t, &chart.Metadata{Name: "web", Version: "1.0.0", AppVersion: "7"}, &chart.Metadata{Name: "bare", Version: "1.0.0"})
	for _, c := range []struct {
		name, app string
		listed    bool
	}{{"web", "7", true}, {"web", "", true}, {"web", "8", false}, {"bare", "8", true}} {
		if got, _ := look(index.Entries[c.name], installed{c.name, "1.0.0", c.app}); got.listed != c.listed {
			t.Errorf("%s with app %q: listed %v", c.name, c.app, got.listed)
		}
	}
}

func TestOnlyTheRepositoryThatIsAskedAnswers(t *testing.T) {
	index := indexOf(t, &chart.Metadata{Name: "shop", Version: "1.1.0"})
	fetched := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	var asked []string
	formerly := 0
	registration := Registration(resource.Registration[struct{}]{Action: func(context.Context, *struct{}, resource.ActionRequest) (resource.Value, error) {
		formerly++
		return resource.Value{}, nil
	}}, func(_ context.Context, name string) (*repo.IndexFile, time.Time, error) {
		asked = append(asked, name)
		if name != "lab" {
			return nil, time.Time{}, resource.NewError("NOT_FOUND", "No repository of this name is configured.")
		}
		return index, fetched, nil
	})
	ask := func(repository, action string, input any) (map[string]any, error) {
		value, err := resource.ValueFromNative(input)
		if err != nil {
			t.Fatal(err)
		}
		// No client: the action has nothing to read a cluster with.
		answer, err := registration.Action(t.Context(), nil, resource.ActionRequest{Action: action, Input: value, Reference: resource.ResourceReference{Address: resource.ResourceAddress{ID: repository}}})
		if err != nil || action != CompareAction {
			return nil, err
		}
		native, err := resource.NativeFromValue(answer)
		if err != nil {
			t.Fatal(err)
		}
		return native.(map[string]any)["data"].(map[string]any), nil
	}
	named := func(names ...string) map[string]any {
		var charts []any
		for _, name := range names {
			charts = append(charts, map[string]any{"name": name, "version": "1.0.0"})
		}
		return map[string]any{"charts": charts}
	}
	data, err := ask("lab", CompareAction, named("stranger", "shop"))
	if err != nil {
		t.Fatal(err)
	}
	charts := data["charts"].([]any)
	if len(charts) != 1 || charts[0].(map[string]any)["step"] != "minor" || charts[0].(map[string]any)["at"] != int64(1) || data["refreshed"] != "2026-12-24T09:00:00Z" {
		t.Fatalf("%v", data)
	}
	if _, err := ask("other", CompareAction, named("shop")); resource.ErrorCode(err) != "NOT_FOUND" {
		t.Fatal(err)
	}
	many := make([]string, maxCharts+1)
	for i := range many {
		many[i] = fmt.Sprintf("c%d", i)
	}
	for _, input := range []any{map[string]any{}, named(), named(many...), named(""), map[string]any{"charts": []any{"shop"}}} {
		if _, err := ask("lab", CompareAction, input); resource.ErrorCode(err) != "INVALID_REQUEST" {
			t.Errorf("%v", err)
		}
	}
	if len(asked) != 2 {
		t.Errorf("a request that is refused read an index: %v", asked)
	}
	if _, err := ask("lab", "list-charts", nil); err != nil || formerly != 1 {
		t.Fatalf("%d %v", formerly, err)
	}
}
