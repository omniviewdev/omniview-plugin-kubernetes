package logbridge

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"log/slog"
	"os"
	"strings"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/log/logtest"
	chart3 "helm.sh/helm/v3/pkg/chart"
	util3 "helm.sh/helm/v3/pkg/chartutil"
	engine3 "helm.sh/helm/v3/pkg/engine"
	sorting3 "helm.sh/helm/v3/pkg/releaseutil"
	common4 "helm.sh/helm/v4/pkg/chart/common"
	coalesce4 "helm.sh/helm/v4/pkg/chart/common/util"
	chart4 "helm.sh/helm/v4/pkg/chart/v2"
	util4 "helm.sh/helm/v4/pkg/chart/v2/util"
	engine4 "helm.sh/helm/v4/pkg/engine"
	sorting4 "helm.sh/helm/v4/pkg/release/v1/util"
)

// Every path by which Helm writes to the log of the process, with a secret in what it can quote.
func helmSpeaks() {
	defaults := map[string]any{"password": "canary", "group": map[string]any{"a": "b"}, "global": "canary"}
	values := map[string]any{"password": map[string]any{"deep": "canary"}, "group": "canary\ncanary", "global": map[string]any{"a": "canary"}, "sub": "canary"}
	job := map[string]string{"a.yaml": "kind: Job\nmetadata: {name: a, annotations: {helm.sh/hook: canary}}\n"}
	// Printed with log.
	three := &chart3.Chart{Metadata: &chart3.Metadata{Name: "web", Dependencies: []*chart3.Dependency{{Name: "canary", Condition: "password"}}}, Values: defaults}
	three.AddDependency(&chart3.Chart{Metadata: &chart3.Metadata{Name: "canary"}, Values: map[string]any{}})
	_, _ = util3.CoalesceValues(three, values)
	_, _ = util3.MergeValues(three, values)
	table := map[string]any{"group": map[string]any{"a": "canary"}}
	util3.CoalesceTables(map[string]any{"group": "text"}, table)
	util3.CoalesceTables(table, map[string]any{"group": "canary"})
	util3.MergeTables(table, map[string]any{"group": "canary"})
	_ = util3.ProcessDependencies(three, map[string]any{"password": "canary"})
	_, _, _ = sorting3.SortManifests(job, nil, sorting3.InstallOrder)
	lint3 := engine3.Engine{LintMode: true}
	_, _ = lint3.Render(&chart3.Chart{Metadata: &chart3.Metadata{Name: "web"}, Templates: []*chart3.File{{Name: "a", Data: []byte(`{{ fail "canary" }}{{ required "canary" nil }}`)}}}, util3.Values{})
	// Printed with log and slog.
	four := &chart4.Chart{Metadata: &chart4.Metadata{Name: "web", Dependencies: []*chart4.Dependency{{Name: "canary", Condition: "password"}}}, Values: defaults}
	four.AddDependency(&chart4.Chart{Metadata: &chart4.Metadata{Name: "canary"}, Values: map[string]any{}})
	_, _ = coalesce4.CoalesceValues(four, values)
	_, _ = coalesce4.MergeValues(four, values)
	coalesce4.CoalesceTables(map[string]any{"group": "text"}, table)
	coalesce4.CoalesceTables(table, map[string]any{"group": "canary"})
	coalesce4.MergeTables(table, map[string]any{"group": "canary"})
	_ = util4.ProcessDependencies(four, map[string]any{"password": "canary"})
	_, _, _ = sorting4.SortManifests(job, nil, sorting4.InstallOrder)
	lint4 := engine4.Engine{LintMode: true}
	_, _ = lint4.RenderWithContext(context.Background(), &chart4.Chart{Metadata: &chart4.Metadata{Name: "web"}, Templates: []*common4.File{{Name: "a", Data: []byte(`{{ fail "canary" }}{{ required "canary" nil }}`)}}}, common4.Values{})
}

func TestHelmNeverWritesAValueToTheLog(t *testing.T) {
	stdout, stderr := os.Stdout, os.Stderr
	former, flags := log.Writer(), log.Flags()
	var plain bytes.Buffer
	log.SetOutput(&plain)
	helmSpeaks()
	if n := strings.Count(plain.String(), "canary"); n < 14 {
		t.Fatalf("Helm said the secret %d times only, so this test sees too little:\n%s", n, plain.String())
	}
	log.SetOutput(former)
	for name, install := range map[string]func() func(){
		"alone":                Install,
		"after another writer": func() func() { log.SetOutput(io.Discard); return Install() },
		"twice":                func() func() { first := Install(); second := Install(); return func() { second(); first() } },
	} {
		t.Run(name, func(t *testing.T) {
			sink := &logtest.RecordingSink{}
			logging.SetDefault(logging.New(logging.Config{Name: "plugin", Level: logging.NewLevelController(logging.LevelDebug), Backend: logging.NewSinkBackend(sink)}))
			defer logging.SetDefault(nil)
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			os.Stdout, os.Stderr = w, w
			restore := install()
			helmSpeaks()
			log.Print("of the plugin")
			slog.Info("of the plugin too")
			restore()
			os.Stdout, os.Stderr = stdout, stderr
			_ = w.Close()
			printed, _ := io.ReadAll(r)
			if strings.Contains(string(printed), "canary") {
				t.Errorf("printed: %s", printed)
			}
			var others int
			for _, record := range sink.Records() {
				if strings.Contains(record.Message, "of the plugin") {
					others++
				}
				if text := fmt.Sprint(record.Message, record.Fields); strings.Contains(text, "canary") {
					t.Errorf("the log has: %s", text)
				}
			}
			if others != 2 {
				t.Errorf("%d of 2 other lines are in the log", others)
			}
		})
	}
	log.SetOutput(former)
	log.SetFlags(flags)
}
