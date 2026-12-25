package helm

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/repo"
	helmtime "helm.sh/helm/v3/pkg/time"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
)

// An action that answers what a release holds, its values, its manifest or its hooks, rendered Secrets included, is not
// offered to AI agents.
func TestReleaseContentActionsAreNotOfferedToAgents(t *testing.T) {
	descriptors, err := NewHelmAncillary(zap.NewNop().Sugar()).GetActions(context.Background(), nil, ReleaseType)
	require.NoError(t, err)
	offered := map[string]bool{}
	for _, descriptor := range descriptors {
		offered[descriptor.ID] = descriptor.Presentation == nil || descriptor.Presentation.Agent == nil || *descriptor.Presentation.Agent
	}
	for _, action := range []string{"get-values", "get-manifest", "get-hooks", "get-notes", "get-history", "diff-revisions"} {
		isOffered, declared := offered[action]
		require.True(t, declared, action)
		require.False(t, isOffered, "%s is offered to agents", action)
	}
}

func TestHelmRegisteredActionsMatchCatalog(t *testing.T) {
	h := NewHelmAncillary(zap.NewNop().Sugar())
	wantOpenWorld := map[string][]string{
		RepositoryType: {"refresh-repository", "add"},
		ChartType:      {"get-values", "get-readme", "get-chart-detail"},
	}
	wantPrimary := map[string][]string{
		RepositoryType: {"refresh-repository", "add"},
	}
	for _, registration := range h.Registrations() {
		descriptors, err := h.GetActions(context.Background(), nil, registration.Type)
		require.NoError(t, err)
		require.NotEmpty(t, registration.Actions)
		require.Equal(t, descriptors, registration.Actions)
		require.NoError(t, sdkaction.ValidateCatalog(registration.Actions))
		var openWorld, primary, destructive []string
		orders := make(map[string]map[int32]string)
		for _, descriptor := range descriptors {
			require.Contains(t, []string{"helm", "inspection"}, descriptor.Group, descriptor.ID)
			require.Positive(t, descriptor.Order, descriptor.ID)
			require.Zero(t, descriptor.Order%10, descriptor.ID)
			if orders[descriptor.Group] == nil {
				orders[descriptor.Group] = make(map[int32]string)
			}
			require.NotContains(t, orders[descriptor.Group], descriptor.Order, descriptor.ID)
			orders[descriptor.Group][descriptor.Order] = descriptor.ID
			if descriptor.Presentation != nil && descriptor.Presentation.Primary {
				require.False(t, descriptor.Hidden, descriptor.ID)
				primary = append(primary, descriptor.ID)
			}
			if descriptor.Effect == sdkaction.EffectDestructive {
				destructive = append(destructive, descriptor.ID)
				require.NotNil(t, descriptor.Confirmation, descriptor.ID)
				require.Contains(t, descriptor.Confirmation.Title, "{name}", descriptor.ID)
				require.NotEmpty(t, descriptor.Confirmation.Message, descriptor.ID)
				require.NotEmpty(t, descriptor.Confirmation.Label, descriptor.ID)
			}
			if descriptor.OpenWorld {
				openWorld = append(openWorld, descriptor.ID)
			}
			if registration.Type == RepositoryType && descriptor.ID == "add" {
				require.False(t, descriptor.AgentEligible(), "add accepts repository credentials")
			}
			if registration.Type != ReleaseType {
				continue
			}
			switch descriptor.ID {
			case "get-values", "get-manifest", "get-notes", "get-history", "diff-revisions":
				require.Equal(t, sdkaction.EffectRead, descriptor.Effect, descriptor.ID)
				require.False(t, descriptor.AgentEligible(), "%s can return sensitive release data", descriptor.ID)
			}
		}
		require.ElementsMatch(t, wantOpenWorld[registration.Type], openWorld, registration.Type)
		require.ElementsMatch(t, wantPrimary[registration.Type], primary, registration.Type)
		require.Empty(t, destructive)
	}
}

func TestHelmRefreshRepositoryUsesOnlyCatalogID(t *testing.T) {
	cache := helmCacheFixture(t)
	var downloads atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/index.yaml" {
			http.NotFound(w, r)
			return
		}
		downloads.Add(1)
		if _, err := io.WriteString(w, "apiVersion: v1\nentries:\n  fixture:\n  - name: fixture\n    version: 1.0.0\n    urls: [fixture-1.0.0.tgz]\n"); err != nil && r.Context().Err() == nil {
			t.Errorf("write Helm repository index: %v", err)
		}
	}))
	t.Cleanup(server.Close)
	repos := repo.NewFile()
	repos.Add(&repo.Entry{Name: "fixture", URL: server.URL})
	require.NoError(t, repos.WriteFile(repoFile(), 0600))

	h := NewHelmAncillary(zap.NewNop().Sugar())
	request := resource.ActionRequest{
		Reference: resource.ResourceReference{Address: resource.ResourceAddress{
			Type: RepositoryType, ID: "fixture",
			Scope: []resource.ScopeEntry{{Dimension: "domain", Value: helmLocalDomain}},
		}},
		Action: "refresh",
		Input:  resource.Value{Kind: "map"},
	}
	_, err := h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
	require.Zero(t, downloads.Load(), "the old action must not fetch the repository index")

	request.Action = "refresh-repository"
	result, err := h.Action(context.Background(), nil, request)
	require.NoError(t, err)
	require.True(t, result.Map["success"].Bool)
	require.EqualValues(t, 1, downloads.Load())
	indexPath := filepath.Join(cache, "fixture-index.yaml")
	index, err := repo.LoadIndexFile(indexPath)
	require.NoError(t, err)
	require.Contains(t, index.Entries, "fixture")

	_, err = h.Mutate(context.Background(), nil, resource.MutationRequest{
		Reference: request.Reference, Operation: "delete", Input: resource.Value{Kind: "null"},
	})
	require.NoError(t, err, "removing release deletion must not remove repository deletion")
	remaining, err := loadRepoFile()
	require.NoError(t, err)
	require.False(t, remaining.Has("fixture"))
	require.NoFileExists(t, indexPath)
}

func TestHelmTypeActionScopeAndInputAdmission(t *testing.T) {
	h := NewHelmAncillary(zap.NewNop().Sugar())
	const typ = RepositoryType
	dimension, value, id := "domain", helmLocalDomain, "add"
	values := []string{value}
	target := &resource.TypeActionTarget{Type: typ, Scope: resource.QueryScope{{Dimension: dimension, Match: resource.ScopeOneOf, Values: &values}}}
	request := resource.ActionRequest{TypeTarget: target, Action: id, Input: resource.Value{Kind: "map"}}
	_, err := actionNamespace(request)
	require.NoError(t, err)
	_, err = h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), "missing explicit name must fail before native work")
	request.Reference.Address = resource.ResourceAddress{Type: typ, ID: "fabricated", Scope: []resource.ScopeEntry{{Dimension: dimension, Value: value}}}
	_, err = h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
	request.TypeTarget = nil
	_, err = h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), "type action cannot use instance reference")
	request.Reference = resource.ResourceReference{}
	request.TypeTarget = target
	values = append(values, "other")
	_, err = actionNamespace(request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
	target.Scope[0] = resource.ScopeConstraint{Dimension: dimension, Match: resource.ScopeAny}
	_, err = actionNamespace(request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
}

func TestHelmTypeActionInputCannotWidenNativeScope(t *testing.T) {
	h := NewHelmAncillary(zap.NewNop().Sugar())
	const typ = RepositoryType
	dimension, selected, action := "domain", helmLocalDomain, "add"
	values := []string{selected}
	request := resource.ActionRequest{
		TypeTarget: &resource.TypeActionTarget{Type: typ, Scope: resource.QueryScope{{Dimension: dimension, Match: resource.ScopeOneOf, Values: &values}}},
		Action:     action,
		Input: resource.Value{Kind: "map", Map: map[string]resource.Value{
			"name":    {Kind: "string", String: "native-name"},
			"chart":   {Kind: "string", String: "unused"},
			"url":     {Kind: "string", String: "https://unused.example"},
			dimension: {Kind: "string", String: "other"},
		}},
	}
	_, err := h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), "scope mismatch must fail before native client access")
	request.Input.Map[dimension] = resource.Value{Kind: "string", String: selected}
	actualNamespace, err := actionNamespace(request)
	require.NoError(t, err)
	require.Empty(t, actualNamespace)
}

func TestHelmActionDiagnostics(t *testing.T) {
	directory := chartPagingFixture(t)
	require.NoError(t, repo.NewIndexFile().WriteFile(filepath.Join(directory, "z-selected-index.yaml"), 0600))
	core, logs := observer.New(zap.InfoLevel)
	h := NewHelmAncillary(zap.New(core).Sugar())
	request := resource.ActionRequest{
		Reference: resource.ResourceReference{Address: resource.ResourceAddress{
			Type: RepositoryType, ID: "z-selected",
			Scope: []resource.ScopeEntry{{Dimension: "domain", Value: helmLocalDomain}},
		}},
		Action: "list-charts", Input: resource.Value{Kind: "map"},
	}
	_, err := h.Action(context.Background(), nil, request)
	require.NoError(t, err)
	entry := logs.All()[0]
	require.Equal(t, "Helm action finished", entry.Message)
	require.Equal(t, "success", entry.ContextMap()["outcome"])
	require.Equal(t, "execution", entry.ContextMap()["stage"])
	require.Equal(t, "list-charts", entry.ContextMap()["action"])

	request.Reference.Address.ID = "missing"
	_, err = h.Action(context.Background(), nil, request)
	require.Error(t, err)
	entry = logs.All()[1]
	require.Equal(t, "failure", entry.ContextMap()["outcome"])
	require.Equal(t, "execution", entry.ContextMap()["stage"])
	require.Equal(t, "other", entry.ContextMap()["error_class"])

	request.Action = "secret-action"
	request.Input = resource.Value{Kind: "string", String: "secret-payload"}
	_, err = h.Action(context.Background(), nil, request)
	require.Error(t, err)
	entry = logs.All()[2]
	require.Equal(t, "admission", entry.ContextMap()["stage"])
	require.Equal(t, "validation", entry.ContextMap()["error_class"])
	require.Equal(t, "unknown", entry.ContextMap()["action"])
	require.NotContains(t, entry.ContextMap(), "error")
	require.NotContains(t, entry.ContextMap(), "input")
	require.NotContains(t, entry.Message, "secret")

	request.Reference.Address.ID = "z-selected"
	request.Action = "list-charts"
	request.Input = resource.Value{Kind: "map", Map: map[string]resource.Value{"unexpected": {Kind: "bool", Bool: true}}}
	_, err = h.Action(context.Background(), nil, request)
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), "an action with no parameters must reject extra input")
}

type helmActionStoredRelease struct {
	metadata metav1.ObjectMeta
	secret   corev1.Secret
}

type helmReleaseActionFixture struct {
	ctx       context.Context
	client    *clients.ClientSet
	ancillary *HelmAncillary
	reference resource.ResourceReference
	installed *release.Release
	current   atomic.Pointer[helmActionStoredRelease]
	mutations atomic.Int64
	afterRead atomic.Pointer[helmActionStoredRelease]
}

// observed is what a reader has of a release before it acts: the revision that a row names.
func observed(ctx context.Context, client *clients.ClientSet, reference resource.ResourceReference) (resource.Record, error) {
	_, snapshot, err := NewReleaseResourcer(zap.NewNop().Sugar()).stored(ctx, client, namespaceOf(reference), reference.Address.ID, nil, true)
	if err != nil {
		return resource.Record{}, err
	}
	return resource.Record{SourceRevision: snapshot.sourceRevision()}, nil
}

func newHelmReleaseActionFixture(t *testing.T) *helmReleaseActionFixture {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secrets")
	fixture := &helmReleaseActionFixture{
		ctx:       resource.WithSession(context.Background(), resource.Session{Connection: &types.Connection{ID: "owned-cluster"}}),
		ancillary: NewHelmAncillary(zap.NewNop().Sugar()),
		reference: resource.ResourceReference{Address: resource.ResourceAddress{
			Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed",
			Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
		}},
		installed: &release.Release{
			Name: "installed", Namespace: "selected", Version: 1,
			Info: &release.Info{FirstDeployed: helmtime.Date(2026, time.November, 1, 10, 0, 0, 123, time.UTC), Status: release.StatusDeployed},
			Chart: &chart.Chart{
				Metadata: &chart.Metadata{Name: "fixture", Version: "1.0.0", APIVersion: "v2"},
				Values:   map[string]interface{}{"default": "chart-default"},
			},
			Config: map[string]interface{}{"marker": "original"},
		},
	}
	fixture.store(t, fixture.installed, "original-storage-uid")
	config := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		const collection = "/api/v1/namespaces/selected/secrets"
		w.Header().Set("Content-Type", "application/json")
		checkWrite := func(err error) {
			if err != nil && request.Context().Err() == nil {
				t.Errorf("write Helm fixture response for %s %s: %v", request.Method, request.URL.Path, err)
			}
		}
		write := func(body string) {
			_, err := io.WriteString(w, body)
			checkWrite(err)
		}
		current := fixture.current.Load()
		matches := func(stored *helmActionStoredRelease) bool {
			return stored != nil && request.URL.Path == collection+"/"+stored.metadata.Name
		}
		if request.Method != http.MethodGet {
			fixture.mutations.Add(1)
			http.Error(w, "unexpected mutation", http.StatusInternalServerError)
			return
		}
		switch {
		case request.URL.Path == "/version":
			write(`{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
		case request.URL.Path == collection && strings.Contains(request.Header.Get("Accept"), "as=PartialObjectMetadataList"):
			list := metav1.PartialObjectMetadataList{
				TypeMeta: metav1.TypeMeta{APIVersion: "meta.k8s.io/v1", Kind: "PartialObjectMetadataList"},
			}
			if current != nil {
				list.Items = append(list.Items, metav1.PartialObjectMetadata{ObjectMeta: current.metadata})
			}
			checkWrite(json.NewEncoder(w).Encode(list))
		case matches(current):
			if replacement := fixture.afterRead.Swap(nil); replacement != nil {
				fixture.current.Store(replacement)
			}
			checkWrite(json.NewEncoder(w).Encode(current.secret))
		default:
			http.Error(w, "unexpected Helm action endpoint: "+request.URL.Path, http.StatusNotFound)
		}
	}))
	fixture.client = &clients.ClientSet{RESTConfig: &rest.Config{Host: config.Host}, HTTPClient: &http.Client{Transport: config.Transport}}
	return fixture
}

func (fixture *helmReleaseActionFixture) store(t *testing.T, rel *release.Release, uid string) {
	t.Helper()
	raw, err := json.Marshal(rel)
	require.NoError(t, err)
	var compressed bytes.Buffer
	compressor := gzip.NewWriter(&compressed)
	_, err = compressor.Write(raw)
	require.NoError(t, err)
	require.NoError(t, compressor.Close())
	metadata := metav1.ObjectMeta{
		Name: fmt.Sprintf("sh.helm.release.v1.%s.v%d", rel.Name, rel.Version), Namespace: rel.Namespace, UID: k8stypes.UID(uid),
		Labels: map[string]string{"owner": "helm", "name": rel.Name, "version": fmt.Sprint(rel.Version), "status": "deployed"},
	}
	fixture.current.Store(&helmActionStoredRelease{metadata: metadata, secret: corev1.Secret{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"}, ObjectMeta: metadata,
		Type: "helm.sh/release.v1", Data: map[string][]byte{"release": []byte(base64.StdEncoding.EncodeToString(compressed.Bytes()))},
	}})
}

func TestHelmReleaseDraftActionsRejectChangedSource(t *testing.T) {
	for _, actionID := range []string{"get-values"} {
		for _, change := range []string{"upgrade", "reinstall", "storage replacement", "missing current evidence"} {
			t.Run(actionID+"/"+change, func(t *testing.T) {
				fixture := newHelmReleaseActionFixture(t)
				record, err := observed(fixture.ctx, fixture.client, fixture.reference)
				require.NoError(t, err)
				require.NotNil(t, record.SourceRevision)
				replacement := *fixture.installed
				replacement.Info = &release.Info{FirstDeployed: fixture.installed.Info.FirstDeployed, Status: release.StatusDeployed}
				replacement.Config = map[string]interface{}{"marker": "replacement"}
				uid := "replacement-storage-uid"
				switch change {
				case "upgrade":
					replacement.Version = 2
				case "reinstall":
					replacement.Info.FirstDeployed = fixture.installed.Info.FirstDeployed.Add(time.Hour)
				case "missing current evidence":
					uid = ""
					replacement.Info.FirstDeployed = helmtime.Time{}
				}
				fixture.store(t, &replacement, uid)
				input, err := resource.ValueFromNative(map[string]interface{}{"expectedSourceRevision": *record.SourceRevision, "all": true})
				require.NoError(t, err)
				_, err = fixture.ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
					Reference: fixture.reference, Action: actionID, Input: input,
				})
				require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(err), "stale %s must fail before acting on %s: %v", actionID, change, err)
				require.Zero(t, fixture.mutations.Load(), "stale drafts must not reach native mutation")
			})
		}
	}
}

func TestHelmReleaseValuesKeepCurrentDraftSource(t *testing.T) {
	fixture := newHelmReleaseActionFixture(t)
	record, err := observed(fixture.ctx, fixture.client, fixture.reference)
	require.NoError(t, err)
	require.NotNil(t, record.SourceRevision)
	input, err := resource.ValueFromNative(map[string]interface{}{"all": true, "expectedSourceRevision": *record.SourceRevision})
	require.NoError(t, err)
	value, err := fixture.ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
		Reference: fixture.reference, Action: "get-values", Input: input,
	})
	require.NoError(t, err)
	native, err := resource.NativeFromValue(value)
	require.NoError(t, err)
	require.Equal(t, map[string]interface{}{"marker": "<hidden>", "default": "<hidden>"}, native.(map[string]interface{})["data"].(map[string]interface{})["values"])
	require.Zero(t, fixture.mutations.Load())
}

func TestHelmReleaseValuesRejectReplacementDuringRead(t *testing.T) {
	fixture := newHelmReleaseActionFixture(t)
	record, err := observed(fixture.ctx, fixture.client, fixture.reference)
	require.NoError(t, err)
	require.NotNil(t, record.SourceRevision)
	original := fixture.current.Load()
	replacement := *fixture.installed
	replacement.Config = map[string]interface{}{"marker": "replacement"}
	fixture.store(t, &replacement, "replacement-storage-uid")
	fixture.afterRead.Store(fixture.current.Load())
	fixture.current.Store(original)
	input, err := resource.ValueFromNative(map[string]interface{}{"all": true, "expectedSourceRevision": *record.SourceRevision})
	require.NoError(t, err)
	_, err = fixture.ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
		Reference: fixture.reference, Action: "get-values", Input: input,
	})
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(err), "a replacement during values loading must retire the load: %v", err)
	require.Zero(t, fixture.mutations.Load())
}

func TestHelmReleaseValuesRemainReadableWithoutGenerationEvidence(t *testing.T) {
	fixture := newHelmReleaseActionFixture(t)
	unversioned := *fixture.installed
	unversioned.Info = &release.Info{Status: release.StatusDeployed}
	fixture.store(t, &unversioned, "")
	value, err := fixture.ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
		Reference: fixture.reference, Action: "get-values", Input: resource.Value{Kind: "map"},
	})
	require.NoError(t, err)
	require.Equal(t, "<hidden>", value.Map["data"].Map["values"].Map["marker"].String)
	require.Zero(t, fixture.mutations.Load())
}

func TestHelmWritesAreClosedToAgents(t *testing.T) {
	fixture := newHelmReleaseActionFixture(t)
	actions, err := fixture.ancillary.GetActions(fixture.ctx, fixture.client, ReleaseType)
	require.NoError(t, err)
	for _, action := range actions {
		require.False(t, action.AgentEligible(), action.ID)
	}
	require.Zero(t, fixture.mutations.Load())
}
