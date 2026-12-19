package logbridge

import (
	"errors"
	"log"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/log/logtest"
	"github.com/stretchr/testify/require"
	"k8s.io/klog/v2"
)

func installSDKLogger(t *testing.T, level logging.Level) *logtest.RecordingSink {
	t.Helper()
	sink := &logtest.RecordingSink{}
	logging.SetDefault(logging.New(logging.Config{
		Name:    "plugin",
		Level:   logging.NewLevelController(level),
		Backend: logging.NewSinkBackend(sink),
	}))
	t.Cleanup(func() { logging.SetDefault(nil) })
	t.Cleanup(Install())
	return sink
}

func fieldMap(r logging.Record) map[string]any {
	out := make(map[string]any, len(r.Fields))
	for _, f := range r.Fields {
		out[f.Key] = f.Value
	}
	return out
}

func TestKlogInfoReachesSDKLogger(t *testing.T) {
	sink := installSDKLogger(t, logging.LevelInfo)

	klog.InfoS("watch restarted", "attempt", 2)

	recs := sink.Records()
	require.Len(t, recs, 1)
	require.Equal(t, logging.LevelInfo, recs[0].Level)
	require.Equal(t, "watch restarted", recs[0].Message)
	require.EqualValues(t, 2, fieldMap(recs[0])["attempt"])
}

func TestKlogErrorKeepsGoTypeNotText(t *testing.T) {
	sink := installSDKLogger(t, logging.LevelInfo)

	klog.ErrorS(errors.New("pods \"payments-db-0\" is forbidden"), "reflector failed")

	recs := sink.Records()
	require.Len(t, recs, 1)
	require.Equal(t, logging.LevelWarn, recs[0].Level)
	f := fieldMap(recs[0])
	require.Equal(t, "*errors.errorString", f["error_type"])
	for _, v := range f {
		require.NotContains(t, v, "payments-db-0")
	}
	require.NotContains(t, recs[0].Message, "payments-db-0")
}

func TestKlogNamedLoggerAndValues(t *testing.T) {
	sink := installSDKLogger(t, logging.LevelInfo)

	klog.Background().WithName("reflector").WithValues("kind", "Pod").Info("listing")

	recs := sink.Records()
	require.Len(t, recs, 1)
	require.Equal(t, "plugin.reflector", recs[0].Logger)
	require.Equal(t, "Pod", fieldMap(recs[0])["kind"])
}

func TestStdLogReachesSDKLogger(t *testing.T) {
	sink := installSDKLogger(t, logging.LevelInfo)

	log.Printf("legacy line %d", 7)

	recs := sink.Records()
	require.Len(t, recs, 1)
	require.Equal(t, logging.LevelInfo, recs[0].Level)
	require.Equal(t, "legacy line 7", recs[0].Message)
	require.Equal(t, "stdlog", fieldMap(recs[0])["source"])
}

func TestInstallRestoreDetaches(t *testing.T) {
	sink := &logtest.RecordingSink{}
	logging.SetDefault(logging.New(logging.Config{Backend: logging.NewSinkBackend(sink)}))
	t.Cleanup(func() { logging.SetDefault(nil) })

	restore := Install()
	restore()
	log.SetOutput(&discard{})
	t.Cleanup(func() { log.SetOutput(log.Writer()) })
	klog.SetOutput(&discard{})
	klog.Info("after restore")

	require.Empty(t, sink.Records())
}

type discard struct{}

func (*discard) Write(p []byte) (int, error) { return len(p), nil }
