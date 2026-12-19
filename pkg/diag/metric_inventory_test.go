package diag

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/registry"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/telemetrytest"
	lifecyclepb "github.com/omniviewdev/plugin-sdk/proto/v1/lifecycle"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// sdkMetrics is how many metrics plugin-sdk registers in the same registry (sdk.rejections, sdk.streams, sdk.connection.transitions, sdk.panics). They count against the metric budget of the host.
const sdkMetrics = 4

// metricsOfTheCode is one metric the plugin registers: where the code names it, its instrument, unit and explicit buckets.
type codeMetric struct {
	instrument string
	unit       string
	// exponential is set for a histogram registered with ExpHistogram.
	exponential bool
}

// codeMetrics reads every sdkdiag.Default().Counter|Gauge|Histogram call of the plugin's source. A registration whose name or unit is not a literal fails the test: the inventory could not see it.
func codeMetrics(t *testing.T) map[string]codeMetric {
	t.Helper()
	found := map[string]codeMetric{}
	fset := token.NewFileSet()
	err := filepath.WalkDir("..", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			instrument := map[string]string{"Counter": "counter", "Gauge": "gauge", "Histogram": "histogram", "ExpHistogram": "histogram"}[sel.Sel.Name]
			def, isCall := sel.X.(*ast.CallExpr)
			if instrument == "" || !isCall {
				return true
			}
			defSel, ok := def.Fun.(*ast.SelectorExpr)
			if !ok || defSel.Sel.Name != "Default" {
				return true
			}
			if pkg, ok := defSel.X.(*ast.Ident); !ok || pkg.Name != "sdkdiag" {
				return true
			}
			literal := func(i int) string {
				if i >= len(call.Args) {
					return ""
				}
				lit, ok := call.Args[i].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					t.Errorf("%s: the name and unit of a metric must be string literals", fset.Position(call.Pos()))
					return ""
				}
				v, _ := strconv.Unquote(lit.Value)
				return v
			}
			if sel.Sel.Name == "Histogram" {
				t.Errorf("%s: histograms are exponential: use ExpHistogram", fset.Position(call.Pos()))
			}
			m := codeMetric{instrument: instrument, unit: literal(1), exponential: sel.Sel.Name == "ExpHistogram"}
			name := literal(0)
			if _, dup := found[name]; dup {
				t.Errorf("%s: metric %q is registered twice", fset.Position(call.Pos()), name)
			}
			found[name] = m
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// driveEveryMetric records at least one observation on every metric of the plugin.
func driveEveryMetric(t *testing.T) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer server.Close()
	client := &http.Client{Transport: Transport(nil)}
	resp, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	ConnectionChecked("conn-a", "CONNECTED")
	TokenRefresh("success")
	ClientBuild("success")
	PortForward("started")
	InformerSources(1)
	SourceSync(time.Second, "success")
	CatalogRefresh("success")
	CatalogRead(time.Millisecond, true, nil)
	RelationshipDeclaration(nil)
	LogsWatchRestart("watch_closed")
	DeclareNativeScan()
	ScanRequest(ScanNode)
	ScanVolume(ScanNode, 1, 1)
	WatchEvent("add")
	SourceQueueDepth(1)
	SourceEventDropped(DropQueueOverflow)
	WatchError(io.EOF)
	WatchError(apierrors.NewResourceExpired("too old"))
	addWatches(0)
}

func keyName(k lifecyclepb.DiagKey) string {
	return strings.ToLower(strings.TrimPrefix(k.String(), "DIAG_KEY_"))
}

// TestMetricInventoryIsDeclared holds telemetry/registry.yaml to the metrics the plugin registers: every metric of the code is declared with the same instrument, unit and buckets, none is declared that the code does not register, every series the code records carries only declared attributes, and the plugin leaves room for the SDK's own metrics.
func TestMetricInventoryIsDeclared(t *testing.T) {
	reg, err := registry.LoadFile(inventoryFragment)
	if err != nil {
		t.Fatal(err)
	}
	code := codeMetrics(t)
	for name, m := range code {
		declared, ok := reg.Metrics[name]
		if !ok {
			t.Errorf("metric %q is not declared in telemetry/registry.yaml", name)
			continue
		}
		if declared.Instrument != m.instrument || declared.Unit != m.unit {
			t.Errorf("metric %q is a %s in %s in the code, a %s in %s in telemetry/registry.yaml", name, m.instrument, m.unit, declared.Instrument, declared.Unit)
		}
		if declared.Exponential() != m.exponential || len(declared.Buckets) != 0 {
			t.Errorf("metric %q is exponential=%v in the code, exponential=%v with buckets %v in telemetry/registry.yaml", name, m.exponential, declared.Exponential(), declared.Buckets)
		}
		if m.instrument == "histogram" && m.unit != "ms" {
			t.Errorf("histogram %q is in %q; durations are in ms", name, m.unit)
		}
		if m.unit == "1" || m.unit == "s" || m.unit == "bytes" || m.unit == "{byte}" {
			t.Errorf("metric %q has the legacy unit %q", name, m.unit)
		}
		if !sdkdiag.ValidName(name) || !sdkdiag.ValidUnit(m.unit) {
			t.Errorf("metric %q (%s) would be rejected by the SDK and silently not recorded", name, m.unit)
		}
	}
	for name := range reg.Metrics {
		if _, ok := code[name]; !ok {
			t.Errorf("metric %q is declared in telemetry/registry.yaml, and no code registers it", name)
		}
	}

	driveEveryMetric(t)
	snapshot, truncated := sdkdiag.Default().SnapshotFor(v2Host)
	if truncated {
		t.Error("instruments dropped observations")
	}
	telemetrytest.AssertDiagnosticsBudget(t, snapshot, v2Host)
	seen := map[string]map[string]bool{}
	for _, metric := range snapshot {
		name := metric.GetName()
		if strings.HasPrefix(name, "omniview.plugin.self.sdk.") || strings.HasPrefix(name, sdkdiag.RuntimePrefix) {
			continue
		}
		declared, ok := reg.Metrics[name]
		if !ok {
			t.Errorf("the registry holds metric %q, which telemetry/registry.yaml does not declare", name)
			continue
		}
		if metric.GetUnit() != declared.Unit {
			t.Errorf("metric %q reports unit %q, declared %q", name, metric.GetUnit(), declared.Unit)
		}
		if seen[name] == nil {
			seen[name] = map[string]bool{}
		}
		for _, point := range metric.GetPoints() {
			for _, a := range point.GetAttrs() {
				seen[name][keyName(a.GetKey())] = true
				if attr, ok := reg.Attributes[keyName(a.GetKey())]; ok && !attr.AllowsValue(a.GetValue()) {
					t.Errorf("metric %q carries %s=%q, which telemetry/registry.yaml does not allow", name, keyName(a.GetKey()), a.GetValue())
				}
			}
		}
	}
	for name, declared := range reg.Metrics {
		var got []string
		for k := range seen[name] {
			got = append(got, k)
		}
		sort.Strings(got)
		want := slices.Clone(declared.Attributes)
		sort.Strings(want)
		if !slices.Equal(got, want) {
			t.Errorf("metric %q records attributes %v, telemetry/registry.yaml declares %v", name, got, want)
		}
	}
}

// TestMetricSlotBudget holds the plugin and the SDK's own metrics to the budget of every host: the 24 of a schema 1 host and the 32 of a schema 2 host that grants no more.
func TestMetricSlotBudget(t *testing.T) {
	reg, err := registry.LoadFile(inventoryFragment)
	if err != nil {
		t.Fatal(err)
	}
	for _, opts := range []sdkdiag.Options{{}, v2Host} {
		budget := telemetrytest.MetricBudget(opts)
		if n := len(reg.Metrics); n+sdkMetrics > budget {
			t.Errorf("schema %d: %d metrics and %d SDK metrics exceed the %d slots", opts.Schema, n, sdkMetrics, budget)
		}
	}
	for _, dropped := range []string{"api.calls", "connection.checks", "auth.token_refreshes", "client.builds", "native_scan.api_calls", "native_scan.pages", "native_scan.objects", "native_scan.scans", "native_scan.cancellations"} {
		if _, ok := reg.Metrics["omniview.plugin.self."+dropped]; ok {
			t.Errorf("%s was folded into another metric and must not come back", dropped)
		}
	}
}

func histogramPoint(t *testing.T, name string, attrs map[string]string) (count uint64, sum float64) {
	t.Helper()
	p := point(t, name, attrs)
	if p == nil {
		return 0, 0
	}
	return p.Count, p.Sum
}

// TestDurationsAreMilliseconds pins the unit conversion: a recorded duration lands in a histogram that is declared in ms, by its sum.
func TestDurationsAreMilliseconds(t *testing.T) {
	const name = "omniview.plugin.self.source.sync.duration"
	attrs := map[string]string{"outcome": "success"}
	c0, s0 := histogramPoint(t, name, attrs)
	SourceSync(2500*time.Millisecond, "success")
	c1, s1 := histogramPoint(t, name, attrs)
	if c1-c0 != 1 || s1-s0 != 2500 {
		t.Errorf("source sync of 2.5s grew count by %d and sum by %v, want 1 and 2500", c1-c0, s1-s0)
	}

	const read = "omniview.plugin.self.catalog.read.duration"
	rattrs := map[string]string{"cache": "hit", "outcome": "success"}
	c0, s0 = histogramPoint(t, read, rattrs)
	CatalogRead(1500*time.Microsecond, true, nil)
	c1, s1 = histogramPoint(t, read, rattrs)
	if c1-c0 != 1 || s1-s0 != 1.5 {
		t.Errorf("catalog read of 1.5ms grew count by %d and sum by %v, want 1 and 1.5", c1-c0, s1-s0)
	}
}

func TestAPIDurationCountsCallsByOperationAndOutcome(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(20 * time.Millisecond)
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	const name = "omniview.plugin.self.api.duration"
	reads := map[string]string{"operation": "read", "outcome": "ok"}
	deletes := map[string]string{"operation": "delete", "outcome": "client_error"}
	rc0, rs0 := histogramPoint(t, name, reads)
	dc0, _ := histogramPoint(t, name, deletes)
	client := &http.Client{Transport: Transport(nil)}
	get, _ := http.NewRequest(http.MethodGet, server.URL, nil)
	del, _ := http.NewRequest(http.MethodDelete, server.URL, nil)
	for _, req := range []*http.Request{get, del} {
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
	}
	rc1, rs1 := histogramPoint(t, name, reads)
	dc1, _ := histogramPoint(t, name, deletes)
	if rc1-rc0 != 1 || dc1-dc0 != 1 {
		t.Fatalf("calls counted: read %d, delete %d; want 1 and 1", rc1-rc0, dc1-dc0)
	}
	if took := rs1 - rs0; took < 20 || took > 5000 {
		t.Errorf("a call of at least 20ms was recorded as %v, which is not milliseconds", took)
	}
}

func counterValue(t *testing.T, name string, attrs map[string]string) float64 {
	t.Helper()
	if p := point(t, name, attrs); p != nil {
		return p.Value
	}
	return 0
}

func TestSourceEventsDroppedCountsEachReason(t *testing.T) {
	const name = "omniview.plugin.self.source.events_dropped"
	reasons := []string{DropQueueOverflow, DropUnexpectedType, DropUnexpectedTomb, "other"}
	before := map[string]float64{}
	for _, r := range reasons {
		before[r] = counterValue(t, name, map[string]string{"reason": r})
	}
	SourceEventDropped(DropQueueOverflow)
	SourceEventDropped(DropQueueOverflow)
	SourceEventDropped(DropUnexpectedType)
	SourceEventDropped(DropUnexpectedTomb)
	SourceEventDropped("pods/default/secret-pod is gone") // free text never becomes a label
	for r, want := range map[string]float64{DropQueueOverflow: 2, DropUnexpectedType: 1, DropUnexpectedTomb: 1, "other": 1} {
		if got := counterValue(t, name, map[string]string{"reason": r}) - before[r]; got != want {
			t.Errorf("reason %s grew by %v, want %v", r, got, want)
		}
	}
}

func TestWatchEventsAndQueueDepth(t *testing.T) {
	const name = "omniview.plugin.self.watch.events"
	kinds := map[string]string{"add": "added", "update": "modified", "delete": "deleted"}
	before := map[string]float64{}
	for _, event := range kinds {
		before[event] = counterValue(t, name, map[string]string{"event": event})
	}
	for kind := range kinds {
		WatchEvent(kind)
	}
	WatchEvent("sync") // not a handler of the plugin
	for _, event := range kinds {
		if got := counterValue(t, name, map[string]string{"event": event}) - before[event]; got != 1 {
			t.Errorf("event %s grew by %v, want 1", event, got)
		}
	}
	SourceQueueDepth(37)
	if got := counterValue(t, "omniview.plugin.self.source.queue.depth", map[string]string{"queue": "source_events"}); got != 37 {
		t.Errorf("queue depth = %v, want 37", got)
	}
}

func TestWatchErrorsAreClassifiedAndExpiryCountsARelist(t *testing.T) {
	const errorsName, relists = "omniview.plugin.self.watch.errors", "omniview.plugin.self.informer.relists"
	for _, tc := range []struct {
		err    error
		reason string
		relist bool
	}{
		{apierrors.NewResourceExpired("too old"), "expired", true},
		{apierrors.NewTimeoutError("slow", 1), "unavailable", false},
		{apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "secret-pod", errors.New("no")), "denied", false},
		{io.ErrUnexpectedEOF, "eof", false},
		{context.Canceled, "canceled", false},
		{errors.New("pods/default/secret-pod: boom"), "other", false},
	} {
		attrs := map[string]string{"reason_class": tc.reason}
		errs0, rel0 := counterValue(t, errorsName, attrs), counterValue(t, relists, attrs)
		WatchError(tc.err)
		if got := counterValue(t, errorsName, attrs) - errs0; got != 1 {
			t.Errorf("%v: watch.errors{%s} grew by %v, want 1", tc.err, tc.reason, got)
		}
		wantRelist := 0.0
		if tc.relist {
			wantRelist = 1
		}
		if got := counterValue(t, relists, attrs) - rel0; got != wantRelist {
			t.Errorf("%v: informer.relists{%s} grew by %v, want %v", tc.err, tc.reason, got, wantRelist)
		}
	}
}
