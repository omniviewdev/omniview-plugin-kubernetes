package resource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestNativeRestartOutcomesThroughGRPC(t *testing.T) {
	fixtureCtx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	const uid = "fixture-workload"
	kinds := map[string]string{"deployments": "Deployment", "daemonsets": "DaemonSet", "statefulsets": "StatefulSet"}
	object := func(kind, name, objectUID string) string {
		return fmt.Sprintf(`{"apiVersion":"apps/v1","kind":%q,"metadata":{"name":%q,"namespace":"default","uid":%q,"resourceVersion":"3","generation":3}}`, kind, name, objectUID)
	}
	status := func(w http.ResponseWriter, code int, reason metav1.StatusReason) {
		w.WriteHeader(code)
		assert.NoError(t, json.NewEncoder(w).Encode(metav1.Status{
			TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Status"},
			Status:   metav1.StatusFailure, Code: int32(code), Reason: reason,
		}))
	}
	var patches, watches atomic.Int32
	var acceptedReadDenied atomic.Pointer[string]
	patchOnWire := make(chan struct{}, 1)
	client, route, catalog := startActionTransport(t, fixtureCtx, func(w http.ResponseWriter, r *http.Request) bool {
		path, ok := strings.CutPrefix(r.URL.Path, "/apis/apps/v1/namespaces/default/")
		if !ok {
			return false
		}
		collection, name, _ := strings.Cut(path, "/")
		kind, ok := kinds[collection]
		if !ok {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPatch:
			patches.Add(1)
			var patch appsv1.Deployment // All three workload patches carry the same fields.
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&patch))
			assert.Equal(t, uid, string(patch.UID))
			assert.NotEmpty(t, patch.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
			switch name {
			case "throttled":
				w.Header().Set("Retry-After", "0")
				status(w, http.StatusTooManyRequests, metav1.StatusReasonTooManyRequests)
			case "unavailable":
				w.Header().Set("Retry-After", "0")
				status(w, http.StatusServiceUnavailable, metav1.StatusReasonServiceUnavailable)
			case "lost-patch-response":
				conn, _, err := w.(http.Hijacker).Hijack()
				if assert.NoError(t, err) {
					assert.NoError(t, conn.Close())
				}
			case "cancelled-in-flight":
				select {
				case patchOnWire <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
				case <-fixtureCtx.Done():
				}
			default:
				if name == "verify-denied" {
					acceptedReadDenied.Store(&path)
				}
				_, _ = io.WriteString(w, object(kind, name, uid))
			}
		case r.Method == http.MethodGet && r.URL.Query().Get("watch") == "true":
			watches.Add(1)
			name := strings.TrimPrefix(r.URL.Query().Get("fieldSelector"), "metadata.name=")
			switch name {
			case "watch-denied":
				status(w, http.StatusForbidden, metav1.StatusReasonForbidden)
			case "verify-denied":
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			case "replaced":
				_, _ = fmt.Fprintf(w, "{\"type\":\"ADDED\",\"object\":%s}\n", object(kind, name, "replacement"))
			case "superseded":
				newer := strings.Replace(object(kind, name, uid), `"generation":3}`, `"generation":4},"spec":{"template":{"metadata":{"annotations":{"by":"another"}}}}`, 1)
				_, _ = fmt.Fprintf(w, "{\"type\":\"MODIFIED\",\"object\":%s}\n", newer)
			case "deleted":
				_, _ = fmt.Fprintf(w, "{\"type\":\"DELETED\",\"object\":%s}\n", object(kind, name, uid))
			default:
				http.NotFound(w, r)
			}
		case r.Method == http.MethodGet:
			if denied := acceptedReadDenied.Load(); denied != nil && *denied == path {
				status(w, http.StatusForbidden, metav1.StatusReasonForbidden)
			} else {
				_, _ = io.WriteString(w, object(kind, name, uid))
			}
		default:
			return false
		}
		return true
	})
	ctx := resourcev2.WithCatalogRevisionForRoute(fixtureCtx, catalog.Provider, route, catalog.Revision)

	for _, collection := range []string{"deployments", "daemonsets", "statefulsets"} {
		for _, action := range []string{"restart", "rollout-restart"} {
			for _, tc := range []struct {
				name     string
				code     string
				unknown  bool // The marked error used before readiness or on the unary lane.
				watch    bool
				terminal sdkaction.EventType
			}{
				{name: "throttled", code: "RESOURCE_LIMIT"},
				{name: "unavailable", code: "PARTIAL_RESULT", unknown: true},
				{name: "lost-patch-response", code: "PARTIAL_RESULT", unknown: true},
				{name: "cancelled-in-flight", unknown: true},
				{name: "watch-denied", code: "PARTIAL_RESULT", unknown: true, watch: true},
				{name: "verify-denied", code: "PARTIAL_RESULT", unknown: true, watch: true},
				{name: "replaced", code: "NOT_FOUND", watch: true, terminal: sdkaction.EventError},
				{name: "superseded", watch: true, terminal: sdkaction.EventCancelled},
				{name: "deleted", code: "NOT_FOUND", watch: true, terminal: sdkaction.EventError},
			} {
				if tc.watch && action == "rollout-restart" {
					continue
				}
				t.Run(collection+"/"+action+"/"+tc.name, func(t *testing.T) {
					request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
						Address: resourcev2.ResourceAddress{
							Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:apps/" + collection, ID: tc.name,
							Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "default"}},
						},
						Incarnation: new(uid),
					}, action)
					events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 8)
					run := func() error {
						if action == "restart" {
							return client.StreamAction(ctx, request, events)
						}
						_, err := client.Action(ctx, request)
						return err
					}
					beforePatch, beforeWatch := patches.Load(), watches.Load()
					var err error
					if tc.name == "cancelled-in-flight" {
						request.OperationID = "fixture-restart-in-flight"
						done := make(chan error, 1)
						go func() { done <- run() }()
						select {
						case <-patchOnWire:
						case <-ctx.Done():
							t.Fatal("restart never sent its PATCH")
						}
						found, cancelErr := client.CancelAction(ctx, request.OperationID)
						require.NoError(t, cancelErr)
						require.True(t, found)
						err = <-done
					} else {
						err = run()
					}
					require.Equal(t, int32(1), patches.Load()-beforePatch, "each attempt sends one PATCH")
					require.Equal(t, tc.watch, watches.Load() > beforeWatch)
					if tc.terminal != "" {
						require.NoError(t, err)
						require.Len(t, events, 2)
						require.Equal(t, sdkaction.EventReady, (<-events).Type)
						terminal := <-events
						require.Equal(t, tc.terminal, terminal.Type)
						if tc.terminal == sdkaction.EventCancelled {
							require.Nil(t, terminal.Error)
							require.Equal(t, "Replaced by a newer rollout.", terminal.Activity.Message)
							return
						}
						require.Equal(t, tc.code, resourcev2.ErrorCode(terminal.Error))
						return
					}
					require.Error(t, err)
					require.Empty(t, events, "an unestablished stream cannot emit readiness")
					if tc.code != "" {
						require.Equal(t, tc.code, resourcev2.ErrorCode(err))
					}
					var unknown interface{ ActionOutcomeUnknown() bool }
					require.Equal(t, tc.unknown, errors.As(err, &unknown) && unknown.ActionOutcomeUnknown())
				})
			}
		}
	}
}
