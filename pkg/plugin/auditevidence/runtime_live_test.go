//go:build darwin || linux

package auditevidence

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/hashicorp/go-hclog"
	goplugin "github.com/hashicorp/go-plugin"
	"github.com/omniview/kubernetes/pkg/pluginid"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	"github.com/omniviewdev/plugin-sdk/pkg/config"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdksettings "github.com/omniviewdev/plugin-sdk/pkg/v1/settings"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// This opt-in acceptance run uses only a caller's disposable fixture. It
// launches an unmodified Kubernetes plugin binary and sends actual settings,
// resource, and audit RPCs. Neither process receives an admin kubeconfig.
func TestLiveAuditPlugin(t *testing.T) {
	fixture := os.Getenv("OMNIVIEW_KUBE_AUDIT_LIVE_FIXTURE")
	if fixture == "" {
		t.Skip("requires an owned disposable Kubernetes audit fixture")
	}
	var live struct {
		Binary string
		Lanes  []struct {
			Owner, Namespace, Name, KindDirectory, MinikubeCredential string
		}
	}
	data, err := os.ReadFile(fixture)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(data, &live))
	require.Len(t, live.Lanes, 4) // Kind A/B then Minikube A/B.
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	root, home := t.TempDir(), t.TempDir()
	pluginDir := filepath.Join(root, "plugins", pluginid.ID)
	require.NoError(t, os.MkdirAll(pluginDir, 0o700))
	manifest, err := os.ReadFile("../../../plugin.yaml")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "plugin.yaml"), manifest, 0o600))
	command := exec.CommandContext(ctx, live.Binary)
	command.Env = append(os.Environ(), "HOME="+home, "USERPROFILE="+home,
		"OMNIVIEW_STATE_DIR="+root, "OMNIVIEW_WORKSPACE_FILE=", "OMNIVIEW_TELEMETRY_ENABLED=false", "KUBECONFIG=")
	meta := config.PluginMeta{ID: pluginid.ID}
	process := goplugin.NewClient(&goplugin.ClientConfig{
		HandshakeConfig: meta.GenerateHandshakeConfig(),
		VersionedPlugins: map[int]goplugin.PluginSet{sdk.CurrentProtocolVersion: {
			"settings": &sdksettings.SettingsPlugin{AllowNativeManaged: true}, "resource": &resourceplugin.GRPCPlugin{}, audit.Capability: &audit.GRPCPlugin{},
		}},
		Cmd: command, AutoMTLS: true, AllowedProtocols: []goplugin.Protocol{goplugin.ProtocolGRPC},
		StartTimeout: 5 * time.Second, Logger: hclog.NewNullLogger(), SyncStderr: io.Discard, SyncStdout: io.Discard, Stderr: io.Discard,
	})
	defer process.Kill()
	wire, err := process.Client()
	require.NoError(t, err)
	dispense := func(capability string) any {
		t.Helper()
		v, err := wire.Dispense(capability)
		require.NoError(t, err)
		return v
	}
	prefs := dispense("settings").(*sdksettings.Client)
	resources := dispense("resource").(*resourceplugin.Client)
	evidence := dispense(audit.Capability).(*audit.Client)
	ownerFiles := make([]string, len(live.Lanes))
	for i := range live.Lanes {
		ownerFiles[i] = live.Lanes[i].Owner
	}
	applied, err := prefs.CommitSettings(ctx, map[string]any{"kubeconfigs": ownerFiles}, nil)
	require.NoError(t, err)
	require.True(t, applied.Applied)
	loaded, err := resources.LoadConnections(ctx)
	require.NoError(t, err)
	require.Len(t, loaded, len(live.Lanes))
	profiles := make([]types.Connection, len(live.Lanes))
	for _, connection := range loaded {
		for i, lane := range live.Lanes {
			if connection.Data["kubeconfig"] == lane.Owner {
				connection.Data["watchScopeMode"] = "explicit"
				connection.Data["watchPartitions"] = []string{lane.Namespace}
				profiles[i] = connection
			}
		}
	}
	require.NoError(t, resources.ApplyConnectionOverlay(ctx, resourcev2.ConnectionOverlay{Upserts: profiles}))
	describe := func(i int) (*audit.ProfileReceipt, error) {
		t.Helper()
		d, err := evidence.Describe(ctx, &audit.DescribeRequest{SupportedMajors: []uint32{1}, Profile: &audit.ProfileSelector{SourceId: sourceID, ProfileId: profiles[i].ID}})
		return d.GetProfile(), err
	}
	for i, profile := range profiles {
		require.NotEmpty(t, profile.ID)
		_, err := describe(i)
		require.Equal(t, codes.NotFound, status.Code(err), "unconfigured connection must not be read")
		_, err = resources.StartConnection(ctx, profile.ID)
		require.NoError(t, err)
	}

	const authority = "proof-route-authority"
	inventory, err := evidence.Describe(ctx, &audit.DescribeRequest{SupportedMajors: []uint32{audit.Major}})
	require.NoError(t, err)
	require.Len(t, inventory.Sources, 1)
	connectors := make(map[string]*audit.SetupConnector)
	for _, connector := range inventory.Sources[0].SetupConnectors {
		connectors[connector.Id] = connector
	}
	overrides := settings.Overrides{}
	for i, lane := range live.Lanes {
		connectorID, path := apiConnector, lane.MinikubeCredential
		if lane.KindDirectory != "" {
			connectorID, path = fileConnector, filepath.Join(lane.KindDirectory, kindFilename)
		}
		req := &audit.MaterializeRequest{SourceId: sourceID, ConnectorId: connectorID, ConnectionId: profiles[i].ID,
			ProfileId: profiles[i].ID, Scope: &audit.Scope{Authority: authority, Types: []string{"k8s:/configmaps"}, Scopes: []string{lane.Namespace}},
			FilePath: path}
		values, err := evidence.Materialize(ctx, req, connectors[connectorID])
		if i == 3 {
			require.Equal(t, codes.PermissionDenied, status.Code(err))
			require.Nil(t, values)
			t.Log("Minikube denied credential: pods/get allowed, setup rejects pods/log access without a patch")
			continue
		}
		overrides[profiles[i].ID] = values
	}
	commit := func() {
		t.Helper()
		result, err := prefs.CommitOverrides(ctx, overrides, nil)
		require.NoError(t, err)
		require.True(t, result.Applied)
	}
	commit()
	window := &audit.Window{From: timestamppb.New(time.Now().Add(-time.Hour)), To: timestamppb.New(time.Now().Add(time.Minute))}
	reqs := make([]*audit.QueryRequest, len(live.Lanes))
	for i, lane := range live.Lanes {
		if i == 3 {
			_, err := describe(i)
			require.Equal(t, codes.NotFound, status.Code(err))
			continue
		}
		info, err := describe(i)
		require.NoError(t, err)
		reqs[i] = &audit.QueryRequest{Major: 1, SourceId: sourceID, ProfileId: info.ProfileId, ProfileRevision: info.Revision, Scope: info.Scope, Window: window, Limit: 100,
			Selector: &audit.QueryRequest_Resource{Resource: &audit.ResourceRef{Provider: pluginid.ResourceProvider, Authority: authority, Type: "k8s:/configmaps", Scope: lane.Namespace, Id: lane.Name}}}
		page, err := evidence.Query(ctx, reqs[i])
		require.NoError(t, err)
		require.NotEmpty(t, page.Rows)
		require.Empty(t, page.Continuation)
		require.Empty(t, page.Coverage.Attested)
		var dryRun, actor *audit.Evidence
		for _, row := range page.Rows {
			require.Equal(t, lane.Namespace, row.Target.Scope)
			require.Equal(t, lane.Name, row.Target.Id)
			if row.DryRun {
				dryRun = row
			}
			if row.Action == "get" && row.Outcome == audit.Outcome_SUCCEEDED && len(row.Actors) != 0 {
				actor = row
			}
		}
		require.NotNil(t, dryRun)
		require.NotNil(t, actor)
		literal := proto.CloneOf(reqs[i])
		literal.Selector = &audit.QueryRequest_Literal{Literal: &audit.LiteralSelector{Value: actor.Actors[0].SearchValue, Role: actor.Actors[0].Role}}
		found, err := evidence.Query(ctx, literal)
		require.NoError(t, err)
		require.NotEmpty(t, found.Rows)
		for _, row := range found.Rows {
			require.Equal(t, lane.Namespace, row.Target.Scope)
		}
		actorRef := proto.CloneOf(reqs[i])
		actorRef.Selector = &audit.QueryRequest_Actor{Actor: &audit.ActorRef{Realm: actor.Actors[0].Realm, Subject: actor.Actors[0].Subject, Role: actor.Actors[0].Role}}
		typed, err := evidence.Query(ctx, actorRef)
		require.NoError(t, err)
		require.NotEmpty(t, typed.Rows)
		for _, row := range typed.Rows {
			require.Equal(t, lane.Namespace, row.Target.Scope)
		}
		foreign := proto.CloneOf(reqs[i])
		peer := live.Lanes[i^1].Namespace
		foreign.Scope.Scopes = []string{peer}
		foreign.GetResource().Scope = peer
		pageForeign, err := evidence.Query(ctx, foreign)
		require.Equal(t, codes.PermissionDenied, status.Code(err))
		require.Nil(t, pageForeign)
		t.Logf("lane %d: resource rows=%d actor rows=%d; dry-run attested, peer scope rejected, incomplete without cursor", i, len(page.Rows), len(found.Rows))
	}

	active := filepath.Join(live.Lanes[0].KindDirectory, kindFilename)
	info, err := os.Stat(active)
	require.NoError(t, err)
	require.NoError(t, os.Chmod(active, 0o200))
	defer func() {
		if err := os.Chmod(active, info.Mode().Perm()); err != nil {
			t.Errorf("restore audit fixture permissions: %v", err)
		}
	}()
	revoked, err := evidence.Query(ctx, reqs[0])
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	require.Nil(t, revoked)
	require.NoError(t, os.Chmod(active, info.Mode().Perm()))
	moved := active + ".b1-test-rename"
	require.NoError(t, os.Rename(active, moved))
	defer func() { _ = os.Rename(moved, active) }()
	missing, err := evidence.Query(ctx, reqs[0])
	require.Equal(t, codes.Unavailable, status.Code(err))
	require.Nil(t, missing)
	require.NoError(t, os.Rename(moved, active))
	t.Log("Kind rejected removed read permission and missing active segment on the same pinned request")

	overrides[profiles[0].ID][enabledSetting] = false
	commit()
	_, err = describe(0)
	require.Equal(t, codes.NotFound, status.Code(err))
	_, err = evidence.Query(ctx, reqs[0])
	require.Equal(t, codes.NotFound, status.Code(err))
	unrelated, err := describe(1)
	require.NoError(t, err)
	require.Equal(t, reqs[1].ProfileRevision, unrelated.Revision)
	overrides[profiles[0].ID][enabledSetting] = true
	commit()
	_, err = evidence.Query(ctx, reqs[0])
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
	t.Log("Connection-only settings disable and reset old grant without changing another connection")

	// An explicit human-reviewed attempt cannot follow a future container.
	containerID := overrides[profiles[2].ID][containerSetting]
	overrides[profiles[2].ID][containerSetting] = "docker://other-attempt"
	commit()
	newAttempt, err := describe(2)
	require.NoError(t, err)
	attemptRequest := proto.CloneOf(reqs[2])
	attemptRequest.ProfileRevision = newAttempt.Revision
	absentAttempt, err := evidence.Query(ctx, attemptRequest)
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
	require.Nil(t, absentAttempt)
	t.Log("Minikube rejected a mismatched attempt without switching to the current container")

	overrides[profiles[2].ID][containerSetting] = containerID
	overrides[profiles[2].ID][credentialIDSetting] = "1:1:1:1:1"
	commit()
	pin, err := describe(2)
	require.NoError(t, err)
	attemptRequest.ProfileRevision = pin.Revision
	unpinned, err := evidence.Query(ctx, attemptRequest)
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
	require.Nil(t, unpinned)

	overrides[profiles[2].ID][credentialSetting] = live.Lanes[2].MinikubeCredential + ".missing"
	commit()
	pin, err = describe(2)
	require.NoError(t, err, "scoped Describe reads settings, not the filesystem")
	attemptRequest.ProfileRevision = pin.Revision
	unpinned, err = evidence.Query(ctx, attemptRequest)
	require.Equal(t, codes.Unavailable, status.Code(err))
	require.Nil(t, unpinned)
	t.Log("Minikube rejected changed credential identity and missing credential without opening a source during discovery")
}
