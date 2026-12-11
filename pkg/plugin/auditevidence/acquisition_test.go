//go:build darwin || linux

package auditevidence

import (
	"context"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const kindFilename = "audit.jsonl"

func auditRequest() *audit.QueryRequest {
	from := time.Date(2026, 1, 2, 3, 4, 0, 0, time.UTC)
	return &audit.QueryRequest{Major: 1, SourceId: sourceID, ProfileId: "fixture", Limit: 20,
		Scope:  &audit.Scope{Authority: "fixture-authority", Types: []string{"k8s:/configmaps"}, Scopes: []string{"own"}},
		Window: &audit.Window{From: timestamppb.New(from), To: timestamppb.New(from.Add(time.Minute))},
		Selector: &audit.QueryRequest_Resource{Resource: &audit.ResourceRef{Provider: pluginid.ResourceProvider,
			Authority: "fixture-authority", Type: "k8s:/configmaps", Scope: "own", Id: "fixture", Incarnation: "current"}},
	}
}

func captureFor(req *audit.QueryRequest) *collector {
	return newCollector(req, "fixture-realm", req.Window.From.AsTime(), req.Window.To.AsTime())
}

func frame(id, second, code int, stage, verb, decision, namespace, uid string) string {
	return fmt.Sprintf(`{"apiVersion":"audit.k8s.io/v1","kind":"Event","level":"Metadata","auditID":"00000000-0000-4000-8000-%012d","stage":"%s","stageTimestamp":"2026-01-02T03:04:%02d.123456Z","verb":"%s","requestURI":"/api/v1/namespaces/own/configmaps/fixture?dryRun=All&other=redaction-canary","user":{"username":"original","extra":{"secret":["redaction-canary"]}},"impersonatedUser":{"username":"effective"},"objectRef":{"resource":"configmaps","namespace":"%s","name":"fixture","uid":"%s"},"responseStatus":{"code":%d,"message":"redaction-canary"},"annotations":{"authorization.k8s.io/decision":"%s","other":"redaction-canary"},"requestObject":{"secret":"redaction-canary"},"responseObject":{"secret":"redaction-canary"}}`+"\n",
		id, stage, second, verb, namespace, uid, code, decision)
}

func corpus() string {
	return "I1201 not audit\n" +
		frame(1, 1, 201, "ResponseComplete", "create", "allow", "own", "current") +
		frame(2, 2, 0, "RequestReceived", "patch", "", "own", "") +
		frame(2, 3, 409, "ResponseComplete", "patch", "allow", "own", "") +
		frame(3, 3, 200, "ResponseComplete", "delete", "allow", "own", "current") +
		frame(4, 4, 403, "ResponseComplete", "get", "forbid", "own", "") +
		frame(5, 5, 200, "ResponseStarted", "get", "allow", "own", "") +
		frame(6, 6, 404, "ResponseComplete", "get", "allow", "own", "") +
		frame(7, 7, 200, "ResponseComplete", "get", "allow", "peer", "") +
		frame(8, 8, 200, "ResponseComplete", "get", "allow", "own", "previous") +
		strings.Replace(frame(9, 9, 200, "ResponseComplete", "get", "allow", "own", ""), "audit.k8s.io/v1", "audit.k8s.io/v9", 1) +
		"{bad}\n{" + strings.Repeat("x", maxFrameBytes) + "}\n{" // Partial terminal frame.
}

func testDirectory(t *testing.T, path string) string {
	t.Helper()
	var stamp unix.Stat_t
	require.NoError(t, unix.Stat(path, &stamp))
	return fileID(uint64(stamp.Dev), stamp.Ino)
}

func testPath(t *testing.T) string {
	t.Helper()
	path, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	return path
}

func TestAuditTransportsNormalizeSameCorpus(t *testing.T) {
	raw := corpus()
	dir := testPath(t)
	require.NoError(t, os.WriteFile(filepath.Join(dir, kindFilename), []byte(raw), 0o600))
	kind := captureFor(auditRequest())
	cfgFile := profile{directory: dir, filename: kindFilename}
	require.NoError(t, probeKind(&cfgFile))
	require.NoError(t, captureKind(t.Context(), cfgFile, kind))
	server, cfg, owner, calls := minikubeFixture(t, raw, false)
	defer server.Close()
	mini := captureFor(auditRequest())
	require.NoError(t, captureMinikube(t.Context(), cfg, owner, mini))
	require.Equal(t, int32(2), calls.Load())
	require.True(t, proto.Equal(kind.coverage(), mini.coverage()))
	require.True(t, kind.partialFrame)
	require.Len(t, kind.rows, 7)
	require.Len(t, mini.rows, len(kind.rows))
	for i, row := range kind.rows {
		require.True(t, proto.Equal(row, mini.rows[i]))
		require.Equal(t, "own", row.Target.Scope)
		require.NotContains(t, protojson.Format(row), "redaction-canary")
		require.Equal(t, audit.TimePrecision_MICROSECOND, row.TimePrecision)
	}
	require.Equal(t, audit.Outcome_FAILED, kind.rows[0].Outcome)
	require.Equal(t, audit.Outcome_ALLOWED, kind.rows[1].Outcome)
	require.Equal(t, audit.Outcome_DENIED, kind.rows[2].Outcome)
	require.Equal(t, "patch", kind.rows[3].Action) // Tied time sorts by stage key.
	require.Equal(t, kind.rows[3].CorrelationId, kind.rows[5].CorrelationId)
	require.NotEqual(t, kind.rows[3].Key, kind.rows[5].Key)
	require.True(t, kind.rows[3].DryRun)
	require.Equal(t, audit.MatchPrecision_ADDRESS, kind.rows[3].Match)
	require.Equal(t, audit.Phase_ATTEMPT, kind.rows[5].Phase)
	require.Equal(t, audit.Outcome_UNKNOWN, kind.rows[5].Outcome)
	require.Equal(t, audit.MatchPrecision_INCARNATION, kind.rows[6].Match)
	require.Equal(t, "original", kind.rows[6].Actors[0].Label)
	require.Equal(t, "effective", kind.rows[6].Actors[1].Label)
}

func TestAuditCoverageDoesNotRevealExcludedOrUnattributedFrames(t *testing.T) {
	allowed := frame(1, 1, 200, "ResponseComplete", "get", "allow", "own", "")
	foreign := strings.Replace(frame(2, 2, 200, "ResponseComplete", "get", "allow", "peer", ""), `"Metadata"`, `"RequestResponse"`, 1)
	otherIncarnation := strings.Replace(frame(3, 3, 200, "ResponseComplete", "get", "allow", "own", "previous"), `"Metadata"`, `"Request"`, 1)
	otherActor := strings.NewReplacer(`"Metadata"`, `"Request"`, `"effective"`, `"other"`).
		Replace(frame(4, 4, 200, "ResponseComplete", "get", "allow", "own", ""))
	unattributable := "{bad json}\n{" + strings.Repeat("x", maxFrameBytes) + "}\n" + strings.Repeat("diagnostic\n", maxFrames) + "{"
	for _, mode := range []string{"resource", "actor"} {
		t.Run(mode, func(t *testing.T) {
			req := auditRequest()
			excluded := otherIncarnation
			if mode == "actor" {
				req.Selector = &audit.QueryRequest_Literal{Literal: &audit.LiteralSelector{Value: "effective", Role: audit.ActorRole_EFFECTIVE}}
				excluded = otherActor
			}
			clean := captureFor(req)
			require.NoError(t, clean.scan(t.Context(), strings.NewReader(allowed), false))
			contaminated := captureFor(req)
			require.NoError(t, contaminated.scan(t.Context(), strings.NewReader(allowed+foreign+excluded+unattributable), false))
			require.Len(t, clean.rows, 1)
			require.Len(t, contaminated.rows, 1)
			require.True(t, proto.Equal(clean.rows[0], contaminated.rows[0]))
			require.True(t, proto.Equal(clean.coverage(), contaminated.coverage()))
			require.Len(t, contaminated.coverage().Gaps, 1)
			require.Equal(t, audit.GapReason_INCOMPLETE_ARCHIVE, contaminated.coverage().Gaps[0].Reason)
		})
	}
}

func TestAuditStopsAtBoundAndRejectsConflicts(t *testing.T) {
	req := auditRequest()
	req.Limit = 2
	got := captureFor(req)
	require.NoError(t, got.scan(t.Context(), strings.NewReader(corpus()), false))
	require.True(t, got.overBudget)
	require.Len(t, got.rows, 2)
	require.Equal(t, int32(6), int32(got.rows[0].Time.AsTime().Second()))
	require.Equal(t, int32(5), int32(got.rows[1].Time.AsTime().Second()))

	got = captureFor(req)
	first := frame(1, 1, 200, "ResponseComplete", "get", "allow", "own", "")
	require.NoError(t, got.addLine([]byte(first)))
	require.NoError(t, got.addLine([]byte(first)))
	require.Len(t, got.rows, 1)
	require.ErrorIs(t, got.addLine([]byte(frame(1, 1, 404, "ResponseComplete", "get", "allow", "own", ""))), audit.ErrInvalidEvidence)
}

func TestAuditKindRejectsReboundDirectoryAndSymlink(t *testing.T) {
	root := testPath(t)
	dir := filepath.Join(root, "authorized")
	require.NoError(t, os.Mkdir(dir, 0o700))
	cfg := profile{directory: dir, dirID: testDirectory(t, dir), filename: kindFilename}
	outside := filepath.Join(root, "outside.jsonl")
	require.NoError(t, os.WriteFile(outside, []byte(corpus()), 0o600))
	require.NoError(t, os.Symlink(outside, filepath.Join(dir, kindFilename)))
	require.ErrorIs(t, captureKind(t.Context(), cfg, captureFor(auditRequest())), audit.ErrForbidden)
	require.NoError(t, os.Rename(dir, dir+"-old"))
	require.NoError(t, os.Mkdir(dir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, kindFilename), []byte(corpus()), 0o600))
	require.ErrorIs(t, captureKind(t.Context(), cfg, captureFor(auditRequest())), audit.ErrResetRequired)
	require.NoError(t, os.Rename(dir, dir+"-replacement"))
	require.NoError(t, os.Symlink(dir+"-old", dir))
	require.ErrorIs(t, captureKind(t.Context(), cfg, captureFor(auditRequest())), audit.ErrForbidden)
}

func TestAuditMinikubeChecksLogAuthorizationAfterCapture(t *testing.T) {
	server, cfg, owner, calls := minikubeFixture(t, corpus(), true)
	defer server.Close()
	req := auditRequest()
	base := auditSettings()
	values := map[string]any{enabledSetting: true, sourceSetting: minikubeSource, authoritySetting: req.Scope.Authority,
		typesSetting: req.Scope.Types, namespacesSetting: req.Scope.Scopes, minikubeSetting: cfg.minikube,
		credentialSetting: cfg.credentialPath, credentialIDSetting: cfg.credentialID, podUIDSetting: cfg.podUID, containerSetting: cfg.containerID}
	_, err := base.CommitSettings(t.Context(), values, nil)
	require.NoError(t, err)
	p := newProvider(base, func(ctx context.Context, _ resourcev2.AccessRoute, fn func(context.Context, *clients.ClientSet) error) error {
		return fn(ctx, owner)
	})
	_, err = p.profile(req.ProfileId)
	require.ErrorIs(t, err, audit.ErrNotConfigured, "global settings must never opt in a connection")
	_, err = base.(settings.OverridesProvider).CommitOverrides(t.Context(), settings.Overrides{req.ProfileId: values}, nil)
	require.NoError(t, err)
	pinned, err := p.profile(req.ProfileId)
	require.NoError(t, err)
	req.ProfileRevision = pinned.revision
	require.ErrorIs(t, p.Query(t.Context(), req, new(audit.PageWriter)), audit.ErrForbidden)
	require.Equal(t, int32(2), calls.Load())

	require.NoError(t, os.WriteFile(cfg.credentialPath, []byte("replaced"), 0o600))
	require.ErrorIs(t, p.Query(t.Context(), req, new(audit.PageWriter)), audit.ErrResetRequired)
	require.NoError(t, os.Remove(cfg.credentialPath))
	described, err := p.Describe(t.Context(), &audit.DescribeRequest{SupportedMajors: []uint32{1},
		Profile: &audit.ProfileSelector{SourceId: sourceID, ProfileId: req.ProfileId}})
	require.NoError(t, err, "scoped Describe must not open the configured credential")
	require.Equal(t, pinned.revision, described.Profile.Revision)
	require.ErrorIs(t, p.Query(t.Context(), req, new(audit.PageWriter)), audit.ErrUnavailable)
	require.Equal(t, int32(2), calls.Load())
}

func auditSettings() settings.Provider {
	declared := make(map[string]settings.Setting)
	for _, setting := range Settings() {
		declared[setting.ID] = setting
	}
	return settings.NewProvider(settings.ProviderOpts{PluginID: pluginid.ID, PluginSettings: []settings.Category{{ID: "plugin", Settings: declared}}})
}

const fixtureProfileName = "local-fixture"
const fixturePodPath = "/api/v1/namespaces/kube-system/pods/kube-apiserver-" + fixtureProfileName
const fixturePod = `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"kube-apiserver-` + fixtureProfileName + `","namespace":"kube-system","uid":"pod-id","labels":{"component":"kube-apiserver","tier":"control-plane"},"annotations":{"kubernetes.io/config.mirror":"mirror","kubernetes.io/config.source":"file"}},"spec":{"nodeName":"` + fixtureProfileName + `"},"status":{"containerStatuses":[{"name":"kube-apiserver","containerID":"docker://container-id","state":{"running":{}}}]}}`

func minikubeFixture(t *testing.T, raw string, revoke bool) (*httptest.Server, profile, *clients.ClientSet, *atomic.Int32) {
	t.Helper()
	calls := new(atomic.Int32)
	srv, cfg, owner := apiFixture(t, filepath.Join(testPath(t), "source.yaml"), func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case fixturePodPath:
			writeAuditFixtureResponse(t, w, fixturePod)
		case fixturePodPath + "/log":
			if calls.Add(1) == 2 {
				if revoke {
					w.WriteHeader(http.StatusForbidden)
					return
				}
				writeAuditFixtureResponse(t, w, "{")
				return
			}
			writeAuditFixtureResponse(t, w, raw)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	return srv, cfg, owner, calls
}

func writeAuditFixtureResponse(t *testing.T, w http.ResponseWriter, body string) {
	t.Helper()
	if _, err := io.WriteString(w, body); err != nil {
		t.Errorf("write audit fixture response: %v", err)
	}
}

func apiFixture(t *testing.T, kubeconfig string, handler http.HandlerFunc) (*httptest.Server, profile, *clients.ClientSet) {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer source-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		handler(w, r)
	}))
	t.Cleanup(srv.Close)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	cfg, err := clientcmd.Write(clientcmdapi.Config{CurrentContext: fixtureProfileName,
		Contexts:  map[string]*clientcmdapi.Context{fixtureProfileName: {Cluster: "fixture", AuthInfo: "fixture"}},
		Clusters:  map[string]*clientcmdapi.Cluster{"fixture": {Server: srv.URL, CertificateAuthorityData: ca}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"fixture": {Token: "source-token"}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(kubeconfig, cfg, 0o600))
	stamp, err := currentCredential(kubeconfig)
	require.NoError(t, err)
	owner := &rest.Config{Host: srv.URL, BearerToken: "owner-token", TLSClientConfig: rest.TLSClientConfig{CAData: ca}}
	client, err := rest.HTTPClientFor(owner)
	require.NoError(t, err)
	t.Cleanup(client.CloseIdleConnections)
	return srv, profile{minikube: fixtureProfileName, podUID: "pod-id", containerID: "docker://container-id", credentialPath: kubeconfig, credentialID: stamp.credentialID()},
		&clients.ClientSet{RESTConfig: owner, HTTPClient: client}
}
