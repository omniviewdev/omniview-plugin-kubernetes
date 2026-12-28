package resource

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// sentValue is some value that a schema admits.
func sentValue(t *testing.T, name string, property sdkaction.SchemaProperty) any {
	t.Helper()
	switch {
	case len(property.Enum) != 0:
		var first any
		require.NoError(t, json.Unmarshal(mustRaw(t, property.Enum[0]), &first))
		return first
	case property.Type == sdkaction.SchemaInteger, property.Type == sdkaction.SchemaNumber:
		return int64(1)
	case property.Type == sdkaction.SchemaBoolean:
		return true
	case property.Type == sdkaction.SchemaArray:
		if property.Items == nil {
			return []any{"true"}
		}
		return []any{sentValue(t, name, *property.Items)}
	case property.Type == sdkaction.SchemaObject:
		out := map[string]any{}
		for _, required := range property.Required {
			out[required] = sentValue(t, required, property.Properties[required])
		}
		return out
	case name == "address":
		return "http://127.0.0.1:1/charts" // Nothing listens there.
	}
	return "default"
}

// sentObjects are inputs that no schema describes: objects of the API that an editor sends.
var sentObjects = map[string]map[string]any{
	editorScaleUpdate:            {"apiVersion": "autoscaling/v1", "kind": "Scale", "metadata": map[string]any{"name": "web", "resourceVersion": "3"}, "spec": map[string]any{"replicas": int64(4)}},
	"kubernetes.pod-eviction.v1": {"apiVersion": "policy/v1", "kind": "Eviction", "metadata": map[string]any{"name": "web"}},
	editorReview:                 {"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview", "spec": map[string]any{"token": "fixture"}},
	"kubernetes.cert-manager.v1": {"operation": "renew", "resourceVersion": "3"},
	crossplaneActivationProtocol: {"phase": "preview"},
	"debug-create":               {"name": "debugger-1a2b", "image": "busybox:1.37.0", "targetContainerName": "app", "podUID": "fixture-uid", "profile": "restricted"},
	editorDiscoveryProtocol:      {"path": "/apis"},
}

const (
	byInput   = "a read that needs an input of its own, and sends nothing"
	byProcess = "it asks this process alone, and no cluster"
	byMachine = "it is about files of this machine: helmsources, TestAWriteOnThisMachineTakesTheProof"
	byHelm    = "it needs a plan: package operate, TestAChangeThatFindsTheClusterAwayWroteNothing"
)

// unaskedActions never ask the cluster in the table, and why.
var unaskedActions = map[string]string{
	"k8s:/nodes/node-shell-start":                                            "its terminal makes the Pod: package exec, TestAPodIsNotMadeForAYesThatIsOver",
	"k8s:/nodes/kubernetes.node-shell-cancel.v1":                             byProcess,
	"k8s:/nodes/kubernetes.node-shell-waiting.v1":                            byProcess,
	"k8s:/pods/kubernetes.debug-cancel.v1":                                   byProcess,
	"k8s:/pods/kubernetes.local-port.v1":                                     byProcess,
	"k8s:apps/daemonsets/kubernetes.local-port.v1":                           byProcess,
	"k8s:apps/deployments/kubernetes.local-port.v1":                          byProcess,
	"k8s:apps/statefulsets/kubernetes.local-port.v1":                         byProcess,
	"k8s:pkg.crossplane.io/providerrevisions/kubernetes.crossplane-apply.v1": "it needs a plan, and writes with the client of the other editors",
	"helm:releases/helm.release.rollback":                                    byHelm,
	"helm:releases/helm.release.upgrade":                                     byHelm,
	"helm:releases/helm.release.install":                                     byHelm,
	"helm:releases/helm.release.uninstall":                                   byHelm,
	"helm:releases/helm.release.recover":                                     byHelm,
	"helm:releases/helm.release.affected":                                    byInput,
	"helm:releases/helm.release.choices":                                     byInput,
	"helm:releases/helm.release.compare":                                     byInput,
	"helm:releases/helm.release.compare-with":                                byInput,
	"helm:runs/helm.run.stop":                                                "it stops a run of this process, and there is none",
	"helm:runs/helm.run.logs":                                                byProcess,
	"helm:repositories/refresh-repository":                                   byMachine,
	"helm:repositories/list-charts":                                          byMachine,
	"helm:charts/get-versions":                                               byMachine,
	"helm:charts/helm.charts.search":                                         byMachine,
	"helm:charts/helm.charts.newer":                                          byMachine,
	"/kubernetes.discovery.v1":                                               byInput,
	"/kubernetes.metrics.v1":                                                 byInput,
	"/helm.charts.search":                                                    byMachine,
	"/helm.charts.newer":                                                     byMachine,
	"/helm.source.list":                                                      byMachine,
	"/helm.source.suggestions":                                               byMachine,
	"/helm.source.progress":                                                  byMachine,
	"/helm.source.add":                                                       byMachine,
	"/helm.source.refresh":                                                   byMachine,
	"/helm.source.edit":                                                      byMachine,
	"/helm.source.remove":                                                    byMachine,
	"/helm.source.login.forget":                                              byMachine,
	"/helm.source.address":                                                   byMachine,
	"/helm.source.addresses":                                                 byMachine,
	"/helm.source.login.allow":                                               byMachine,
	"/helm.source.login":                                                     byMachine,
	"/helm.source.logout":                                                    byMachine,
	"/kustomize.folders":                                                     byMachine,
	"/kustomize.read":                                                        byMachine,
	"/kustomize.entries":                                                     byMachine,
	"/kustomize.steps":                                                       byMachine,
	"/kustomize.result":                                                      byMachine,
	"/kustomize.object":                                                      byMachine,
	"/kustomize.compare":                                                     byMachine,
}

// Most writes are counted by the client that sends them. A place that writes in another way counts by itself, and one that forgets
// it has a write told as never sent: whoever adds one adds it here, with a test of its own.
func TestThePlacesThatCountByHandAreKnown(t *testing.T) {
	found := map[string]int{}
	require.NoError(t, filepath.WalkDir("../..", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		text, err := os.ReadFile(path)
		if n := strings.Count(string(text), "writeoutcome.Sending(") + strings.Count(string(text), "writeoutcome.Elsewhere"); n != 0 {
			found[strings.TrimPrefix(filepath.ToSlash(path), "../../")] = n
		}
		return err
	}))
	require.Equal(t, map[string]int{
		"utils/kubeauth/resource_write_attempt.go":           1, // The clients of a connection.
		"plugin/resource/resourcers/pod_exec_action.go":      1, // A connection of its own for the command.
		"plugin/exec/node_handler.go":                        1, // The Pod of a Node shell, under the context of its terminal.
		"plugin/helmreleases/internal/operate/operations.go": 1, // A run of Helm that outlives its action.
		"plugin/helmsources/ask.go":                          1, // Files and logins of this machine.
		"plugin/helmsources/files.go":                        1,
		"plugin/helmsources/logins.go":                       1,
		"plugin/helmsources/store.go":                        1,
	}, found)
}

func mustRaw(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	require.NoError(t, err)
	return raw
}

func sentInput(t *testing.T, action sdkaction.Descriptor) resourcev2.Value {
	t.Helper()
	body, schema := map[string]any{}, action.ParamsSchema
	if object, ok := sentObjects[action.ID]; ok {
		body = object
	} else if schema != nil {
		for _, name := range schema.Required {
			body[name] = sentValue(t, name, schema.Properties[name])
		}
	}
	value, err := resourcev2.ValueFromNative(body)
	require.NoError(t, err)
	return value
}

// keepsHelmHere has the Helm client of the test keep its files in a folder of the test.
func keepsHelmHere(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	for name, path := range map[string]string{
		"HOME": "", "XDG_CONFIG_HOME": "config", "XDG_CACHE_HOME": "cache", "XDG_DATA_HOME": "data", "DOCKER_CONFIG": "docker",
		"HELM_CONFIG_HOME": "helm", "HELM_CACHE_HOME": "helm-cache", "HELM_DATA_HOME": "helm-data",
		"HELM_REPOSITORY_CONFIG": "helm/repositories.yaml", "HELM_REPOSITORY_CACHE": "helm-cache/repository", "HELM_REGISTRY_CONFIG": "helm/registry.json",
	} {
		t.Setenv(name, filepath.Join(home, path))
	}
}

// changes says, by a rule of the test's own, that a request would change the cluster.
func changes(r *http.Request) bool {
	return r.Method != http.MethodGet && r.URL.Query().Get("dryRun") == "" && !strings.HasSuffix(r.URL.Path, "reviews")
}

// Every action of the plugin, against an API server that answers 503 to all: where no write reached it, no failure is of
// an unknown outcome, for the plugin knows that nothing was changed.
func TestNoActionThatSentNoWriteIsOfAnUnknownOutcome(t *testing.T) {
	keepsHelmHere(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	var down atomic.Bool
	var asked, written atomic.Int64
	_, client, route, catalog := startFixtureTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		if !down.Load() {
			return false
		}
		asked.Add(1)
		if changes(r) {
			written.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"ServiceUnavailable","message":"away","code":503}`))
		return true
	})
	type one struct {
		typ      resourcev2.ResourceType
		action   sdkaction.Descriptor
		of       resourcev2.AccessRoute
		revision string
	}
	var all []one
	revised := resourcev2.WithCatalogRevision(ctx, catalog.Revision)
	for _, typ := range catalog.Types {
		if !slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool { return capability.Operation == resourcev2.OperationAction }) {
			continue
		}
		actions, err := client.GetActions(revised, route, typ.Type)
		require.NoError(t, err)
		for _, action := range actions {
			all = append(all, one{typ, action, route, catalog.Revision})
		}
	}
	ofConnection, err := client.GetActions(ctx, route, "")
	require.NoError(t, err)
	for _, action := range ofConnection {
		all = append(all, one{action: action, of: route, revision: catalog.Revision})
	}
	ofPlugin, err := client.GetActions(ctx, resourcev2.AccessRoute{}, "")
	require.NoError(t, err)
	for _, action := range ofPlugin {
		all = append(all, one{action: action})
	}
	require.Greater(t, len(all), 80)
	down.Store(true)

	reached, failed := 0, 0
	unasked := map[string]bool{}
	for _, c := range all {
		if c.action.OpenWorld && c.action.Effect == sdkaction.EffectRead {
			continue // It would ask the Internet. That a read proves it needs no cluster.
		}
		t.Run(c.typ.Type+"/"+c.action.ID, func(t *testing.T) {
			asked.Store(0)
			written.Store(0)
			request := resourcev2.ActionRequest{Route: c.of, Action: c.action.ID, Input: sentInput(t, c.action), ExpectedDescriptor: &c.action}
			switch c.action.Scope {
			case sdkaction.ScopeInstance:
				address := resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: c.typ.Type, ID: "web"}
				for _, dimension := range c.typ.IdentityDimensions {
					address.Scope = append(address.Scope, resourcev2.ScopeEntry{Dimension: dimension.Name, Value: "default"})
				}
				if c.typ.Type == helm.RepositoryType {
					address.Scope[0].Value = "local"
				}
				request.Reference = resourcev2.ResourceReference{Address: address}
				if strings.HasPrefix(c.typ.Type, "k8s:") { // A release has none.
					incarnation := "fixture-uid"
					request.Reference.Incarnation = &incarnation
				}
			case sdkaction.ScopeType:
				request.TypeTarget = &resourcev2.TypeActionTarget{Provider: catalog.Provider, Authority: "fixture-authority", Type: c.typ.Type}
				for _, dimension := range c.typ.QueryDimensions {
					request.TypeTarget.Scope = append(request.TypeTarget.Scope, resourcev2.ScopeConstraint{Dimension: dimension.Name, Match: resourcev2.ScopeAny})
				}
			}
			ctx := t.Context()
			if c.revision != "" {
				ctx = resourcev2.WithCatalogRevision(ctx, c.revision)
			}
			ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			var err error
			if c.action.Streaming {
				events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 64)
				drained := make(chan struct{})
				go func() {
					defer close(drained)
					for event := range events {
						if event.Type == sdkaction.EventUnknown && written.Load() == 0 {
							t.Errorf("an event says that the outcome is unknown: %+v", event)
						}
					}
				}()
				err = client.StreamAction(ctx, request, events)
				close(events)
				<-drained
			} else {
				_, err = client.Action(ctx, request)
			}
			if asked.Load() != 0 {
				reached++
			} else {
				unasked[c.typ.Type+"/"+c.action.ID] = true
			}
			if err == nil {
				return
			}
			failed++
			var unknown interface{ ActionOutcomeUnknown() bool }
			isUnknown := errors.As(err, &unknown) && unknown.ActionOutcomeUnknown()
			t.Logf("asked %d, written %d, unknown %v: %v", asked.Load(), written.Load(), isUnknown, err)
			if written.Load() == 0 && isUnknown {
				t.Errorf("no write was sent, and the outcome is told as unknown: %v", err)
			}
			if written.Load() != 0 && !isUnknown {
				t.Errorf("a write was answered with 503, and its outcome is told as known: %v", err)
			}
		})
	}
	t.Logf("%d actions, %d reached the server, %d failed", len(all), reached, failed)
	// An action that never asked the cluster proves little here. Each is named with what proves it, so that a new one is noticed.
	for id := range unasked {
		_, known := unaskedActions[id]
		assert.True(t, known, "%s never asked the cluster: give it an input in sentObjects, or name here what proves it", id)
	}
	for id := range unaskedActions {
		assert.True(t, unasked[id], "%s asks the cluster now, or is gone: take it out of the list", id)
	}
}
