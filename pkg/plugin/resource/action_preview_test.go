package resource

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
)

// The actions of the plugin that declare a preview: the eleven that are one patch of their object, and no other.
// Streaming actions cannot be previewed, drain and the taints are not one patch, Run Now creates a Job, and Helm
// previews belong to the Helm actions' own change.
var previewDeclarations = map[string][]string{
	"k8s:apps/deployments":  {"pause", "resume", "rollout-restart", "scale"},
	"k8s:apps/statefulsets": {"rollout-restart", "scale"},
	"k8s:apps/daemonsets":   {"rollout-restart"},
	"k8s:batch/cronjobs":    {"resume", "suspend"},
	"k8s:/nodes":            {"cordon", "uncordon"},
}

// Walk every descriptor the plugin declares: a declared preview is on a finite action that writes, has a handler in
// the registration of its type, and no other action declares one.
func TestActionPreviewDeclarationsAcrossThePlugin(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery())
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)

	declared := map[string][]string{}
	walk := func(typ string, actions []sdkaction.Descriptor) {
		for _, action := range actions {
			if action.Preview == "" {
				continue
			}
			require.Equal(t, sdkaction.PreviewDryRun, action.Preview, "%s %s", typ, action.ID)
			require.False(t, action.Streaming, "%s %s: a stream cannot be previewed", typ, action.ID)
			require.Contains(t, []sdkaction.Effect{sdkaction.EffectWrite, sdkaction.EffectDestructive}, action.Effect, "%s %s: a read has nothing to preview", typ, action.ID)
			require.Equal(t, sdkaction.ScopeInstance, action.Scope, "%s %s", typ, action.ID)
			declared[typ] = append(declared[typ], action.ID)
		}
	}
	for typ, actions := range fixture.Actions {
		walk(typ, actions)
	}
	walk("connection", fixture.ConnectionActions)
	walk("plugin", fixture.PluginActions)
	for _, ids := range declared {
		slices.Sort(ids)
	}
	require.Equal(t, previewDeclarations, declared)

	for typ := range declared {
		registration, err := provider.registration(t.Context(), route, typ)
		require.NoError(t, err)
		require.NotNil(t, registration.PreviewAction, "%s declares a preview and must answer it", typ)
	}
	for typ := range fixture.Actions {
		if _, previews := declared[typ]; previews {
			continue
		}
		registration, err := provider.registration(t.Context(), route, typ)
		require.NoError(t, err)
		require.Nil(t, registration.PreviewAction, "%s declares no preview and has no dry run to serve", typ)
	}
}

// previewAPI is the API server of the Deployments of one namespace, as far as a preview and a write need it: it reads
// an object and patches it by strategic merge, and it answers a patch that is a dry run without storing it, the way
// kube-apiserver does. It records every request it receives, so that a test sees what the plugin sent.
type previewAPI struct {
	mu      sync.Mutex
	objects map[string]*appsv1.Deployment
	refuse  map[string]metav1.Status // The answer to a patch that is a dry run, by name.
	seen    []previewRequest
}

type previewRequest struct {
	Method string
	Name   string
	Query  url.Values
}

func newPreviewAPI(names ...string) *previewAPI {
	api := &previewAPI{objects: map[string]*appsv1.Deployment{}, refuse: map[string]metav1.Status{}}
	for _, name := range names {
		replicas := int32(3)
		api.objects[name] = &appsv1.Deployment{
			TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "checkout", UID: "web-uid", ResourceVersion: "3", Generation: 3},
			Spec:       appsv1.DeploymentSpec{Replicas: &replicas},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 3},
		}
	}
	return api
}

func (api *previewAPI) requests() []previewRequest {
	api.mu.Lock()
	defer api.mu.Unlock()
	return slices.Clone(api.seen)
}

func (api *previewAPI) reset() {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.seen = nil
}

// writes counts the requests that changed an object: a patch that is not a dry run.
func (api *previewAPI) writes() int {
	count := 0
	for _, request := range api.requests() {
		if request.Method != http.MethodGet && request.Query.Get("dryRun") != metav1.DryRunAll {
			count++
		}
	}
	return count
}

func (api *previewAPI) object(name string) appsv1.Deployment {
	api.mu.Lock()
	defer api.mu.Unlock()
	return *api.objects[name].DeepCopy()
}

// patchedDeployment is what a patch makes of an object: the pin of its incarnation is checked, the patch is merged,
// and the object carries what a server writes into every object it updates. The cluster's refusal is the status,
// when it refuses.
func patchedDeployment(stored *appsv1.Deployment, body []byte) (*appsv1.Deployment, *metav1.Status, error) {
	var pin struct {
		Metadata struct {
			UID k8stypes.UID `json:"uid"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(body, &pin); err != nil {
		return nil, nil, err
	}
	if pin.Metadata.UID != "" && pin.Metadata.UID != stored.UID {
		return nil, &metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
			Message: `Deployment.apps "` + stored.Name + `" is invalid: metadata.uid: Invalid value: "` + string(pin.Metadata.UID) + `": field is immutable`}, nil
	}
	current, err := json.Marshal(stored)
	if err != nil {
		return nil, nil, err
	}
	merged, err := strategicpatch.StrategicMergePatch(current, body, &appsv1.Deployment{})
	if err != nil {
		return nil, nil, err
	}
	patched := &appsv1.Deployment{}
	if err = json.Unmarshal(merged, patched); err != nil {
		return nil, nil, err
	}
	patched.Generation++
	patched.ResourceVersion += "1"
	stamp := metav1.Unix(1_700_000_000, 0)
	patched.ManagedFields = []metav1.ManagedFieldsEntry{{Manager: "fixture-server", Operation: metav1.ManagedFieldsOperationUpdate, Time: &stamp}}
	return patched, nil, nil
}

func (api *previewAPI) hook(t *testing.T) func(http.ResponseWriter, *http.Request) bool {
	return func(w http.ResponseWriter, r *http.Request) bool {
		name, ok := strings.CutPrefix(r.URL.Path, "/apis/apps/v1/namespaces/checkout/deployments/")
		if !ok || name == "" || strings.Contains(name, "/") {
			return false
		}
		api.mu.Lock()
		defer api.mu.Unlock()
		api.seen = append(api.seen, previewRequest{Method: r.Method, Name: name, Query: r.URL.Query()})
		w.Header().Set("Content-Type", "application/json")
		answer := func(code int, object any) {
			w.WriteHeader(code)
			assert.NoError(t, json.NewEncoder(w).Encode(object))
		}
		fail := func(status metav1.Status) {
			status.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
			status.Status = metav1.StatusFailure
			answer(int(status.Code), status)
		}
		stored := api.objects[name]
		if stored == nil {
			fail(metav1.Status{Code: http.StatusNotFound, Reason: metav1.StatusReasonNotFound, Message: `deployments.apps "` + name + `" not found`})
			return true
		}
		switch r.Method {
		case http.MethodGet:
			answer(http.StatusOK, stored)
		case http.MethodPatch:
			dryRun := r.URL.Query().Get("dryRun") == metav1.DryRunAll
			if refusal, refused := api.refuse[name]; refused && dryRun {
				fail(refusal)
				return true
			}
			body, err := io.ReadAll(r.Body)
			if !assert.NoError(t, err) {
				return true
			}
			patched, refusal, err := patchedDeployment(stored, body)
			switch {
			case !assert.NoError(t, err):
				answer(http.StatusInternalServerError, metav1.Status{Message: "fixture failure"})
			case refusal != nil:
				fail(*refusal)
			default:
				if !dryRun {
					api.objects[name] = patched
				}
				answer(http.StatusOK, patched)
			}
		default:
			return false
		}
		return true
	}
}

func TestKubernetesPreviewThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	api := newPreviewAPI("web", "locked", "odd", "broken")
	api.refuse["locked"] = metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden,
		Message: `deployments.apps "locked" is forbidden: User "viewer" cannot patch resource "deployments" in API group "apps" in the namespace "checkout"`}
	api.refuse["odd"] = metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
		Message: "policy \"max-replicas\" denied the request:\nreplicas\tmust be at most 4\x00\u0085 " + strings.Repeat("世", 200)}
	api.refuse["broken"] = metav1.Status{Code: http.StatusInternalServerError, Reason: metav1.StatusReasonInternalError, Message: "etcd: secret-detail"}
	client, route, catalog := startActionTransport(t, ctx, api.hook(t))

	features, err := client.Features(ctx)
	require.NoError(t, err)
	require.True(t, features.Has(resourcev2.FeatureActionPreview), "the plugin states the trait to a host that announces it")
	require.True(t, features.Has(resourcev2.FeaturePreparedActions))
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)

	reference := func(typ, name, namespace string) resourcev2.ResourceReference {
		address := resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: typ, ID: name}
		if namespace != "" {
			address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}
		}
		return resourcev2.ResourceReference{Address: address, Incarnation: new("web-uid")}
	}
	scale := func(name string, replicas int) resourcev2.ActionRequest {
		request := discoveredStreamRequest(t, ctx, client, route, reference("k8s:apps/deployments", name, "checkout"), "scale")
		request.Input = editorTestValue(t, map[string]any{"replicas": replicas})
		return request
	}
	var deployments resourcev2.ResourceType
	for _, typ := range catalog.Types {
		if typ.Type == "k8s:apps/deployments" {
			deployments = typ
		}
	}
	require.NotEmpty(t, deployments.Type)
	scaleTo5 := []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}}
	requireOneDryRun := func(t *testing.T, name string) {
		t.Helper()
		seen := api.requests()
		require.Len(t, seen, 2, "a preview is one read and one dry run")
		require.Equal(t, previewRequest{Method: http.MethodGet, Name: name, Query: url.Values{}}, seen[0])
		require.Equal(t, http.MethodPatch, seen[1].Method)
		require.Equal(t, name, seen[1].Name)
		require.Equal(t, url.Values{"dryRun": {metav1.DryRunAll}}, seen[1].Query, "the dry run, and no other option")
		require.Zero(t, api.writes())
	}

	t.Run("a preview describes the change and writes nothing", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("web", 5))
		require.NoError(t, err)
		require.Equal(t, scaleTo5, preview.Changes)
		require.Empty(t, preview.Warnings)
		require.Empty(t, preview.Blockers)
		requireOneDryRun(t, "web")
		stored := api.object("web")
		require.Equal(t, int32(3), *stored.Spec.Replicas, "the object is as it was")
		require.Equal(t, "3", stored.ResourceVersion)
		require.Equal(t, int64(3), stored.Generation)
	})
	t.Run("the prepared lane is the same dry run", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewActionPrepared(ctx, scale("web", 5), deployments)
		require.NoError(t, err)
		require.Equal(t, scaleTo5, preview.Changes)
		requireOneDryRun(t, "web")
	})
	t.Run("an action that declares no preview is not previewed", func(t *testing.T) {
		api.reset()
		for _, tc := range []struct {
			typ, id string
			input   map[string]any
		}{
			{"k8s:apps/deployments", "restart", nil},
			{"k8s:apps/statefulsets", "restart", nil},
			{"k8s:apps/daemonsets", "restart", nil},
			{"k8s:/nodes", "drain", nil},
			{"k8s:/nodes", "add-taint", map[string]any{"key": "dedicated", "effect": "NoSchedule"}},
			{"k8s:/nodes", "remove-taint", map[string]any{"key": "dedicated"}},
			{"k8s:/nodes", "get-conditions", nil},
			{"k8s:batch/cronjobs", "trigger", nil},
		} {
			namespace := "checkout"
			if tc.typ == "k8s:/nodes" {
				namespace = ""
			}
			request := discoveredStreamRequest(t, ctx, client, route, reference(tc.typ, "web", namespace), tc.id)
			if tc.input != nil {
				request.Input = editorTestValue(t, tc.input)
			}
			_, err := client.PreviewAction(ctx, request)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), "%s %s", tc.typ, tc.id)
		}
		require.Empty(t, api.requests(), "a request for a preview that is not declared never reaches the cluster")
	})
	t.Run("a dry run the cluster forbids is a blocker", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("locked", 5))
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Equal(t, []string{api.refuse["locked"].Message}, preview.Blockers)
		requireOneDryRun(t, "locked")
	})
	t.Run("what the cluster says arrives as one line the contract admits", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("odd", 5))
		require.NoError(t, err, "a message with control characters must not make the preview invalid")
		require.Len(t, preview.Blockers, 1)
		require.NoError(t, preview.Validate())
		require.Contains(t, preview.Blockers[0], `policy "max-replicas" denied the request: replicas must be at most 4`)
		require.Equal(t, -1, strings.IndexFunc(preview.Blockers[0], unicode.IsControl))
		require.LessOrEqual(t, len(preview.Blockers[0]), sdkaction.MaxPreviewTextBytes)
	})
	t.Run("a failure the plugin cannot say is an error that says nothing of the cluster", func(t *testing.T) {
		api.reset()
		_, err := client.PreviewAction(ctx, scale("broken", 5))
		require.Error(t, err)
		require.Equal(t, "PROVIDER_ERROR", resourcev2.ErrorCode(err))
		require.NotContains(t, err.Error(), "secret-detail")
		var unknown interface{ ActionOutcomeUnknown() bool }
		require.False(t, errors.As(err, &unknown), "a preview changes nothing, so its failure is never an unknown outcome")
		require.Zero(t, api.writes())
	})
	t.Run("a replaced incarnation is a blocker, and the object is not touched", func(t *testing.T) {
		api.reset()
		request := scale("web", 5)
		request.Reference.Incarnation = new("replacement-uid")
		preview, err := client.PreviewAction(ctx, request)
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Len(t, preview.Blockers, 1)
		require.Contains(t, preview.Blockers[0], "metadata.uid")
		requireOneDryRun(t, "web")
		require.Equal(t, int32(3), *api.object("web").Spec.Replicas)
	})
	t.Run("a write is not a preview: the same request still changes the object", func(t *testing.T) {
		api.reset()
		_, err := client.Action(ctx, scale("web", 5))
		require.NoError(t, err)
		require.Equal(t, 1, api.writes(), "the run sends its patch without a dry run")
		require.Equal(t, int32(5), *api.object("web").Spec.Replicas)

		api.reset()
		preview, err := client.PreviewAction(ctx, scale("web", 8))
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "5", After: "8"}}, preview.Changes, "a preview describes the object as it is now")
		requireOneDryRun(t, "web")
		require.Equal(t, int32(5), *api.object("web").Spec.Replicas)
	})
}
