package helm

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
	helmtime "helm.sh/helm/v3/pkg/time"
	"k8s.io/client-go/rest"
)

func TestHelmSQLNamedReadCancelsConnectionStartup(t *testing.T) {
	for _, ending := range []string{"cancel", "deadline"} {
		t.Run(ending, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			t.Cleanup(func() { _ = listener.Close() })
			accepted := make(chan net.Conn, 1)
			entered, disconnected := make(chan struct{}), make(chan struct{})
			go func() {
				connection, acceptErr := listener.Accept()
				if acceptErr != nil {
					return
				}
				defer connection.Close()
				accepted <- connection
				// Accept the PostgreSQL startup packet but never send its reply.
				var startup [1024]byte
				if _, readErr := connection.Read(startup[:]); readErr != nil {
					return
				}
				close(entered)
				_, _ = io.Copy(io.Discard, connection)
				close(disconnected)
			}()
			t.Setenv("HELM_DRIVER", "sql")
			t.Setenv("HELM_DRIVER_SQL_CONNECTION_STRING", "postgres://fixture@"+listener.Addr().String()+"/helm?sslmode=disable")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
			}))
			t.Cleanup(server.Close)
			client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: &http.Client{Transport: http.DefaultTransport}}
			base, finish := context.WithTimeout(context.Background(), 10*time.Second)
			t.Cleanup(finish)
			operationCtx, cancel := context.WithCancel(base)
			want := context.Canceled
			if ending == "deadline" {
				cancel()
				operationCtx, cancel = context.WithTimeout(base, 2*time.Second)
				want = context.DeadlineExceeded
			}
			operationCtx = resource.WithSession(operationCtx, resource.Session{Connection: &types.Connection{ID: "startup-fixture"}})
			target := resource.AuxiliarySchemaTarget{
				Key: "values",
				Reference: resource.ResourceReference{Address: resource.ResourceAddress{
					Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed",
					Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
				}},
			}
			done := make(chan error, 1)
			returned := false
			var connection net.Conn
			t.Cleanup(func() {
				cancel()
				if connection != nil {
					_ = connection.Close()
				}
				_ = listener.Close()
				if !returned {
					select {
					case <-done:
					case <-time.After(time.Second):
						t.Error("SQL connection survived startup cleanup")
					}
				}
			})
			go func() {
				_, operationErr := NewReleaseResourcer(zap.NewNop().Sugar()).ResolveSchema(operationCtx, client, target)
				done <- operationErr
			}()
			select {
			case connection = <-accepted:
			case <-base.Done():
				t.Fatal("Helm did not open the SQL connection")
			}
			select {
			case <-entered:
			case <-base.Done():
				t.Fatal("Helm did not send the PostgreSQL startup packet")
			}
			if ending == "cancel" {
				cancel()
			}
			select {
			case err := <-done:
				returned = true
				require.ErrorIs(t, err, want)
			case <-time.After(3 * time.Second):
				t.Fatal("request cancellation did not close the stalled PostgreSQL startup connection")
			}
			select {
			case <-disconnected:
			case <-time.After(time.Second):
				t.Fatal("canceled startup left its SQL socket connected")
			}
		})
	}
}

func TestHelmSQLDryRunInstallDoesNotConnect(t *testing.T) {
	t.Setenv("HELM_DRIVER", "sql")
	t.Setenv("HELM_DRIVER_SQL_CONNECTION_STRING", helmSQLTestDSN("dbname=helm", map[string]string{"host": t.TempDir()}))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("client-only preview called Kubernetes: %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)
	ctx := resource.WithSession(context.Background(), resource.Session{Connection: &types.Connection{ID: "preview-fixture"}})
	client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: &http.Client{Transport: http.DefaultTransport}}
	input, err := resource.ValueFromNative(map[string]interface{}{"name": "preview", "chart": saveHelmSQLPreviewChart(t)})
	require.NoError(t, err)
	namespaces := []string{"selected"}
	result, err := NewHelmAncillary(zap.NewNop().Sugar(), nil).Action(ctx, client, resource.ActionRequest{
		Action: "dry-run-install", Input: input,
		TypeTarget: &resource.TypeActionTarget{Type: ReleaseType, Scope: resource.QueryScope{
			{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &namespaces},
		}},
	})
	require.NoError(t, err)
	require.Contains(t, result.Map["data"].Map["manifest"].String, "# preview/selected revision 1")
}

func TestHelmSQLReadStorageRefusesMutationAndUnscopedReads(t *testing.T) {
	read := &sqlReleaseReadDriver{ctx: context.Background(), namespace: "selected", name: "installed"}
	const key = "sh.helm.release.v1.installed.v1"
	rel := &release.Release{Name: "installed", Namespace: "selected", Version: 1}
	require.ErrorIs(t, read.Create(key, rel), errHelmSQLReadOnly)
	require.ErrorIs(t, read.Update(key, rel), errHelmSQLReadOnly)
	_, err := read.Delete(key)
	require.ErrorIs(t, err, errHelmSQLReadOnly)
	_, err = read.List(func(*release.Release) bool { return true })
	require.ErrorIs(t, err, errHelmSQLReadScope)
	for _, key := range []string{"sh.helm.release.v1.other.v1", "sh.helm.release.v1.installed.v01", "sh.helm.release.v1.installed.v0"} {
		_, err = read.Get(key)
		require.ErrorIs(t, err, errHelmSQLReadScope)
	}
	for _, labels := range []map[string]string{
		{"owner": "helm"},
		{"name": "installed"},
		{"name": "installed", "owner": "other"},
		{"name": "other", "owner": "helm"},
		{"name": "installed", "owner": "helm", "namespace": "other"},
		{"name": "installed", "owner": "helm", "status": "failed"},
		{"name": "installed", "owner": "helm", "status": "deployed"},
	} {
		_, err = read.Query(labels)
		require.ErrorIs(t, err, errHelmSQLReadScope)
	}

	read.expectedRevision = new("observed")
	_, err = read.Get(key)
	require.ErrorIs(t, err, errHelmSQLReadScope)
}

func saveHelmSQLPreviewChart(t *testing.T) string {
	t.Helper()
	directory := t.TempDir()
	require.NoError(t, chartutil.SaveDir(&chart.Chart{
		Metadata: &chart.Metadata{Name: "preview", Version: "1.0.0", APIVersion: "v2"},
		// A rendered comment lets Helm run its native validation and diff without objects to fetch.
		Templates: []*chart.File{{Name: "templates/preview.yaml", Data: []byte(
			"# {{ .Release.Name }}/{{ .Release.Namespace }} revision {{ .Release.Revision }}: {{ .Values.marker }}",
		)}},
	}, directory))
	return filepath.Join(directory, "preview")
}

// These integration tests opt in with HELM_SQL_TEST_DSN. They use actual Helm SQL
// migrations, PostgreSQL table locks, and pg_stat_activity, not a mock SQL driver.
// The database user must be able to create schemas and roles in a disposable DB.
func TestHelmSQLNamedReadCancelsBlockedQueries(t *testing.T) {
	for _, phase := range []string{"schema acquisition", "initial named read", "custom labels", "current verification", "action history"} {
		for _, ending := range []string{"cancel", "deadline", "acquisition policy"} {
			if ending == "acquisition policy" && phase != "schema acquisition" {
				continue
			}
			t.Run(phase+"/"+ending, func(t *testing.T) {
				fixture := newHelmSQLFixture(t)
				snapshot, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", nil)
				require.NoError(t, err)

				lock, err := fixture.db.BeginTx(fixture.ctx, nil)
				require.NoError(t, err)
				tables := "releases_v1"
				if phase == "schema acquisition" {
					// Old configuration acquisition blocks on migrations before it can
					// read the release. Named-read configuration must avoid migrations.
					tables += ", gorp_migrations"
				} else if phase == "custom labels" {
					tables = "custom_labels_v1"
				}
				_, err = lock.ExecContext(fixture.ctx, "LOCK TABLE "+tables+" IN ACCESS EXCLUSIVE MODE")
				require.NoError(t, err)

				operationCtx, cancel := context.WithCancel(fixture.ctx)
				want := context.Canceled
				if ending == "deadline" {
					cancel()
					operationCtx, cancel = context.WithTimeout(fixture.ctx, 2*time.Second)
					want = context.DeadlineExceeded
				}
				if ending == "acquisition policy" {
					setting := resource.ConnectionAcquisitionTimeoutSetting()
					provider := settings.NewProvider(settings.ProviderOpts{
						Logger: zap.NewNop().Sugar(), PluginID: "sql-fixture",
						PluginSettings: []settings.Category{{ID: "plugin", Settings: map[string]settings.Setting{setting.ID: setting}}},
					})
					require.NoError(t, provider.SetSetting(setting.ID, float64(1)))
					session, _ := resource.SessionFromContext(operationCtx)
					session.PluginConfig = provider
					operationCtx = resource.WithSession(operationCtx, session)
					want = context.DeadlineExceeded
				}
				done := make(chan error, 1)
				returned := false
				t.Cleanup(func() {
					cancel()
					_ = lock.Rollback()
					if !returned {
						select {
						case <-done:
						case <-time.After(5 * time.Second):
							t.Error("blocked SQL worker survived lock cleanup")
						}
					}
				})
				go func() {
					var operationErr error
					switch phase {
					case "schema acquisition":
						if ending == "acquisition policy" {
							_, operationErr = NewHelmAncillary(zap.NewNop().Sugar(), nil).ResolveSchema(operationCtx, fixture.client, resource.SchemaRequest{
								Route: resource.AccessRoute{Connection: "sql-fixture"}, Type: ReleaseType,
								Target: resource.SchemaTarget{Auxiliary: &fixture.target},
							})
						} else {
							_, operationErr = NewReleaseResourcer(zap.NewNop().Sugar()).ResolveSchema(operationCtx, fixture.client, fixture.target)
						}
					case "current verification":
						operationErr = snapshot.verifyCurrent(operationCtx, fixture.client, fixture.cfg)
					case "action history":
						_, operationErr = NewHelmAncillary(zap.NewNop().Sugar(), nil).Action(operationCtx, fixture.client, resource.ActionRequest{
							Action: "get-history", Reference: fixture.target.Reference, Input: resource.Value{Kind: "map"},
						})
					default:
						_, operationErr = getNamedRelease(operationCtx, fixture.client, fixture.cfg, "selected", "installed", nil)
					}
					done <- operationErr
				}()

				require.Eventually(t, func() bool {
					return fixture.activeQueries(t, true) == 1
				}, time.Second, 10*time.Millisecond, "operation must actually block inside PostgreSQL before cancellation")
				require.NoError(t, operationCtx.Err())
				if ending == "cancel" {
					cancel()
				}
				select {
				case err := <-done:
					returned = true
					require.ErrorIs(t, err, want)
				case <-time.After(3 * time.Second):
					t.Fatal("request cancellation did not interrupt the PostgreSQL query while its lock stayed held")
				}
				require.Eventually(t, func() bool {
					return fixture.activeQueries(t, false) == 0
				}, time.Second, 10*time.Millisecond, "returning early must not leave a blocked PostgreSQL query behind")

				require.NoError(t, lock.Rollback())
				current, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", snapshot.sourceRevision())
				require.NoError(t, err, "canceled read must not poison another operation using the same native configuration")
				require.Equal(t, snapshot.sourceRevision(), current.sourceRevision())
			})
		}
	}
}

func TestHelmSQLNamedReadPreservesIdentityAndAuthorization(t *testing.T) {
	fixture := newHelmSQLFixture(t)
	first, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", nil)
	require.NoError(t, err)
	require.NotNil(t, first.sourceRevision())
	require.Equal(t, "selected-label", first.release.Labels["source"])

	other := *fixture.installed
	other.Namespace, other.Version = "other", 99
	require.NoError(t, fixture.cfg.Releases.Create(&other))
	upgraded := *fixture.installed
	upgraded.Version = 2
	upgraded.Chart = &chart.Chart{Schema: []byte(`{"type":"object","properties":{"next":{"type":"integer"}}}`)}
	require.NoError(t, fixture.cfg.Releases.Create(&upgraded))
	foreignOwner := *fixture.installed
	foreignOwner.Version = 100
	require.NoError(t, fixture.cfg.Releases.Create(&foreignOwner))
	_, err = fixture.db.ExecContext(fixture.ctx, "UPDATE releases_v1 SET owner = 'not-helm' WHERE version = 100")
	require.NoError(t, err)
	_, err = fixture.db.ExecContext(fixture.ctx, "INSERT INTO releases_v1 SELECT 'unrelated-key', type, 'invalid-body', 'unrelated', namespace, 101, status, owner, createdAt, modifiedAt FROM releases_v1 WHERE name = 'installed' AND namespace = 'selected' AND version = 1")
	require.NoError(t, err)

	current, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", nil)
	require.NoError(t, err)
	require.Equal(t, 2, current.release.Version, "namespace, owner and name must constrain the SQL lookup")
	require.Equal(t, "selected", current.release.Namespace)
	_, err = getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "missing", nil)
	require.ErrorIs(t, err, driver.ErrReleaseNotFound)
	_, err = getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", first.sourceRevision())
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(err))
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(first.verifyCurrent(fixture.ctx, fixture.client, fixture.cfg)))

	// A same-name, same-version reinstall must not reuse the old source revision.
	reinstalled := upgraded
	reinstalled.Info = &release.Info{FirstDeployed: fixture.installed.Info.FirstDeployed.Add(time.Hour), Status: release.StatusDeployed}
	require.NoError(t, fixture.cfg.Releases.Update(&reinstalled))
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(current.verifyCurrent(fixture.ctx, fixture.client, fixture.cfg)))

	// Give a non-owner role SELECT rights but no permission on Helm's migration
	// table. Named reads must neither bypass RLS nor require migration rights.
	role := fixture.application + "_reader"
	_, err = fixture.db.ExecContext(fixture.ctx, "CREATE ROLE "+pq.QuoteIdentifier(role)+" NOLOGIN")
	require.NoError(t, err)
	t.Cleanup(func() {
		_, cleanupErr := fixture.db.ExecContext(context.Background(), "DROP OWNED BY "+pq.QuoteIdentifier(role))
		require.NoError(t, cleanupErr)
		_, cleanupErr = fixture.db.ExecContext(context.Background(), "DROP ROLE "+pq.QuoteIdentifier(role))
		require.NoError(t, cleanupErr)
	})
	_, err = fixture.db.ExecContext(fixture.ctx, "GRANT USAGE ON SCHEMA "+pq.QuoteIdentifier(fixture.application)+" TO "+pq.QuoteIdentifier(role))
	require.NoError(t, err)
	_, err = fixture.db.ExecContext(fixture.ctx, "CREATE POLICY selected_releases ON releases_v1 FOR SELECT TO "+pq.QuoteIdentifier(role)+" USING (namespace = 'selected')")
	require.NoError(t, err)
	_, err = fixture.db.ExecContext(fixture.ctx, "CREATE POLICY selected_labels ON custom_labels_v1 FOR SELECT TO "+pq.QuoteIdentifier(role)+" USING (releaseNamespace = 'selected')")
	require.NoError(t, err)
	t.Setenv("HELM_DRIVER_SQL_CONNECTION_STRING", helmSQLTestDSN(fixture.dsn, map[string]string{"role": role}))
	ancillary := NewHelmAncillary(zap.NewNop().Sugar(), nil)
	allowed, err := ancillary.Get(fixture.ctx, fixture.client, resource.GetRequest{Reference: fixture.target.Reference})
	require.NoError(t, err, "named reads must work with SELECT-only RLS credentials")
	require.NotNil(t, allowed.SourceRevision)
	denied := fixture.target.Reference
	denied.Address.Scope = []resource.ScopeEntry{{Dimension: "namespace", Value: "other"}}
	_, err = ancillary.Get(fixture.ctx, fixture.client, resource.GetRequest{Reference: denied})
	require.ErrorIs(t, err, driver.ErrReleaseNotFound, "RLS-hidden releases must stay hidden")
	input, err := resource.ValueFromNative(map[string]interface{}{"revision": int64(2)})
	require.NoError(t, err)
	_, err = ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
		Action: "get-manifest", Reference: fixture.target.Reference, Input: input,
	})
	require.NoError(t, err, "versioned action reads must work under the same role")
	input, err = resource.ValueFromNative(map[string]interface{}{"revision": int64(99)})
	require.NoError(t, err)
	_, err = ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
		Action: "get-manifest", Reference: denied, Input: input,
	})
	require.ErrorIs(t, err, driver.ErrReleaseNotFound, "versioned action reads must respect RLS")
	stillOwned, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, "selected", "installed", nil)
	require.NoError(t, err, "configuration must keep its original SQL identity when environment changes")
	require.Equal(t, 2, stillOwned.release.Version)
}

func TestHelmSQLReadActionsWithoutMigrations(t *testing.T) {
	fixture := newHelmSQLFixture(t)
	first := fixture.installed
	first.Chart.Metadata = &chart.Metadata{Name: "installed", Version: "1.0.0", APIVersion: "v2"}
	first.Config = map[string]interface{}{"marker": "deployed"}
	first.Manifest = "# stored revision 1\n"
	require.NoError(t, fixture.cfg.Releases.Update(first))

	latest := *first
	latest.Version = 10
	latest.Manifest = "# stored revision 10\n"
	latest.Info = &release.Info{FirstDeployed: first.Info.FirstDeployed, Status: release.StatusFailed, Notes: "latest notes"}
	latest.Hooks = []*release.Hook{{Name: "verify-latest", Events: []release.HookEvent{release.HookTest}}}
	latest.Config = map[string]interface{}{"marker": "failed"}
	require.NoError(t, fixture.cfg.Releases.Create(&latest))
	middle := *first
	middle.Version = 2
	middle.Manifest = "# stored revision 2\n"
	middle.Info = &release.Info{FirstDeployed: first.Info.FirstDeployed, Status: release.StatusSuperseded}
	require.NoError(t, fixture.cfg.Releases.Create(&middle))
	foreign := *first
	foreign.Version = 20
	require.NoError(t, fixture.cfg.Releases.Create(&foreign))
	_, err := fixture.db.ExecContext(fixture.ctx, "UPDATE releases_v1 SET owner = 'foreign' WHERE version = 20")
	require.NoError(t, err)
	foreign.Namespace, foreign.Version = "other", 99
	require.NoError(t, fixture.cfg.Releases.Create(&foreign))

	_, err = fixture.db.ExecContext(fixture.ctx, "ALTER TABLE gorp_migrations RENAME TO disabled_migrations")
	require.NoError(t, err)
	t.Setenv("HELM_DRIVER_SQL_CONNECTION_STRING", helmSQLTestDSN(fixture.dsn, map[string]string{
		"default_transaction_read_only": "on",
	}))
	ancillary := NewHelmAncillary(zap.NewNop().Sugar(), nil)
	run := func(actionID string, params map[string]interface{}) (resource.Value, error) {
		t.Helper()
		input, err := resource.ValueFromNative(params)
		require.NoError(t, err)
		return ancillary.Action(fixture.ctx, fixture.client, resource.ActionRequest{
			Action: actionID, Reference: fixture.target.Reference, Input: input,
		})
	}

	manifest, err := run("get-manifest", map[string]interface{}{})
	require.NoError(t, err)
	require.Equal(t, latest.Manifest, manifest.Map["data"].Map["manifest"].String)
	manifest, err = run("get-manifest", map[string]interface{}{"revision": int64(2)})
	require.NoError(t, err)
	require.Equal(t, middle.Manifest, manifest.Map["data"].Map["manifest"].String)
	_, err = run("get-manifest", map[string]interface{}{"revision": int64(20)})
	require.ErrorIs(t, err, driver.ErrReleaseNotFound)

	notes, err := run("get-notes", map[string]interface{}{})
	require.NoError(t, err)
	require.Equal(t, "latest notes", notes.Map["data"].Map["notes"].String)
	hooks, err := run("get-hooks", map[string]interface{}{})
	require.NoError(t, err)
	require.Len(t, hooks.Map["data"].Map["hooks"].List, 1)
	require.Equal(t, "verify-latest", hooks.Map["data"].Map["hooks"].List[0].Map["name"].String)

	history, err := run("get-history", map[string]interface{}{"max": int64(2)})
	require.NoError(t, err)
	revisions := history.Map["data"].Map["revisions"].List
	require.Len(t, revisions, 2)
	require.Equal(t, "2", revisions[0].Map["version"].Int)
	require.Equal(t, "10", revisions[1].Map["version"].Int)
	diff, err := run("diff-revisions", map[string]interface{}{"revision1": int64(10), "revision2": int64(1)})
	require.NoError(t, err)
	require.Equal(t, latest.Manifest, diff.Map["data"].Map["revision1"].Map["manifest"].String)
	require.Equal(t, first.Manifest, diff.Map["data"].Map["revision2"].Map["manifest"].String)

	record, err := ancillary.Get(fixture.ctx, fixture.client, resource.GetRequest{Reference: fixture.target.Reference})
	require.NoError(t, err)
	require.NotNil(t, record.SourceRevision)
	previewParams := map[string]interface{}{
		"chart": saveHelmSQLPreviewChart(t), "expectedSourceRevision": *record.SourceRevision, "reuse_values": true,
	}
	preview, err := run("dry-run-upgrade", previewParams)
	require.NoError(t, err)
	require.Contains(t, preview.Map["data"].Map["manifest"].String, "# installed/selected revision 11: deployed")

	readConfig, err := ancillary.release.getReadConfig(fixture.ctx, fixture.client, "selected")
	require.NoError(t, err)
	snapshot, err := getNamedRelease(fixture.ctx, fixture.client, readConfig, "selected", "installed", record.SourceRevision)
	require.NoError(t, err)
	latest.Info.FirstDeployed = latest.Info.FirstDeployed.Add(time.Hour)
	require.NoError(t, fixture.cfg.Releases.Update(&latest))
	previewInput, err := resource.ValueFromNative(previewParams)
	require.NoError(t, err)
	_, err = ancillary.release.executeDryRunUpgrade(fixture.ctx, fixture.client, readConfig, resource.ActionRequest{
		Action: "dry-run-upgrade", Reference: fixture.target.Reference, Input: previewInput,
	}, snapshot)
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(err), "Helm must not render a different source than the acquired snapshot")

	_, err = fixture.db.ExecContext(fixture.ctx, "UPDATE releases_v1 SET status = 'failed' WHERE namespace = 'selected' AND version = 2")
	require.NoError(t, err)
	_, err = run("get-manifest", map[string]interface{}{"revision": int64(2)})
	require.Equal(t, "RESET_REQUIRED", resource.ErrorCode(err), "SQL status must match the decoded release")

	var migrationTableMissing bool
	require.NoError(t, fixture.db.QueryRowContext(fixture.ctx, "SELECT to_regclass('gorp_migrations') IS NULL").Scan(&migrationTableMissing))
	require.True(t, migrationTableMissing)
}

func TestHelmSQLUpgradePreviewKeepsDeployedFallbackFromSnapshot(t *testing.T) {
	fixture := newHelmSQLFixture(t)
	deployed := fixture.installed
	failed := *deployed
	failed.Version = 2
	failed.Info = &release.Info{FirstDeployed: deployed.Info.FirstDeployed, Status: release.StatusFailed}
	require.NoError(t, fixture.cfg.Releases.Create(&failed))

	snapshot, err := getNamedRelease(fixture.ctx, fixture.client, fixture.cfg, deployed.Namespace, deployed.Name, nil)
	require.NoError(t, err)
	revision := snapshot.sourceRevision()
	require.NotNil(t, revision)

	cfg, err := newNamedReleaseConfig(fixture.ctx, fixture.client.RESTConfig, fixture.client.HTTPClient, deployed.Namespace)
	require.NoError(t, err)
	bindSQLReleaseReadStorage(fixture.ctx, cfg, deployed.Name, 1, revision)
	latest, err := cfg.Releases.Last(deployed.Name)
	require.NoError(t, err)
	require.Equal(t, failed.Version, latest.Version)
	require.Equal(t, release.StatusFailed, latest.Info.Status)

	// Commit a new deployment between Helm's latest and deployed lookups.
	replacement := *deployed
	replacement.Version = 3
	require.NoError(t, fixture.cfg.Releases.Create(&replacement))

	fallback, err := cfg.Releases.Deployed(deployed.Name)
	require.NoError(t, err)
	require.Equal(t, deployed.Version, fallback.Version)
	require.Equal(t, release.StatusDeployed, fallback.Info.Status)
}

type helmSQLFixture struct {
	ctx         context.Context
	db          *sql.DB
	cfg         *action.Configuration
	client      *clients.ClientSet
	target      resource.AuxiliarySchemaTarget
	installed   *release.Release
	dsn         string
	application string
}

func newHelmSQLFixture(t *testing.T) *helmSQLFixture {
	t.Helper()
	dsn := os.Getenv("HELM_SQL_TEST_DSN")
	if dsn == "" {
		t.Skip("set HELM_SQL_TEST_DSN to run real PostgreSQL cancellation regressions")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	admin, err := sql.Open("postgres", dsn)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, admin.Close()) })
	require.NoError(t, admin.PingContext(ctx))
	application := fmt.Sprintf("helm_context_%d", time.Now().UnixNano())
	_, err = admin.ExecContext(ctx, "CREATE SCHEMA "+pq.QuoteIdentifier(application))
	require.NoError(t, err)
	t.Cleanup(func() {
		cleanupCtx, finish := context.WithTimeout(context.Background(), 5*time.Second)
		defer finish()
		_, cleanupErr := admin.ExecContext(cleanupCtx, "DROP SCHEMA "+pq.QuoteIdentifier(application)+" CASCADE")
		require.NoError(t, cleanupErr)
	})
	scopedDSN := helmSQLTestDSN(dsn, map[string]string{"search_path": application, "application_name": application})
	db, err := sql.Open("postgres", scopedDSN)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	t.Setenv("HELM_DRIVER", "sql")
	t.Setenv("HELM_DRIVER_SQL_CONNECTION_STRING", scopedDSN)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected Kubernetes mutation: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body string
		switch r.URL.Path {
		case "/version":
			body = `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`
		case "/api":
			body = `{"kind":"APIVersions","apiVersion":"v1","versions":["v1"]}`
		case "/api/v1":
			body = `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[]}`
		case "/apis":
			body = `{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`
		default:
			http.Error(w, "unexpected Kubernetes request: "+r.URL.Path, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if _, err := io.WriteString(w, body); err != nil && r.Context().Err() == nil {
			t.Errorf("write Kubernetes discovery response: %v", err)
		}
	}))
	t.Cleanup(server.Close)
	client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: &http.Client{Transport: http.DefaultTransport}}
	ctx = resource.WithSession(ctx, resource.Session{Connection: &types.Connection{ID: "sql-fixture"}})
	cfg, err := newActionConfig(ctx, client.RESTConfig, client.HTTPClient, "selected")
	require.NoError(t, err)
	installed := &release.Release{
		Name: "installed", Namespace: "selected", Version: 1,
		Info: &release.Info{
			FirstDeployed: helmtime.Date(2026, time.November, 1, 10, 0, 0, 123, time.UTC),
			Status:        release.StatusDeployed,
		},
		Labels: map[string]string{"source": "selected-label"},
		Chart:  &chart.Chart{Schema: []byte(`{"type":"object","properties":{"replicas":{"type":"integer"}}}`)},
	}
	require.NoError(t, cfg.Releases.Create(installed))
	return &helmSQLFixture{
		ctx: ctx, db: db, cfg: cfg, client: client, installed: installed, dsn: scopedDSN, application: application,
		target: resource.AuxiliarySchemaTarget{
			Key: "values",
			Reference: resource.ResourceReference{Address: resource.ResourceAddress{
				Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed",
				Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
			}},
		},
	}
}

func (fixture *helmSQLFixture) activeQueries(t *testing.T, blockedOnly bool) int {
	t.Helper()
	query := "SELECT count(*) FROM pg_stat_activity WHERE application_name = $1 AND state = 'active' AND pid <> pg_backend_pid()"
	if blockedOnly {
		query += " AND wait_event_type = 'Lock'"
	}
	var count int
	require.NoError(t, fixture.db.QueryRowContext(fixture.ctx, query, fixture.application).Scan(&count))
	return count
}

func helmSQLTestDSN(dsn string, parameters map[string]string) string {
	if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		parsed, err := url.Parse(dsn)
		if err != nil {
			panic(err)
		}
		query := parsed.Query()
		for key, value := range parameters {
			query.Set(key, value)
		}
		parsed.RawQuery = query.Encode()
		return parsed.String()
	}
	for key, value := range parameters {
		dsn += " " + key + "='" + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), "'", `\'`) + "'"
	}
	return dsn
}
