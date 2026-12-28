// Package logbridge routes klog and Go's standard log package through the
// plugin SDK's logger, so client-go output reaches the same sink, level and
// redaction as every other plugin log line. The zap global logger has its own
// bridge in package zapbridge.
package logbridge

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"runtime"
	"strings"

	"github.com/go-logr/logr"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"k8s.io/klog/v2"
)

// Install sends klog and std log output to the SDK default logger
// (logging.Default). It must run after the SDK has installed its logger
// (sdk.NewPlugin). The returned function restores klog and std log.
func Install() func() {
	prevWriter, prevFlags := log.Writer(), log.Flags()
	// Contextual logging lets klog.FromContext and klog.Background loggers
	// keep their names and values instead of falling back to the global logger.
	klog.SetLoggerWithOptions(logr.New(&sink{resolve: logging.Default}), klog.ContextualLogger(true))
	log.SetFlags(0)
	log.SetOutput(&stdWriter{resolve: logging.Default})
	return func() {
		klog.ClearLogger()
		log.SetOutput(prevWriter)
		log.SetFlags(prevFlags)
	}
}

// sink is a logr.LogSink over the SDK logger. klog verbosity V(0) maps to
// Info and enabled higher levels to Debug. Contextual loggers call this sink
// directly, bypassing klog's -v check. The logger is resolved on every call so a
// later logging.SetDefault applies.
type sink struct {
	resolve func() logging.Logger
	name    string
	kv      []any
}

func (s *sink) Init(logr.RuntimeInfo) {}

func (s *sink) logger() logging.Logger {
	l := s.resolve()
	if s.name != "" {
		l = l.Named(s.name)
	}
	return l
}

func levelOf(v int) logging.Level {
	if v <= 0 {
		return logging.LevelInfo
	}
	return logging.LevelDebug
}

func (s *sink) Enabled(v int) bool {
	// client-go formats request and response bodies at V(8). Never enable
	// those, even if the process verbosity exceeds the plugin's settings.
	if v >= 8 || (v > 0 && !klog.V(klog.Level(v)).Enabled()) {
		return false
	}
	return s.logger().Enabled(context.Background(), levelOf(v))
}

func (s *sink) Info(v int, msg string, kv ...any) {
	s.logger().Log(context.Background(), levelOf(v), msg, fields(s.kv, kv)...)
}

// Error logs at Warn. client-go reports retried and recoverable failures
// through klog.Error, and the plugin surfaces real failures itself. The error
// text can carry resource names and URLs, so only its Go type is kept.
func (s *sink) Error(err error, msg string, kv ...any) {
	f := fields(s.kv, kv)
	if err != nil {
		f = append(f, logging.String("error_type", fmt.Sprintf("%T", err)))
	}
	s.logger().Log(context.Background(), logging.LevelWarn, msg, f...)
}

func (s *sink) WithValues(kv ...any) logr.LogSink {
	next := *s
	next.kv = append(append([]any(nil), s.kv...), kv...)
	return &next
}

func (s *sink) WithName(name string) logr.LogSink {
	next := *s
	if s.name != "" {
		name = s.name + "." + name
	}
	next.name = name
	return &next
}

func fields(base, kv []any) []logging.Field {
	all := make([]logging.Field, 0, (len(base)+len(kv)+1)/2)
	for _, list := range [][]any{base, kv} {
		for i := 0; i < len(list); i += 2 {
			if i+1 >= len(list) {
				all = append(all, logging.Any("arg", list[i]))
				break
			}
			key, ok := list[i].(string)
			if !ok {
				key = fmt.Sprint(list[i])
			}
			all = append(all, logging.Any(key, list[i+1]))
		}
	}
	return all
}

// stdWriter writes each std log line as one Info record.
type stdWriter struct {
	resolve func() logging.Logger
}

func (w *stdWriter) Write(p []byte) (int, error) {
	if function := ofHelm(); function != "" {
		w.resolve().Log(context.Background(), logging.LevelInfo, "Helm wrote a message, which can quote a value and is left out", logging.String("source", "helm"), logging.String("function", function))
		return len(p), nil
	}
	msg := string(bytes.TrimRight(p, "\r\n"))
	if msg != "" {
		w.resolve().Log(context.Background(), logging.LevelInfo, msg, logging.String("source", "stdlog"))
	}
	return len(p), nil
}

// ofHelm names the function of Helm that a line comes from, or nothing. Helm quotes values of releases in what it prints
// with log and with slog, which writes through log. It is recognized by who calls and not by the text, so that another
// version of Helm cannot say something new. It is asked here, in the last writer, so nothing can be installed past it.
func ofHelm() string {
	var callers [32]uintptr
	frames := runtime.CallersFrames(callers[:runtime.Callers(3, callers[:])])
	for {
		frame, more := frames.Next()
		if !strings.HasPrefix(frame.Function, "log.") && !strings.HasPrefix(frame.Function, "log/slog.") {
			if name, ok := strings.CutPrefix(frame.Function, "helm.sh/helm/"); ok {
				return name
			}
			return ""
		}
		if !more {
			return ""
		}
	}
}
