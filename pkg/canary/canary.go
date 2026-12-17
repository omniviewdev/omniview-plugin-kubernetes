//go:build canary

// Package canary is the shared harness of the canary leak tests (plan item E11, local M0 version).
//
// A canary test drives real plugin code with canary identifiers (Context, Namespace, Pod, ...) and then
// calls Recorder.Assert, which fails the test if the substring "canary" (any case) appears in a recorded
// span (name, attributes, events and their attributes, status description, links, scope) or in a log
// record at Warn level or above (logger name, message, every field; errors rendered with Error()).
// Debug and Info lines may carry the identifiers: they stay on the machine.
//
// The package and the tests that use it build only with the canary tag:
//
//	make canary                     # or
//	go test -tags canary -race -run Canary ./...
package canary

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/log/logtest"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.uber.org/zap"

	"github.com/omniview/kubernetes/pkg/plugin/zapbridge"
)

// The canary identifiers. Every one contains Marker.
const (
	Marker     = "canary"
	Context    = "ctx-canary-q7" // kube context and connection id
	Namespace  = "ns-canary-q7"
	Pod        = "pod-canary-q7"
	Node       = "node-canary-q7"
	Secret     = "secret-canary-q7"
	SecretKey  = "key-canary-q7"
	SecretVal  = "val-canary-q7"
	Deployment = "deploy-canary-q7"
	ConfigMap  = "cm-canary-q7"
	Service    = "svc-canary-q7"
	Container  = "container-canary-q7"
	HelmRepo   = "repo-canary-q7"
	Release    = "release-canary-q7"
	Home       = "/home/canaryuser"
	Kubeconfig = Home + "/.kube/config"
)

// Contains reports whether s holds the marker, in any case.
func Contains(s string) bool { return strings.Contains(strings.ToLower(s), Marker) }

// Recorder captures every span and log record written while it is installed.
type Recorder struct {
	spans *tracetest.SpanRecorder
	logs  *logtest.RecordingSink
}

// Stats counts what Assert looked at.
type Stats struct {
	Spans      int // spans checked (started, ended or not)
	Shipped    int // log records at Warn or above, checked
	LocalHits  int // Debug/Info records that carry a canary (allowed; proves the canaries reached the code)
	LocalTotal int // Debug/Info records in all
	Upstream   int // shipped records whose only canary is in a field the plugin SDK adds (see sdkOwnedFields)
}

// sdkOwnedFields are log fields that the plugin SDK (github.com/omniviewdev/plugin-sdk), not this plugin, adds to a
// record: its PluginContext log enricher (pkg/types/context.go) puts connection_id on every line whose context carries a
// PluginContext, and its resource controller logs connection_id on its own Warn/Error lines (controller_lifecycle.go,
// controller_acquisition.go). The plugin never writes the key. A canary found only there is an upstream leak: it is
// reported, and it fails the test only with CANARY_STRICT=1, so that this suite guards the plugin's own code.
var sdkOwnedFields = map[string]bool{"connection_id": true}

var installMu sync.Mutex

// Install replaces the global tracer provider, the SDK default logger (at Debug, so every line is
// recorded) and zap's globals (bridged to that logger, as main does) for the duration of the test.
// Tests that install it must not run in parallel with each other.
func Install(t testing.TB) *Recorder {
	t.Helper()
	installMu.Lock()
	r := &Recorder{spans: tracetest.NewSpanRecorder(), logs: &logtest.RecordingSink{}}

	previousProvider := otel.GetTracerProvider()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(r.spans))
	otel.SetTracerProvider(provider)

	previousLogger := logging.Default()
	logging.SetDefault(logging.New(logging.Config{
		Name:    "test",
		Level:   logging.NewLevelController(logging.LevelDebug),
		Backend: logging.NewSinkBackend(r.logs),
	}))
	restoreZap := zap.ReplaceGlobals(zap.New(zapbridge.NewCore(logging.Default)))

	t.Cleanup(func() {
		defer installMu.Unlock()
		restoreZap()
		logging.SetDefault(previousLogger)
		otel.SetTracerProvider(previousProvider)
		_ = provider.Shutdown(context.Background())
	})
	return r
}

// Sugar is a zap logger that writes to the recorder, for code that takes an injected logger.
func (r *Recorder) Sugar() *zap.SugaredLogger { return zap.S() }

// Reset forgets what was recorded so far.
func (r *Recorder) Reset() {
	r.spans.Reset()
	r.logs.Reset()
}

// Assert fails t for every span or shipped log record that carries a canary and returns what it checked.
func (r *Recorder) Assert(t testing.TB) Stats {
	t.Helper()
	var stats Stats
	spanNames, shippedMessages := map[string]int{}, map[string]int{}
	for _, span := range r.spans.Started() {
		spanNames[span.Name()]++
		stats.Spans++
		if leak := spanLeak(span); leak != "" {
			t.Errorf("canary leaked into span %q: %s", span.Name(), leak)
		}
	}
	for _, record := range r.logs.Records() {
		text := RecordText(record)
		if record.Level < logging.LevelWarn {
			stats.LocalTotal++
			if Contains(text) {
				stats.LocalHits++
			}
			continue
		}
		stats.Shipped++
		shippedMessages[record.Message]++
		if !Contains(text) {
			continue
		}
		if Contains(RecordText(withoutSDKFields(record))) {
			t.Errorf("canary leaked into a shipped %s log line: %s", record.Level, text)
			continue
		}
		stats.Upstream++
		if os.Getenv("CANARY_STRICT") != "" {
			t.Errorf("canary leaked into a shipped %s log line through a plugin SDK field: %s", record.Level, text)
		} else {
			t.Logf("upstream (plugin SDK) leak, not failing without CANARY_STRICT=1: %s", text)
		}
	}
	t.Logf("canary: checked %d spans and %d shipped (>= Warn) log records (%d with an upstream SDK leak); %d of %d local Debug/Info records carry a canary",
		stats.Spans, stats.Shipped, stats.Upstream, stats.LocalHits, stats.LocalTotal)
	t.Logf("canary: spans checked: %s", summary(spanNames))
	t.Logf("canary: shipped lines checked: %s", summary(shippedMessages))
	addTotal(stats)
	return stats
}

// RequireSome fails t unless the recorder saw at least one span or shipped record, so a test that
// exercised nothing does not pass silently.
func (s Stats) RequireSome(t testing.TB) {
	t.Helper()
	if s.Spans+s.Shipped == 0 {
		t.Fatalf("canary: nothing was recorded; the test did not reach instrumented code")
	}
}

func summary(counts map[string]int) string {
	keys := make([]string, 0, len(counts))
	for key := range counts {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	parts := make([]string, len(keys))
	for i, key := range keys {
		parts[i] = fmt.Sprintf("%q x%d", key, counts[key])
	}
	return strings.Join(parts, "; ")
}

func withoutSDKFields(record logging.Record) logging.Record {
	kept := record.Fields[:0:0]
	for _, field := range record.Fields {
		if !sdkOwnedFields[field.Key] {
			kept = append(kept, field)
		}
	}
	record.Fields = kept
	return record
}

func spanLeak(span sdktrace.ReadOnlySpan) string {
	var leaks []string
	check := func(where, value string) {
		if Contains(value) {
			leaks = append(leaks, fmt.Sprintf("%s=%q", where, value))
		}
	}
	checkAttrs := func(where string, attrs []attribute.KeyValue) {
		for _, attr := range attrs {
			check(where+"."+string(attr.Key), string(attr.Key)+"="+attr.Value.Emit())
		}
	}
	check("name", span.Name())
	check("scope", span.InstrumentationScope().Name)
	checkAttrs("attr", span.Attributes())
	for _, event := range span.Events() {
		check("event", event.Name)
		checkAttrs("event["+event.Name+"]", event.Attributes)
	}
	check("status", span.Status().Description)
	for _, link := range span.Links() {
		checkAttrs("link", link.Attributes)
	}
	return strings.Join(leaks, ", ")
}

// RecordText renders a record as one line: logger, message and every field, errors by Error() and by %+v.
func RecordText(record logging.Record) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[%s] %s: %s", record.Logger, record.Level, record.Message)
	for _, field := range record.Fields {
		fmt.Fprintf(&b, " %s=%s", field.Key, valueText(field.Value))
	}
	return b.String()
}

func valueText(value any) string {
	if err, ok := value.(error); ok && err != nil {
		text := err.Error()
		if verbose := fmt.Sprintf("%+v", err); verbose != text {
			text += " | " + verbose
		}
		return text
	}
	return fmt.Sprintf("%+v", value)
}

var (
	totalsMu sync.Mutex
	totals   Stats
)

func addTotal(s Stats) {
	totalsMu.Lock()
	defer totalsMu.Unlock()
	totals.Spans += s.Spans
	totals.Shipped += s.Shipped
	totals.LocalHits += s.LocalHits
	totals.LocalTotal += s.LocalTotal
	totals.Upstream += s.Upstream
}

// Totals is the sum of every Assert in this test binary.
func Totals() Stats {
	totalsMu.Lock()
	defer totalsMu.Unlock()
	return totals
}
