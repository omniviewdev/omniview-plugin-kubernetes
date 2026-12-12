package helm

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
	"k8s.io/apimachinery/pkg/util/validation"
)

const (
	maxSQLReleaseHistory = 256
	maxSQLReleaseLabels  = 256
)

var (
	errHelmSQLReadOnly      = errors.New("cannot mutate read-only Helm SQL storage")
	errHelmSQLReadScope     = errors.New("unsupported Helm SQL release read")
	errHelmSQLReadLimit     = resource.NewError("RESOURCE_LIMIT", "Helm SQL release data exceeds the read budget")
	errHelmSQLTargetChanged = resource.NewError("RESET_REQUIRED", "The installed Helm release target changed")
)

// Bind Helm's native read actions to the exact release and the request context.
// Native writes and non-SQL configurations already have their own storage.
func bindSQLReleaseReadStorage(ctx context.Context, cfg *action.Configuration, name string, limit int, expectedRevision *string) {
	getter, ok := cfg.RESTClientGetter.(*restClientGetter)
	if !ok || getter.sqlConnector == nil || cfg.Releases != nil {
		return
	}
	cfg.Releases = storage.Init(&sqlReleaseReadDriver{
		ctx: ctx, connector: getter.sqlConnector, namespace: getter.namespace,
		name: name, historyLimit: limit, expectedRevision: expectedRevision,
	})
}

// sqlReleaseReadDriver implements only the storage calls Helm uses to fetch a
// release, read its history, or find its most recent deployed revision.
type sqlReleaseReadDriver struct {
	ctx              context.Context
	connector        *helmSQLConnector
	namespace        string
	name             string
	historyLimit     int
	expectedRevision *string
	upgradeReleases  []*release.Release // Latest and, if needed and present, latest deployed.
}

func (*sqlReleaseReadDriver) Name() string { return driver.SQLDriverName }

func (*sqlReleaseReadDriver) List(func(*release.Release) bool) ([]*release.Release, error) {
	return nil, errHelmSQLReadScope
}

func (*sqlReleaseReadDriver) Create(string, *release.Release) error { return errHelmSQLReadOnly }
func (*sqlReleaseReadDriver) Update(string, *release.Release) error { return errHelmSQLReadOnly }
func (*sqlReleaseReadDriver) Delete(string) (*release.Release, error) {
	return nil, errHelmSQLReadOnly
}

func (d *sqlReleaseReadDriver) keyPrefix() string {
	return storage.HelmStorageType + "." + d.name + ".v"
}

func (d *sqlReleaseReadDriver) Get(key string) (*release.Release, error) {
	suffix, found := strings.CutPrefix(key, d.keyPrefix())
	version, err := strconv.Atoi(suffix)
	if d.expectedRevision != nil || !found || err != nil || version <= 0 || strconv.Itoa(version) != suffix {
		return nil, errHelmSQLReadScope
	}
	return d.readOne(key)
}

func (d *sqlReleaseReadDriver) Query(labels map[string]string) ([]*release.Release, error) {
	deployed := d.expectedRevision != nil && len(labels) == 3 && labels["status"] == release.StatusDeployed.String()
	if labels["name"] != d.name || labels["owner"] != "helm" || (len(labels) != 2 && !deployed) {
		return nil, errHelmSQLReadScope
	}
	if d.expectedRevision != nil {
		return d.queryUpgradeSnapshot(deployed)
	}
	releases, err := d.read("", d.historyLimit, false)
	if err != nil {
		return nil, err
	}
	// Select the newest revisions, then return history in chronological order.
	slices.Reverse(releases)
	return releases, nil
}

func (d *sqlReleaseReadDriver) queryUpgradeSnapshot(deployed bool) ([]*release.Release, error) {
	if err := d.ctx.Err(); err != nil {
		return nil, err
	}
	// Helm asks for Last and may then ask for Deployed. Select both from the
	// same SQL snapshot so a concurrent write cannot change the fallback.
	if d.upgradeReleases == nil {
		releases, err := d.read("", 1, true)
		if err != nil {
			return nil, err
		}
		current := namedReleaseSnapshot{release: releases[0]}
		if revision := current.sourceRevision(); revision == nil || *revision != *d.expectedRevision {
			return nil, resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
		}
		d.upgradeReleases = releases
	}
	if !deployed || d.upgradeReleases[0].Info.Status == release.StatusDeployed {
		return d.upgradeReleases[:1:1], nil
	}
	if len(d.upgradeReleases) == 1 {
		return nil, driver.ErrReleaseNotFound
	}
	return d.upgradeReleases[1:], nil
}

func (d *sqlReleaseReadDriver) readOne(key string) (*release.Release, error) {
	releases, err := d.read(key, 1, false)
	if err != nil {
		return nil, err
	}
	return releases[0], nil
}

// Read both tables in one statement under Helm's configured PostgreSQL role
// and RLS policies. Limit the selected revision bodies and custom labels before
// transferring them, and verify the decoded data fits the shared byte budget.
func (d *sqlReleaseReadDriver) read(key string, limit int, includeDeployed bool) (result []*release.Release, resultErr error) {
	ctx := d.ctx
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if chartutil.ValidateReleaseName(d.name) != nil || len(validation.IsDNS1123Label(d.namespace)) != 0 {
		return nil, resource.NewError("INVALID_REQUEST", "Invalid native Helm release identity")
	}
	db := sql.OpenDB(d.connector)
	defer func() {
		if err := db.Close(); resultErr == nil && err != nil {
			result, resultErr = nil, err
		}
		if resultErr != nil && ctx.Err() != nil {
			result, resultErr = nil, ctx.Err()
		}
	}()
	queryCtx, cancel := context.WithCancel(ctx)
	rows, err := db.QueryContext(queryCtx, `WITH latest AS (
		  SELECT key, version, status, body, namespace
		  FROM releases_v1
		  WHERE namespace = $1 AND name = $2 AND owner = 'helm' AND (key = $3 OR $3 = '')
		  ORDER BY version DESC LIMIT $4
		), candidates AS (
		  SELECT key, version, status, body, namespace FROM latest
		  UNION ALL
		  (SELECT key, version, status, body, namespace
		   FROM releases_v1
		   WHERE $5 AND namespace = $1 AND name = $2 AND owner = 'helm' AND status = 'deployed'
		     AND EXISTS (SELECT 1 FROM latest
		       WHERE status NOT IN ('deployed', 'pending-install', 'pending-upgrade', 'pending-rollback'))
		   ORDER BY version DESC LIMIT 1)
		)
		SELECT r.key, r.version, r.status,
		  CASE WHEN r.encoded_bytes <= $6 THEN r.body END,
		  CASE WHEN r.encoded_bytes <= $6 THEN
		    (SELECT json_agg(json_build_array(labels.key, labels.value))
		     FROM (SELECT key, value FROM custom_labels_v1
		           WHERE releaseKey = r.key AND releaseNamespace = r.namespace LIMIT $7) labels)
		  END
		FROM (
		  SELECT key, version, status, body, namespace,
		    sum(octet_length(body)) OVER (ORDER BY version DESC ROWS UNBOUNDED PRECEDING) AS encoded_bytes
		  FROM candidates
		) r
		ORDER BY r.version DESC`, d.namespace, d.name, key, limit, includeDeployed,
		base64.StdEncoding.EncodedLen(resource.MaxMessageBytes), maxSQLReleaseLabels+1)
	if err != nil {
		cancel()
		return nil, err
	}
	defer func() {
		// Stop streaming if a row fails validation or exceeds the read budget.
		cancel()
		_ = rows.Close()
	}()

	var releases []*release.Release
	remaining := resource.MaxMessageBytes
	prefix := d.keyPrefix()
	for rows.Next() {
		var rowKey, rowStatus string
		var version int
		var body sql.NullString
		var labels []byte
		if err := rows.Scan(&rowKey, &version, &rowStatus, &body, &labels); err != nil {
			return nil, err
		}
		if version <= 0 || rowKey != prefix+strconv.Itoa(version) ||
			(len(releases) > 0 && version >= releases[len(releases)-1].Version) {
			return nil, errHelmSQLTargetChanged
		}
		remaining -= len(labels)
		if !body.Valid || remaining < 0 {
			return nil, errHelmSQLReadLimit
		}
		rel, size, err := decodeHelmSQLRelease(body.String, remaining)
		if err != nil {
			return nil, err
		}
		remaining -= size
		if rel.Name != d.name || rel.Namespace != d.namespace || rel.Version != version ||
			rel.Info == nil || rel.Info.Status.String() != rowStatus {
			return nil, errHelmSQLTargetChanged
		}
		if err := loadHelmSQLLabels(rel, labels); err != nil {
			return nil, err
		}
		releases = append(releases, rel)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(releases) == 0 {
		return nil, driver.ErrReleaseNotFound
	}
	return releases, ctx.Err()
}

func loadHelmSQLLabels(rel *release.Release, data []byte) error {
	if len(data) == 0 {
		return nil
	}
	var labels [][2]*string
	if err := json.Unmarshal(data, &labels); err != nil {
		return err
	}
	if len(labels) > maxSQLReleaseLabels {
		return errHelmSQLReadLimit
	}
	rel.Labels = make(map[string]string, len(labels))
	for _, label := range labels {
		if label[0] == nil || label[1] == nil {
			return errHelmSQLTargetChanged
		}
		key := *label[0]
		if slices.Contains(driver.GetSystemLabels(), key) {
			continue
		}
		if _, exists := rel.Labels[key]; exists {
			return errHelmSQLTargetChanged
		}
		rel.Labels[key] = *label[1]
	}
	return nil
}

// Helm stores base64 JSON, with gzip used by current versions. Retain support
// for the uncompressed records accepted by Helm's SQL driver.
func decodeHelmSQLRelease(body string, limit int) (result *release.Release, size int, resultErr error) {
	decoded := bufio.NewReader(base64.NewDecoder(base64.StdEncoding, strings.NewReader(body)))
	header, _ := decoded.Peek(3)
	var reader io.Reader = decoded
	if bytes.Equal(header, []byte{0x1f, 0x8b, 0x08}) {
		compressed, err := gzip.NewReader(decoded)
		if err != nil {
			return nil, 0, err
		}
		defer func() {
			if err := compressed.Close(); resultErr == nil && err != nil {
				result, size, resultErr = nil, 0, err
			}
		}()
		reader = compressed
	}
	data, err := io.ReadAll(io.LimitReader(reader, int64(limit)+1))
	if err != nil {
		return nil, 0, err
	}
	if len(data) > limit {
		return nil, 0, errHelmSQLReadLimit
	}
	var rel release.Release
	if err := json.Unmarshal(data, &rel); err != nil {
		return nil, 0, err
	}
	return &rel, len(data), nil
}
