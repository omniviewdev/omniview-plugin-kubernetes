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

// serverAt is the identity of a connection whose API server says its version is gitVersion.
func serverAt(gitVersion string) *nativeIdentity {
	return &nativeIdentity{release: nativeReleaseOf(gitVersion)}
}

// declaredPreviews walks every descriptor of a catalog and returns the actions that declare a preview, by the type they are
// on: a declared preview is on a finite action that writes.
func declaredPreviews(t *testing.T, fixture actionBaselineCatalogFixture) map[string][]string {
	t.Helper()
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
	return declared
}

// Walk every descriptor the plugin declares for a server that honours a dry run: a declared preview is on a finite action that
// writes, has a handler in the registration of its type, and no other action declares one.
func TestActionPreviewDeclarationsAcrossThePlugin(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), serverAt("v1.34.0"))
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)

	declared := declaredPreviews(t, fixture)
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

// A server before 1.13 ignores a dry run and stores what it was asked only to try, so a connection is offered a preview only
// when its server has said a release that honours one, from 1.18. For any other connection the descriptors of the same
// actions declare no preview, and the registration of their type has no dry run to serve: nothing can ask, and nothing would
// answer.
func TestActionPreviewsFollowTheReleaseOfTheServer(t *testing.T) {
	for _, tc := range []struct {
		name     string
		identity *nativeIdentity
		offered  bool
	}{
		{"the floor", serverAt("v1.18.0"), true},
		{"a release of today", serverAt("v1.34.0-eks-aeac579"), true},
		{"a release before the floor", serverAt("v1.17.17"), false},
		{"a server that ignores a dry run", serverAt("v1.12.10"), false},
		{"a version that is not one", serverAt("latest"), false},
		{"a server that did not say", serverAt(""), false},
		{"a catalog with no identity", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := newActionBaselineProvider(t)
			route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), tc.identity)
			fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
			require.NoError(t, err)

			declared := declaredPreviews(t, fixture)
			if tc.offered {
				require.Equal(t, previewDeclarations, declared)
			} else {
				require.Empty(t, declared, "no action declares a preview for this connection")
			}
			for typ := range fixture.Actions {
				registration, err := provider.registration(t.Context(), route, typ)
				require.NoError(t, err)
				if tc.offered && len(previewDeclarations[typ]) != 0 {
					require.NotNil(t, registration.PreviewAction, typ)
				} else {
					require.Nil(t, registration.PreviewAction, "%s: nothing declares a preview, so there is no dry run to serve", typ)
				}
			}
			offered := map[string][]string{}
			for typ, actions := range fixture.Actions {
				for _, action := range actions {
					offered[typ] = append(offered[typ], action.ID)
				}
			}
			for typ, ids := range previewDeclarations {
				for _, id := range ids {
					require.Contains(t, offered[typ], id, "%s still offers %s: only its preview is not offered", typ, id)
				}
			}
		})
	}
}

// previewAPI is the API server of the Deployments of one namespace, as far as a preview and a write need it: it reads
// an object and patches it by strategic merge, and it answers a patch that is a dry run without storing it, the way
// kube-apiserver does. It records every request it receives, so that a test sees what the plugin sent.
type previewAPI struct {
	mu      sync.Mutex
	version string // The version /version says, set before the connection starts. None says nothing: the path is not found.
	objects map[string]*appsv1.Deployment
	refuse  map[string]metav1.Status // The answer to a patch that is a dry run, by name.
	// afterRead is what another writer does to an object once the next read has answered with it, by name. It happens once.
	afterRead map[string]func(*appsv1.Deployment)
	seen      []previewRequest
}

type previewRequest struct {
	Method string
	Name   string
	Query  url.Values
	Body   string
}

func newPreviewAPI(names ...string) *previewAPI {
	api := &previewAPI{objects: map[string]*appsv1.Deployment{}, refuse: map[string]metav1.Status{}, afterRead: map[string]func(*appsv1.Deployment){}}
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

// patchedDeployment is what a patch makes of an object: the pins of its incarnation and of its version are checked, the
// patch is merged, and the object carries what a server writes into every object it updates. The cluster's refusal is the
// status, when it refuses.
func patchedDeployment(stored *appsv1.Deployment, body []byte) (*appsv1.Deployment, *metav1.Status, error) {
	var pin struct {
		Metadata struct {
			UID             k8stypes.UID `json:"uid"`
			ResourceVersion string       `json:"resourceVersion"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(body, &pin); err != nil {
		return nil, nil, err
	}
	if pin.Metadata.ResourceVersion != "" && pin.Metadata.ResourceVersion != stored.ResourceVersion {
		return nil, &metav1.Status{Code: http.StatusConflict, Reason: metav1.StatusReasonConflict,
			Message: `Operation cannot be fulfilled on deployments.apps "` + stored.Name + `": the object has been modified; please apply your changes to the latest version and try again`}, nil
	}
	if pin.Metadata.UID != "" && pin.Metadata.UID != stored.UID {
		// As the API server words it: the message names the value, and the cause names the field.
		invalid := `Invalid value: "` + string(pin.Metadata.UID) + `": field is immutable`
		return nil, &metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
			Message: `Deployment.apps "` + stored.Name + `" is invalid: metadata.uid: ` + invalid,
			Details: &metav1.StatusDetails{Name: stored.Name, Group: "apps", Kind: "Deployment",
				Causes: []metav1.StatusCause{{Type: metav1.CauseTypeFieldValueInvalid, Field: "metadata.uid", Message: invalid}}}}, nil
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
		if r.URL.Path == "/version" {
			if api.version == "" {
				return false
			}
			w.Header().Set("Content-Type", "application/json")
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]string{"major": "1", "minor": "34", "gitVersion": api.version, "platform": "linux/arm64"}))
			return true
		}
		name, ok := strings.CutPrefix(r.URL.Path, "/apis/apps/v1/namespaces/checkout/deployments/")
		if !ok || name == "" || strings.Contains(name, "/") {
			return false
		}
		var body []byte
		if r.Method == http.MethodPatch {
			var err error
			if body, err = io.ReadAll(r.Body); !assert.NoError(t, err) {
				return true
			}
		}
		api.mu.Lock()
		defer api.mu.Unlock()
		api.seen = append(api.seen, previewRequest{Method: r.Method, Name: name, Query: r.URL.Query(), Body: string(body)})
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
			if change := api.afterRead[name]; change != nil {
				delete(api.afterRead, name)
				change(stored)
			}
		case http.MethodPatch:
			dryRun := r.URL.Query().Get("dryRun") == metav1.DryRunAll
			if refusal, refused := api.refuse[name]; refused && dryRun {
				fail(refusal)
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
	api := newPreviewAPI("web", "locked", "policy", "webhook", "odd", "invalid", "broken", "busy")
	api.version = "v1.34.0"
	api.refuse["locked"] = metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden,
		Message: `deployments.apps "locked" is forbidden: User "viewer" cannot patch resource "deployments" in API group "apps" in the namespace "checkout"`}
	// A policy that gives no reason of its own is answered as invalid, in a message that says forbidden, with its words as the one cause.
	policyDenial := `deployments.apps "policy" is forbidden: ValidatingAdmissionPolicy 'max-replicas' with binding 'max-replicas' denied request: replicas must be at most 4, not secret-value`
	api.refuse["policy"] = metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid, Message: policyDenial,
		Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{{Message: policyDenial}}}}
	// A webhook that gives no reason is answered as a bad request.
	api.refuse["webhook"] = metav1.Status{Code: http.StatusBadRequest,
		Message: `admission webhook "guard.example.com" denied the request: no scaling during the freeze, not secret-value`}
	// A message with every character that could make a line mean more than it says, and a secret in it.
	api.refuse["odd"] = metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
		Message: "policy \"max-replicas\" denied the request:\nreplicas\tmust be at most 4\x00\u0085\u202e secret-value " + strings.Repeat("世", 200)}
	api.refuse["invalid"] = metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
		Message: `Deployment.apps "invalid" is invalid: spec.replicas: Invalid value: 9: secret-value`,
		Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{{Type: metav1.CauseTypeFieldValueInvalid, Field: "spec.replicas", Message: "Invalid value: 9: secret-value"}}}}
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
	scaleRequest := discoveredStreamRequest(t, ctx, client, route, reference("k8s:apps/deployments", "web", "checkout"), "scale")
	scale := func(name string, replicas int) resourcev2.ActionRequest {
		request := scaleRequest
		request.Reference.Address.ID = name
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
	// requireNoValueOf fails when a preview carries what the cluster wrote in a refusal.
	requireNoValueOf := func(t *testing.T, preview sdkaction.Preview) {
		t.Helper()
		encoded, err := json.Marshal(preview)
		require.NoError(t, err)
		require.NotContains(t, string(encoded), "secret-value")
		require.NotContains(t, string(encoded), "max-replicas")
		require.NoError(t, preview.Validate())
	}

	t.Run("a preview describes the change and writes nothing", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("web", 5))
		require.NoError(t, err)
		require.Equal(t, scaleTo5, preview.Changes)
		require.Empty(t, preview.Warnings)
		require.Empty(t, preview.Blockers)
		requireOneDryRun(t, "web")
		require.JSONEq(t, `{"metadata":{"uid":"web-uid","resourceVersion":"3"},"spec":{"replicas":5}}`, api.requests()[1].Body,
			"the dry run names the incarnation the request names, and the version of the object that was read")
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
	t.Run("a dry run the access rules forbid is a blocker that says so", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("locked", 5))
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Equal(t, []string{"The cluster's access rules forbid this change."}, preview.Blockers)
		requireNoValueOf(t, preview)
		requireOneDryRun(t, "locked")
	})
	t.Run("a dry run an admission policy denies is a blocker that says so, and not what the policy says", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("policy", 5))
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Equal(t, []string{"An admission policy of the cluster denied this change."}, preview.Blockers)
		requireNoValueOf(t, preview)
		requireOneDryRun(t, "policy")
	})
	t.Run("a dry run a webhook denies is a blocker too, whatever code the webhook gave", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("webhook", 5))
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Equal(t, []string{"An admission policy of the cluster denied this change."}, preview.Blockers)
		requireNoValueOf(t, preview)
		requireOneDryRun(t, "webhook")
	})
	t.Run("a dry run that is invalid names the field and not the message", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("invalid", 5))
		require.NoError(t, err)
		require.Equal(t, []string{"The cluster found this change invalid: spec.replicas (invalid value)."}, preview.Blockers)
		requireNoValueOf(t, preview)
		requireOneDryRun(t, "invalid")
	})
	t.Run("a message with characters that mean more than they say is not in the blocker", func(t *testing.T) {
		api.reset()
		preview, err := client.PreviewAction(ctx, scale("odd", 5))
		require.NoError(t, err, "a message with control characters must not make the preview invalid")
		require.Equal(t, []string{"The cluster found this change invalid."}, preview.Blockers)
		requireNoValueOf(t, preview)
		require.Equal(t, -1, strings.IndexFunc(preview.Blockers[0], unicode.IsControl))
		requireOneDryRun(t, "odd")
	})
	t.Run("an object another writer changed after it was read is previewed as the cluster patched it", func(t *testing.T) {
		api.reset()
		api.afterRead["busy"] = func(stored *appsv1.Deployment) {
			stored.ResourceVersion = "4"
			*stored.Spec.Replicas = 20
		}
		preview, err := client.PreviewAction(ctx, scale("busy", 5))
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "20", After: "5"}}, preview.Changes,
			"the change of the object that was patched, not of the one that was read first")
		seen := api.requests()
		require.Len(t, seen, 4, "a read, a dry run the cluster refused as conflicting, a second read and a second dry run")
		verbs := make([]string, len(seen))
		for i, request := range seen {
			verbs[i] = request.Method
		}
		require.Equal(t, []string{http.MethodGet, http.MethodPatch, http.MethodGet, http.MethodPatch}, verbs)
		require.JSONEq(t, `{"metadata":{"uid":"web-uid","resourceVersion":"3"},"spec":{"replicas":5}}`, seen[1].Body)
		require.JSONEq(t, `{"metadata":{"uid":"web-uid","resourceVersion":"4"},"spec":{"replicas":5}}`, seen[3].Body)
		require.Zero(t, api.writes())
		require.Equal(t, int32(20), *api.object("busy").Spec.Replicas)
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
		require.Equal(t, []string{"The cluster found this change invalid: metadata.uid (invalid value)."}, preview.Blockers, "the field, and not the UID the cluster quotes")
		require.NotContains(t, preview.Blockers[0], "replacement-uid")
		requireOneDryRun(t, "web")
		require.Equal(t, int32(3), *api.object("web").Spec.Replicas)
	})
	t.Run("a write is not a preview: the same request still changes the object", func(t *testing.T) {
		api.reset()
		_, err := client.Action(ctx, scale("web", 5))
		require.NoError(t, err)
		require.Equal(t, 1, api.writes(), "the run sends its patch without a dry run")
		require.Equal(t, int32(5), *api.object("web").Spec.Replicas)
		for _, request := range api.requests() {
			if request.Method == http.MethodPatch {
				require.JSONEq(t, `{"metadata":{"uid":"web-uid"},"spec":{"replicas":5}}`, request.Body, "the run names the incarnation, and no version")
			}
		}

		api.reset()
		preview, err := client.PreviewAction(ctx, scale("web", 8))
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "5", After: "8"}}, preview.Changes, "a preview describes the object as it is now")
		requireOneDryRun(t, "web")
		require.Equal(t, int32(5), *api.object("web").Spec.Replicas)
	})
}

// A server before 1.13 ignores a dry run and stores the patch it was asked only to try, so a connection to a server that is
// not known to honour one is offered no preview: the actions are the same, and none declares one. A host that asks for one
// anyway, from a descriptor it held before, is refused before the plugin makes a request of the cluster.
func TestKubernetesPreviewIsNotOfferedWhenTheServerMayIgnoreADryRun(t *testing.T) {
	for _, tc := range []struct{ name, version string }{
		{"a server before 1.13", "v1.12.10"},
		{"a server before the floor", "v1.17.17"},
		{"a server that does not say its version", ""},
		{"a server that says what is not a version", "not-a-version"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			api := newPreviewAPI("web")
			api.version = tc.version
			client, route, catalog := startActionTransport(t, ctx, api.hook(t))
			ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
			api.reset() // What the connection read when it started is not the question.
			reference := resourcev2.ResourceReference{
				Address: resourcev2.ResourceAddress{
					Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:apps/deployments", ID: "web",
					Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}},
				},
				Incarnation: new("web-uid"),
			}

			var deploymentActions []sdkaction.Descriptor
			for _, typ := range catalog.Types {
				if !slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool {
					return capability.Operation == resourcev2.OperationAction
				}) {
					continue
				}
				actions, err := client.GetActions(ctx, route, typ.Type)
				require.NoError(t, err)
				if typ.Type == reference.Address.Type {
					deploymentActions = actions
				}
				for _, action := range actions {
					require.Empty(t, action.Preview, "%s %s declares a preview for a connection that is not offered one", typ.Type, action.ID)
				}
			}
			scale := discoveredAction(t, deploymentActions, "scale")
			request := resourcev2.ActionRequest{
				Route: route, Reference: reference, Action: scale.ID, ExpectedDescriptor: &scale,
				Input: editorTestValue(t, map[string]any{"replicas": 5}),
			}

			_, err := client.PreviewAction(ctx, request)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))

			forged := *request.ExpectedDescriptor
			forged.Preview = sdkaction.PreviewDryRun
			request.ExpectedDescriptor = &forged
			_, err = client.PreviewAction(ctx, request)
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "a descriptor that declares what this connection does not is a descriptor that changed")
			require.Empty(t, api.requests(), "no request reached the cluster: not a read, and not a dry run")

			request.ExpectedDescriptor = &scale
			_, err = client.Action(ctx, request)
			require.NoError(t, err, "the action is still there: only its preview is not offered")
			require.Equal(t, 1, api.writes())
		})
	}
}
