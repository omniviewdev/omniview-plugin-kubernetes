package helm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"
)

// The two storages of Helm in a cluster, by the plural of their kind.
const (
	storedInSecrets    = "secrets"
	storedInConfigMaps = "configmaps"
)

// configuredStorage is the one that Helm is set to, where a new release goes.
func configuredStorage() string {
	switch storage := os.Getenv("HELM_DRIVER"); storage {
	case "", "secret", "secrets":
		return storedInSecrets
	case "configmap", "configmaps":
		return storedInConfigMaps
	default:
		return storage
	}
}

// storageOf answers the storage of a configuration, or nothing for one that is not in the cluster.
func storageOf(cfg *action.Configuration) string {
	switch cfg.Releases.Name() {
	case driver.SecretsDriverName:
		return storedInSecrets
	case driver.ConfigMapsDriverName:
		return storedInConfigMaps
	}
	return ""
}

// namedReleaseMetadata fetches one page of Helm storage metadata inside a
// kubernetes.helm.release.list span. Only counts and sizes are recorded.
func namedReleaseMetadata(ctx context.Context, c *clients.ClientSet, storage, namespace string, size int, cursor *string, name string) (metav1.PartialObjectMetadataList, error) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.helm.release.list", trace.WithAttributes(
		attribute.Int("pages", 1),
		attribute.Int("page_size", size),
		attribute.Bool("named", name != ""),
		attribute.Bool("continued", cursor != nil),
	))
	start := time.Now()
	bytesRead := 0
	page, err := fetchReleaseMetadata(ctx, c, storage, namespace, size, cursor, name, &bytesRead)
	span.SetAttributes(attribute.Int("items", len(page.Items)), attribute.Int("bytes", bytesRead))
	cls := diag.EndSpan(span, err, false)
	logging.Default().Named("helm").Debugw(ctx, "Helm release metadata page fetched", append([]any{
		"namespace", namespace, "items", len(page.Items), "bytes", bytesRead,
		"duration_ms", time.Since(start).Milliseconds(),
	}, cls.LogFields()...)...)
	return page, err
}

func fetchReleaseMetadata(ctx context.Context, c *clients.ClientSet, storage, namespace string, size int, cursor *string, name string, bytesRead *int) (metav1.PartialObjectMetadataList, error) {
	var page metav1.PartialObjectMetadataList
	if c == nil || c.RESTConfig == nil || c.HTTPClient == nil || c.HTTPClient.Transport == nil {
		return page, resource.NewError("UNAVAILABLE", "Helm metadata requires the existing auth-aware bounded Kubernetes HTTP client")
	}
	u, _, err := rest.DefaultServerUrlFor(c.RESTConfig)
	if err != nil {
		return page, err
	}
	u.Path = strings.TrimSuffix(u.Path, "/") + "/api/v1"
	if namespace != "" {
		u.Path += "/namespaces/" + url.PathEscape(namespace)
	}
	u.Path += "/" + storage
	q := u.Query()
	selector := "owner=helm"
	if name != "" {
		selector += ",name=" + name
	}
	q.Set("labelSelector", selector)
	q.Set("limit", strconv.Itoa(size))
	if cursor != nil {
		q.Set("continue", *cursor)
	}
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return page, err
	}
	req.Header.Set("Accept", "application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1")
	response, err := c.HTTPClient.Do(req)
	if err != nil {
		return page, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return page, apierrors.NewGenericServerResponse(response.StatusCode, http.MethodGet, schema.GroupResource{Resource: storage}, "", "Helm storage metadata request failed", 0, false)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, (32<<20)+1))
	*bytesRead = len(data)
	if err != nil {
		return page, err
	}
	if len(data) > 32<<20 {
		return page, fmt.Errorf("Helm storage metadata exceeds 32 MiB")
	}
	if err = resource.ValidateJSON(data); err != nil {
		return page, err
	}
	if err = json.Unmarshal(data, &page); err != nil {
		return page, err
	}
	if len(page.Items) > size {
		return page, fmt.Errorf("Helm storage ignored page limit")
	}
	return page, nil
}

type releaseStorageIdentity struct {
	version int
	uid     string
}

type namedReleaseSnapshot struct {
	release  *release.Release
	identity releaseStorageIdentity
	revision *string
}

// getNamedRelease shares one native lookup across reads and schema acquisition.
// Kubernetes drivers use bounded named metadata before a single versioned GET.
// Another storage, as the one in memory, uses Helm's named Last.
func getNamedRelease(ctx context.Context, c *clients.ClientSet, cfg *action.Configuration, namespace, name string, expected *string) (namedReleaseSnapshot, error) {
	var snapshot namedReleaseSnapshot
	if err := ctx.Err(); err != nil {
		return snapshot, err
	}
	get := action.NewGet(cfg)
	if storage := storageOf(cfg); storage != "" {
		identity, err := latestReleaseIdentity(ctx, c, storage, namespace, name)
		if err != nil {
			return snapshot, err
		}
		snapshot.identity = identity
		get.Version = identity.version
		if expected != nil && identity.uid != "" {
			snapshot.revision = helmReleaseSourceRevision(identity.version, identity.uid, time.Time{})
			if snapshot.revision == nil || *snapshot.revision != *expected {
				return snapshot, resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
			}
		}
	}
	rel, err := get.Run(name)
	if err != nil {
		return snapshot, err
	}
	if err := installedWhereStored(rel, namespace); err != nil {
		return snapshot, err
	}
	if rel.Name != name || (snapshot.identity.version != 0 && rel.Version != snapshot.identity.version) {
		return snapshot, resource.NewError("RESET_REQUIRED", "The installed Helm release target changed")
	}
	snapshot.release = rel
	if expected != nil {
		revision := snapshot.sourceRevision()
		if revision == nil || *revision != *expected {
			return snapshot, resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
		}
	}
	return snapshot, nil
}

// installedWhereStored refuses a release whose records are in another namespace than its objects. Helm finds both by
// one namespace, so an action would look for the objects in the wrong place.
func installedWhereStored(rel *release.Release, storage string) error {
	if rel.Namespace == storage {
		return nil
	}
	return resource.NewError("UNSUPPORTED", "The records of this release are not in the namespace that it is installed in, as Flux keeps them. Change it where it is declared.")
}

// verifyCurrent brackets the release body read with current named evidence.
func (snapshot namedReleaseSnapshot) verifyCurrent(ctx context.Context, c *clients.ClientSet, cfg *action.Configuration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	rel := snapshot.release
	if snapshot.identity.version != 0 {
		current, err := latestReleaseIdentity(ctx, c, storageOf(cfg), rel.Namespace, rel.Name)
		if err != nil {
			return err
		}
		if current != snapshot.identity {
			return resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
		}
		return nil
	}
	current, err := cfg.Releases.Last(rel.Name)
	if err != nil {
		return err
	}
	latest := namedReleaseSnapshot{release: current}
	expected, revision := snapshot.sourceRevision(), latest.sourceRevision()
	if current.Name != rel.Name || current.Namespace != rel.Namespace || expected == nil || revision == nil || *expected != *revision {
		return resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
	}
	return nil
}

var errNoRelease = errors.New("no such Helm release")

// latestReleaseIdentity scans native metadata pages, never release bodies.
func latestReleaseIdentity(ctx context.Context, c *clients.ClientSet, storage, namespace, name string) (releaseStorageIdentity, error) {
	var cursor *string
	var latest releaseStorageIdentity
	pages, items := 0, 0
	for {
		page, err := namedReleaseMetadata(ctx, c, storage, namespace, 256, cursor, name)
		if err != nil {
			return releaseStorageIdentity{}, err
		}
		pages++
		items += len(page.Items)
		for _, entry := range page.Items {
			version, err := strconv.Atoi(entry.Labels["version"])
			if err != nil || version < 1 {
				return releaseStorageIdentity{}, fmt.Errorf("invalid native Helm revision")
			}
			if version > latest.version {
				latest = releaseStorageIdentity{version: version, uid: string(entry.UID)}
			}
		}
		if page.Continue == "" {
			break
		}
		cursor = &page.Continue
	}
	trace.SpanFromContext(ctx).AddEvent("helm.release.latest_version", trace.WithAttributes(
		attribute.Int("pages", pages), attribute.Int("items", items), attribute.Int("latest", latest.version),
	))
	if latest.version == 0 {
		return releaseStorageIdentity{}, errNoRelease
	}
	return latest, nil
}
