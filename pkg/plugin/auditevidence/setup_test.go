//go:build darwin || linux

package auditevidence

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestAuditMaterializeRejectsScopeAndRouteBeforeProbing(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*audit.MaterializeRequest)
		err  error
	}{
		{"other profile", func(r *audit.MaterializeRequest) { r.ProfileId = "other" }, audit.ErrForbidden},
		{"wildcard scope", func(r *audit.MaterializeRequest) { r.Scope.Scopes = []string{"*"} }, audit.ErrForbidden},
		{"wildcard type", func(r *audit.MaterializeRequest) { r.Scope.Types = []string{"k8s:/*"} }, audit.ErrForbidden},
		{"no scope", func(r *audit.MaterializeRequest) { r.Scope.Scopes = nil }, audit.ErrForbidden},
		{"too many namespaces", func(r *audit.MaterializeRequest) {
			for i := range 33 {
				r.Scope.Scopes = append(r.Scope.Scopes, fmt.Sprintf("group-%d", i))
			}
		}, audit.ErrForbidden},
		{"unknown source", func(r *audit.MaterializeRequest) { r.SourceId = "other" }, audit.ErrUnsupported},
		{"unknown connector", func(r *audit.MaterializeRequest) { r.ConnectorId = "other" }, audit.ErrUnsupported},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newProvider(auditSettings(), func(context.Context, resourcev2.AccessRoute, func(context.Context, *clients.ClientSet) error) error {
				t.Error("invalid request acquired an owner lease")
				return audit.ErrUnavailable
			})
			r := setupRequest(fileConnector, filepath.Join(testPath(t), "source.log"))
			tc.edit(r)
			patch, err := p.Materialize(t.Context(), r)
			require.ErrorIs(t, err, tc.err)
			require.Nil(t, patch)
		})
	}
}

func TestAuditMaterializeFilePinsExactSelectionWithoutEnabling(t *testing.T) {
	dir := testPath(t)
	path := filepath.Join(dir, "chosen.jsonl")
	require.NoError(t, os.WriteFile(path, []byte(corpus()), 0o600))
	r := setupRequest(fileConnector, path)
	r.Scope.Types = []string{"k8s:/secrets", "k8s:/configmaps"}
	r.Scope.Scopes = []string{"z", "own"}
	p := setupProviderFor(t, r.ConnectionId, &clients.ClientSet{})
	patch, err := p.Materialize(t.Context(), r)
	require.NoError(t, err)
	require.Equal(t, testDirectory(t, dir), override(patch, directoryIDSetting).GetText())
	require.Equal(t, testDirectory(t, path), override(patch, fileIDSetting).GetText())
	require.Equal(t, r.Scope.Authority, override(patch, authoritySetting).GetText())
	require.Equal(t, []string{"k8s:/configmaps", "k8s:/secrets"}, override(patch, typesSetting).GetTextList().GetTextValues())
	require.Equal(t, []string{"own", "z"}, override(patch, namespacesSetting).GetTextList().GetTextValues())
	require.Equal(t, []string{"z", "own"}, r.Scope.Scopes, "request belongs to the caller")
	_, err = p.profile(r.ProfileId)
	require.ErrorIs(t, err, audit.ErrNotConfigured, "materialization does not enable the profile")

	repeat, err := p.Materialize(t.Context(), r)
	require.NoError(t, err)
	require.True(t, proto.Equal(patch, repeat), "unchanged selection must produce deterministic overrides")
	cfg := profile{directory: dir, filename: filepath.Base(path), dirID: override(patch, directoryIDSetting).GetText(), fileID: override(patch, fileIDSetting).GetText()}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	require.NoError(t, err)
	_, err = file.WriteString("\n")
	require.NoError(t, err)
	require.NoError(t, file.Close())
	require.NoError(t, captureKind(t.Context(), cfg, captureFor(auditRequest())), "appends preserve the file identity")
	require.NoError(t, os.Rename(path, path+".retired"))
	require.NoError(t, os.WriteFile(path, []byte(corpus()), 0o600))
	require.ErrorIs(t, captureKind(t.Context(), cfg, captureFor(auditRequest())), audit.ErrResetRequired)
}

func TestAuditMaterializeRejectsLinkedPath(t *testing.T) {
	dir := testPath(t)
	path := filepath.Join(dir, "source.yaml")
	_, _, owner := apiFixture(t, path, func(w http.ResponseWriter, _ *http.Request) {
		t.Error("linked credential reached the API")
		w.WriteHeader(http.StatusForbidden)
	})
	alias := filepath.Join(dir, "alias.yaml")
	require.NoError(t, os.Symlink(path, alias))
	parentAlias := filepath.Join(dir, "parent")
	require.NoError(t, os.Symlink(dir, parentAlias))
	p := setupProviderFor(t, "connection", owner)
	for _, choice := range []string{fileConnector, apiConnector} {
		for _, selected := range []string{alias, filepath.Join(parentAlias, "source.yaml")} {
			patch, err := p.Materialize(t.Context(), setupRequest(choice, selected))
			require.ErrorIs(t, err, audit.ErrForbidden)
			require.Nil(t, patch)
		}
	}
	require.NoError(t, os.Link(path, filepath.Join(dir, "hard-link.yaml")))
	for _, choice := range []string{fileConnector, apiConnector} {
		patch, err := p.Materialize(t.Context(), setupRequest(choice, path))
		require.ErrorIs(t, err, audit.ErrForbidden)
		require.Nil(t, patch)
	}
}

func TestAuditMaterializeAPIProofRejectsRevocationAndRestamp(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		pods int32
		logs int32
	}{
		{"allowed", nil, 2, 1},
		{"logs denied", audit.ErrForbidden, 1, 1},
		{"credential replaced", audit.ErrResetRequired, 2, 1},
		{"container restarted", audit.ErrResetRequired, 2, 1},
		{"different endpoint", audit.ErrForbidden, 0, 0},
		{"different trust", audit.ErrForbidden, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(testPath(t), "arbitrary-filename.yaml")
			var pods, logs atomic.Int32
			_, cfg, owner := apiFixture(t, path, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case fixturePodPath:
					pod := fixturePod
					if pods.Add(1) > 1 && tc.name == "container restarted" {
						pod = strings.ReplaceAll(pod, "docker://container-id", "docker://replacement")
					}
					writeAuditFixtureResponse(t, w, pod)
				case fixturePodPath + "/log":
					logs.Add(1)
					if r.URL.RawQuery != "container=kube-apiserver&tailLines=1&limitBytes=1" {
						t.Errorf("setup requested more than the exact one-byte permission probe: %q", r.URL.RawQuery)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if tc.name == "logs denied" {
						w.WriteHeader(http.StatusForbidden)
						return
					}
					if tc.name == "credential replaced" {
						if err := os.WriteFile(path, []byte("restamped"), 0o600); err != nil {
							t.Error(err)
						}
					}
					writeAuditFixtureResponse(t, w, "{")
				default:
					t.Errorf("setup tried a request outside its approved pod: %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			})
			if tc.name == "different endpoint" {
				owner.RESTConfig.Host = "https://127.0.0.1:1"
			}
			if tc.name == "different trust" {
				owner.HTTPClient = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: x509.NewCertPool()}}}
			}
			p := setupProviderFor(t, "connection", owner)
			patch, err := p.Materialize(t.Context(), setupRequest(apiConnector, path))
			require.Equal(t, tc.pods, pods.Load())
			require.Equal(t, tc.logs, logs.Load())
			if tc.err != nil {
				require.ErrorIs(t, err, tc.err)
				require.Nil(t, patch)
				return
			}
			require.NoError(t, err)
			require.Equal(t, cfg.minikube, override(patch, minikubeSetting).GetText())
			require.Equal(t, cfg.credentialID, override(patch, credentialIDSetting).GetText())
			require.Equal(t, cfg.podUID, override(patch, podUIDSetting).GetText())
			require.Equal(t, cfg.containerID, override(patch, containerSetting).GetText())
			require.NotContains(t, protojson.Format(patch), "source-token")
			require.NotContains(t, protojson.Format(patch), path)
		})
	}
}

func setupRequest(connector, path string) *audit.MaterializeRequest {
	return &audit.MaterializeRequest{SourceId: sourceID, ConnectorId: connector, ConnectionId: "connection", ProfileId: "connection",
		Scope: auditRequest().Scope, FilePath: path}
}

func setupProviderFor(t *testing.T, connection string, owner *clients.ClientSet) *provider {
	t.Helper()
	return newProvider(auditSettings(), func(ctx context.Context, route resourcev2.AccessRoute, run func(context.Context, *clients.ClientSet) error) error {
		require.Equal(t, connection, route.Connection)
		return run(ctx, owner)
	})
}

func override(m *audit.Materialization, key string) *audit.SetupOverride {
	for _, value := range m.Overrides {
		if value.Key == key {
			return value
		}
	}
	return nil
}
