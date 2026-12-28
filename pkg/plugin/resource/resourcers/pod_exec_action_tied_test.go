package resourcers

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	kubecommand "k8s.io/apimachinery/pkg/util/remotecommand"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// anyGate admits every connection.
type anyGate struct{}

func (anyGate) AdmitFileIdentity(string) (uint64, error) { return 0, nil }

// scopeOf is a hold whose scope is, or is not, marked as tied to its connection.
type scopeOf struct {
	leasedHold
	marked bool
}

func (h *scopeOf) Scope(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := h.leasedHold.Scope(parent)
	if h.marked {
		ctx = tie.Mark(ctx, tie.Session{Connection: "connection"})
	}
	return ctx, cancel
}

// The command of an exec action opens an upgraded stream, which the plugin opens only for a context that is tied to the identity of its
// connection: the scope that the generation's hold gives it. A hold that gives another context gets the action refused before anything is sent.
func TestAnExecActionOpensItsStreamOnlyInTheScopeThatTheGenerationGives(t *testing.T) {
	var execs atomic.Int32
	client := newPodExecHTTPClient(t, func(w http.ResponseWriter, _ *http.Request) {
		execs.Add(1)
		http.Error(w, "no upgrade here", http.StatusBadRequest)
	}, nil)
	utils.SetFileIdentityGate(anyGate{})
	t.Cleanup(func() { utils.SetFileIdentityGate(nil) })
	run := func(hold clients.CredentialHold) error {
		client.Credential = hold
		request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"true"}, "timeoutSeconds": int64(5)})
		request.Reference.Address.Type = "k8s:/pods"
		_, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), client, request)
		return err
	}

	err := run(&scopeOf{marked: false})
	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resource.ErrorCode(err))
	assert.Zero(t, execs.Load(), "nothing was sent")

	err = run(&scopeOf{marked: true})
	assert.True(t, apierrors.IsBadRequest(err), "a definitive rejection remains a rejection")
	assert.EqualValues(t, 1, execs.Load(), "in the scope that the generation gives, exactly one upgrade is requested")
}

// The stream of an exec action does not go through the client that asks before each write, so the action asks before it starts.
func TestAnExecActionDoesNotStartOnClientsThatMayNotWrite(t *testing.T) {
	var execs atomic.Int32
	client := newPodExecHTTPClient(t, func(w http.ResponseWriter, _ *http.Request) {
		execs.Add(1)
		http.Error(w, "no upgrade here", http.StatusBadRequest)
	}, nil)
	client.WriteRefusal = func() error {
		return resource.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
	}
	request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"true"}, "timeoutSeconds": int64(5)})
	request.Reference.Address.Type = "k8s:/pods"

	_, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), client, request)

	assert.Equal(t, "CONFLICT", resource.ErrorCode(err))
	assert.Zero(t, execs.Load(), "nothing was sent")
}

func TestPodExecSendsOnePOSTWithoutRedirectOrFallback(t *testing.T) {
	const command = "private-command-argument"
	const response = "private-server-response"
	var redirected atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(destination.Close)
	for _, failure := range []string{"redirect", "invalid upgrade", "lost response"} {
		t.Run(failure, func(t *testing.T) {
			var execs atomic.Int32
			client := newPodExecHTTPClient(t, func(w http.ResponseWriter, r *http.Request) {
				execs.Add(1)
				assert.Equal(t, http.MethodPost, r.Method)
				assert.Equal(t, []string{"printf", command}, r.URL.Query()["command"])
				assert.Equal(t, "Bearer "+podExecTestToken, r.Header.Get("Authorization"))
				switch failure {
				case "redirect":
					w.Header().Set("Location", destination.URL+"/"+response)
					w.WriteHeader(http.StatusTemporaryRedirect)
					_, _ = io.WriteString(w, response)
				case "invalid upgrade":
					w.Header().Set("Connection", "Upgrade")
					w.Header().Set("Upgrade", response)
					w.WriteHeader(http.StatusSwitchingProtocols)
				case "lost response":
					conn, _, err := w.(http.Hijacker).Hijack()
					if assert.NoError(t, err) {
						_ = conn.Close()
					}
				}
			}, nil)
			request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"printf", command}, "timeoutSeconds": int64(5)})
			request.Reference.Address.Type = "k8s:/pods"
			core, observed := observer.New(zap.InfoLevel)
			_, err := NewPodResourcer(zap.New(core).Sugar()).ExecuteAction(t.Context(), client, request)
			var unknown interface{ ActionOutcomeUnknown() bool }
			require.ErrorAs(t, err, &unknown)
			assert.True(t, unknown.ActionOutcomeUnknown())
			assert.Equal(t, "PARTIAL_RESULT", resource.ErrorCode(err))
			assert.EqualValues(t, 1, execs.Load())
			assert.Zero(t, redirected.Load(), "a redirect must not open a second connection")
			logs := observed.All()
			require.Len(t, logs, 1)
			public := err.Error() + logs[0].Message + fmt.Sprint(logs[0].ContextMap())
			for _, secret := range []string{command, response, podExecTestToken, destination.URL} {
				assert.NotContains(t, public, secret)
			}
		})
	}
}

func TestPodExecReturnsKnownExitFromSPDY(t *testing.T) {
	client := newPodExecHTTPClient(t, func(w http.ResponseWriter, r *http.Request) {
		if _, err := httpstream.Handshake(r, w, []string{kubecommand.StreamProtocolV4Name}); !assert.NoError(t, err) {
			return
		}
		streams := make(chan httpstream.Stream, 3)
		conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(s httpstream.Stream, _ <-chan struct{}) error {
			streams <- s
			return nil
		})
		if !assert.NotNil(t, conn) {
			return
		}
		defer func() { _ = conn.Close() }()
		for range 3 {
			var stream httpstream.Stream
			select {
			case stream = <-streams:
			case <-conn.CloseChan():
				return
			case <-t.Context().Done():
				return
			}
			switch stream.Headers().Get(corev1.StreamType) {
			case corev1.StreamTypeStdout:
				_, _ = io.WriteString(stream, "output\n")
			case corev1.StreamTypeStderr:
				_, _ = io.WriteString(stream, "diagnostic\n")
			case corev1.StreamTypeError:
				_, _ = io.WriteString(stream, `{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"7"}]}}`)
			}
			_ = stream.Close()
		}
		select {
		case <-conn.CloseChan():
		case <-t.Context().Done():
		}
	}, nil)
	request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"false"}, "timeoutSeconds": int64(5)})
	request.Reference.Address.Type = "k8s:/pods"
	ctx, sent := writeoutcome.Watch(t.Context())
	value, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(ctx, client, request)
	require.NoError(t, err)
	assert.False(t, resource.IsWriteRefused(sent.Prove(context.Canceled, false)), "a command that ran was sent, however its run ends")
	native, err := resource.NativeFromValue(value)
	require.NoError(t, err)
	result := native.(map[string]any)
	assert.EqualValues(t, 7, result["exitCode"])
	assert.Equal(t, "output\n", result["stdout"])
	assert.Equal(t, "diagnostic\n", result["stderr"])
	assert.Equal(t, false, result["timedOut"])
}

func TestPodExecLostSPDYStatusReportsUnknown(t *testing.T) {
	previous := otel.GetTracerProvider()
	recorder := tracetest.NewSpanRecorder()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		otel.SetTracerProvider(previous)
		_ = provider.Shutdown(context.Background())
	})
	var execs atomic.Int32
	acknowledged := make(chan struct{})
	client := newPodExecHTTPClient(t, func(w http.ResponseWriter, r *http.Request) {
		execs.Add(1)
		if _, err := httpstream.Handshake(r, w, []string{kubecommand.StreamProtocolV5Name}); !assert.NoError(t, err) {
			return
		}
		replies := make(chan (<-chan struct{}), 3)
		conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(_ httpstream.Stream, replySent <-chan struct{}) error {
			replies <- replySent
			return nil
		})
		if !assert.NotNil(t, conn) {
			return
		}
		defer func() { _ = conn.Close() }()
		for range 3 {
			var replySent <-chan struct{}
			select {
			case replySent = <-replies:
			case <-conn.CloseChan():
				return
			case <-t.Context().Done():
				return
			}
			select {
			case <-replySent:
			case <-conn.CloseChan():
				return
			case <-t.Context().Done():
				return
			}
		}
		// Reset the established streams without sending a terminal status.
		close(acknowledged)
	}, nil)
	request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"true"}, "timeoutSeconds": int64(5)})
	request.Reference.Address.Type = "k8s:/pods"
	core, logs := observer.New(zap.InfoLevel)
	_, err := NewPodResourcer(zap.New(core).Sugar()).ExecuteAction(t.Context(), client, request)
	select {
	case <-acknowledged:
	default:
		t.Fatal("the connection must be lost after the server acknowledges all exec streams")
	}
	var unknown interface{ ActionOutcomeUnknown() bool }
	require.ErrorAs(t, err, &unknown)
	assert.True(t, unknown.ActionOutcomeUnknown())
	assert.Equal(t, "PARTIAL_RESULT", resource.ErrorCode(err))
	assert.EqualValues(t, 1, execs.Load())

	entries := logs.All()
	require.Len(t, entries, 1)
	assert.Equal(t, "unknown", entries[0].ContextMap()["outcome"])
	spans := recorder.Ended()
	require.Len(t, spans, 1)
	assert.Contains(t, spans[0].Attributes(), attribute.String("outcome", "unknown"))
}

// A command that ended well was sent too: the end of the connection at that moment must not turn it into nothing sent.
func TestAPodExecThatEndedWellWasSent(t *testing.T) {
	client := newPodExecHTTPClient(t, func(w http.ResponseWriter, r *http.Request) {
		if _, err := httpstream.Handshake(r, w, []string{kubecommand.StreamProtocolV4Name}); !assert.NoError(t, err) {
			return
		}
		streams := make(chan httpstream.Stream, 3)
		conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(s httpstream.Stream, _ <-chan struct{}) error {
			streams <- s
			return nil
		})
		if !assert.NotNil(t, conn) {
			return
		}
		defer func() { _ = conn.Close() }()
		for range 3 {
			select {
			case stream := <-streams:
				if stream.Headers().Get(corev1.StreamType) == corev1.StreamTypeError {
					_, _ = io.WriteString(stream, `{"status":"Success"}`)
				}
				_ = stream.Close()
			case <-conn.CloseChan():
				return
			case <-t.Context().Done():
				return
			}
		}
		select {
		case <-conn.CloseChan():
		case <-t.Context().Done():
		}
	}, nil)
	request := workloadActionRequest("exec", "web", "default", map[string]any{"command": []any{"true"}, "timeoutSeconds": int64(5)})
	request.Reference.Address.Type = "k8s:/pods"
	ctx, sent := writeoutcome.Watch(t.Context())
	_, err := NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(ctx, client, request)
	require.NoError(t, err)
	assert.False(t, resource.IsWriteRefused(sent.Prove(context.Canceled, false)))
}
