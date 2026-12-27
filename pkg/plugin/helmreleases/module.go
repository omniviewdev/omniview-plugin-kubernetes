// Package helmreleases is what the plugin knows of Helm releases: a live list, the history and contents of one
// release, what runs of it, and what differs between two revisions. Nothing that a chart or a person
// supplied leaves it unmasked.
//
// It is a module of the Kubernetes plugin with one way in and one way out. Registration, Describe and
// Definition are what the plugin registers. Package host is all that it asks of the plugin, which shares its
// connection, its login and its watches through it. What is not about Helm, such as masking, comparing and the
// live state of objects, is in package manifests. A test keeps every other import of the plugin out.
//
// It answers every read of a release that the plugin offers as a format, two actions that compare, and every change of a
// release. The package that it replaces, pkg/plugin/helm, still has the other actions, the repositories and the charts,
// which it fetches for the module too. Only package operate runs Helm here.
package helmreleases

import (
	"context"
	"errors"
	"os"
	"slices"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/operate"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const whatIsListed = "Releases that Helm stores in Secrets or ConfigMaps are listed. Another storage of Helm is not read."

// CheckStorage refuses a Helm that is set to store its releases outside of the cluster. An empty list would say that
// there are none.
func CheckStorage() error {
	if os.Getenv("HELM_DRIVER") == "sql" {
		return resource.NewError("UNSUPPORTED", "Helm is set to store releases in an SQL database (HELM_DRIVER=sql). Omniview reads the releases that Helm stores in the cluster, in Secrets or ConfigMaps, so it cannot show these.")
	}
	return nil
}

// The list format says where a release stands, from what Helm stored. The host opens it for more than a
// page of releases, so it never follows a workload. The health format is the same row with the health of
// its workloads. The detail format reads the history and the contents of one release, and the live format
// what runs of it, so they answer only a read that names one.
var (
	releaseFormat = resource.Representation{ID: "helm.release", Revision: "4"}
	healthFormat  = resource.Representation{ID: "helm.release.health", Revision: "1"}
	detailFormat  = resource.Representation{ID: "helm.release.detail", Revision: "4"}
	liveFormat    = resource.Representation{ID: "helm.release.live", Revision: "2"}
	// The index format is made from the labels of the stored Secrets alone. The host searches names with
	// it and keeps no body, so its reads never cost a payload.
	indexFormat = resource.Representation{ID: "helm.release.index", Revision: "1"}

	formats = []resource.Representation{releaseFormat, healthFormat, detailFormat, liveFormat, indexFormat}
)

// Event is what the host is told of a change while it runs.
type Event = operate.Event

// Client is the module on one connection. It holds what was read of the releases, never a login.
type Client struct {
	from   host.Connection
	reader *releases.Stores
	pages  continuations
	// operations change releases. The other clients of the connection share them.
	operations *Operations
	// loans are shared by all connections of the plugin.
	loans *Loans
	// storage is where Helm is set to keep new releases.
	storage string
}

func NewClient(from host.Connection, operations *Operations, loans *Loans) *Client {
	driver := os.Getenv("HELM_DRIVER")
	inConfigMaps, storage := driver == "configmap" || driver == "configmaps", "secret"
	if inConfigMaps {
		storage = "configmap"
	}
	return &Client{from: from, reader: releases.Open(from, inConfigMaps), operations: operations, loans: loans, storage: storage}
}

// Registration puts the module before the registration of the code that it replaces: every read and its own
// actions are the module's, and the other actions go to former as before. T is the plugin's client of a
// connection, and client finds the module's.
func Registration[T any](former resource.Registration[T], client func(context.Context, *T, resource.AccessRoute) (*Client, error)) resource.Registration[T] {
	out := former
	out.Actions = slices.Concat(former.Actions, readActions(), changeActions())
	open := func(ctx context.Context, native *T, route resource.AccessRoute) (*Client, error) {
		if err := CheckStorage(); err != nil {
			return nil, err
		}
		return client(ctx, native, route)
	}
	out.Get = func(ctx context.Context, native *T, req resource.GetRequest) (resource.Record, error) {
		c, err := open(ctx, native, req.Route)
		if err != nil {
			return resource.Record{}, err
		}
		record, err := getRelease(ctx, c, req)
		return record, classify(err)
	}
	out.Enumerate = func(ctx context.Context, native *T, req resource.EnumerateRequest) (resource.SourcePage, error) {
		c, err := open(ctx, native, req.Target.Route)
		if err != nil {
			return resource.SourcePage{}, err
		}
		page, err := enumerateReleases(ctx, c, req)
		return page, classify(err)
	}
	out.Source = func(ctx context.Context, native *T, req resource.SourceRequest, emit resource.SourceEmitter) error {
		c, err := open(ctx, native, req.Target.Route)
		if err != nil {
			return err
		}
		return classify(followReleases(ctx, c, req, emit))
	}
	out.Action = func(ctx context.Context, native *T, req resource.ActionRequest) (resource.Value, error) {
		if !IsAction(req.Action) {
			return former.Action(ctx, native, req)
		}
		c, err := open(ctx, native, req.Route)
		if err != nil {
			return resource.Value{}, err
		}
		value, err := runAction(ctx, c, req)
		return value, classify(err)
	}
	out.StreamAction = func(ctx context.Context, native *T, req resource.ActionRequest, events chan<- Event) error {
		c, err := open(ctx, native, req.Route)
		if err != nil {
			return err
		}
		return classify(streamAction(ctx, c, req, events))
	}
	return out
}

// Describe adds the module to the type of the code that it replaces. The key, the identity, the facts and the
// links of the type stay as they are.
func Describe(former resource.ResourceType) resource.ResourceType {
	out := former
	out.Description = "A release that Helm installed, as its newest stored revision says. " + whatIsListed
	out.Keywords = []string{"helm"}
	out.QueryDimensions = append(slices.Clone(former.QueryDimensions), resource.Dimension{Name: "name", SelectsID: true})
	out.Representations = slices.Clone(formats)
	out.DefaultRepresentation, out.ModelRepresentation = releaseFormat.ID, indexFormat.ID
	out.Capabilities = append(slices.Clone(former.Capabilities), resource.Capability{Operation: resource.OperationSourceUpdates, Guarantee: resource.ContinuityBestEffort})
	scope := make(resource.QueryScope, len(out.QueryDimensions))
	for i, dimension := range out.QueryDimensions {
		scope[i] = resource.ScopeConstraint{Dimension: dimension.Name, Match: resource.ScopeAny}
	}
	for i := range out.Capabilities {
		out.Capabilities[i].Scope = scope
	}
	return out
}

// Definition is the columns of a generic list.
func Definition() resource.ResourceDefinition {
	return resource.ResourceDefinition{ColumnDefs: []resource.ColumnDefinition{
		{ID: "name", Header: "Name", Accessors: "metadata.name"},
		{ID: "namespace", Header: "Namespace", Accessors: "metadata.namespace"},
		{ID: "chart", Header: "Chart", Accessors: "chart"},
		{ID: "app_version", Header: "App Version", Accessors: "appVersion"},
		{ID: "revision", Header: "Revision", Accessors: "revision"},
		{ID: "status", Header: "Status", Accessors: "status", ColorMap: map[string]string{
			"deployed": "success", "failed": "danger", "pending-install": "warning", "pending-upgrade": "warning", "pending-rollback": "warning",
			"superseded": "neutral", "uninstalling": "warning", "uninstalled": "neutral", "unreadable": "danger",
		}},
		{ID: "updated", Header: "Updated", Accessors: "updated", Formatter: "AGE"},
	}}
}

// SourceRevision is the token that an action on a release was prepared against.
func SourceRevision(revision int, uid string) *string { return releases.SourceRevision(revision, uid) }

// Redact, RedactManifests and RedactValues mask what the replaced package still reads itself.
func Redact(record []byte) (map[string]any, error)      { return releases.Redact(record) }
func RedactManifests(manifests ...string) []string      { return releases.RedactManifests(manifests...) }
func RedactValues(values map[string]any) map[string]any { return releases.RedactValues(values) }

// Failure tells what an error of Helm is about without quoting it.
func Failure(text string) string { return releases.Failure(text) }

// Redacted says that a value came from one of them, so it must not be written back.
func Redacted(value any) bool { return manifests.Redacted(value) }

// origin is what every address of an answer has in common.
type origin struct{ provider, authority, typ string }

func getRelease(ctx context.Context, c *Client, req resource.GetRequest) (resource.Record, error) {
	// The controller admits exactly one namespace. A revision number is not
	// an incarnation: uninstalling and reinstalling can reuse it.
	if req.Reference.Incarnation != nil {
		return resource.Record{}, resource.NewError("RESET_REQUIRED", "Helm cannot verify a release incarnation.")
	}
	address := req.Reference.Address
	from := origin{address.Provider, address.Authority, address.Type}
	namespace := address.Scope[0].Value
	if len(validation.IsDNS1123Label(namespace)) != 0 || len(validation.IsDNS1123Subdomain(address.ID)) != 0 {
		return resource.Record{}, resource.NewError("INVALID_REQUEST", "Choose a valid namespace and release name.")
	}
	if req.Representation == indexFormat.ID {
		rows, _, err := c.reader.Index(ctx, releases.Scope{Namespace: namespace, Names: []string{address.ID}})
		if err != nil {
			return resource.Record{}, err
		}
		if len(rows) == 0 {
			return resource.Record{}, resource.NewError("NOT_FOUND", "The requested Helm release was not found.")
		}
		return c.record(rows[0], rows[0].Object(), indexFormat, from)
	}
	if opened(req.Representation) {
		c.reader.Touch(namespace, address.ID, interestIn(req.Representation))
		return openRelease(ctx, c, req.Representation, namespace, address.ID, from)
	}
	row, err := c.reader.Get(ctx, namespace, address.ID)
	if err != nil {
		return resource.Record{}, err
	}
	return c.row(row, req.Representation, unfollowed, from)
}

// interestIn is what somebody wants who reads a release once. The record is what a page reads when it opens.
func interestIn(format string) manifests.Interest {
	if format == liveFormat.ID {
		return manifests.Asked
	}
	return manifests.Opened
}

// opened says that a format belongs to one release and is read for it.
func opened(format string) bool { return format == detailFormat.ID || format == liveFormat.ID }

// openRelease answers a format that belongs to one release.
func openRelease(ctx context.Context, c *Client, format, namespace, name string, from origin) (resource.Record, error) {
	if format == liveFormat.ID {
		live, err := c.reader.Live(ctx, namespace, name)
		if err != nil {
			return resource.Record{}, err
		}
		return c.record(live.Row, live.Object(), liveFormat, from)
	}
	detail, err := c.reader.Describe(ctx, namespace, name)
	if err != nil {
		return resource.Record{}, err
	}
	return c.record(detail.Row, detail.Object(), detailFormat, from)
}

// unfollowed is the health in an answer that holds no watch.
var unfollowed = map[string]any{"state": "unknown", "reason": "This read does not follow the workloads.", "unobserved": []any{}}

// leftOpen says that a run of this plugin ended without a result in the newest record.
func (c *Client) leftOpen(row releases.Row) bool {
	return c.operations != nil && c.operations.LeftOpen(releases.Key{Namespace: row.Namespace, Name: row.Name}, row.Revision, row.Status, row.Updated)
}

// row answers a release in a format of a list.
func (c *Client) row(row releases.Row, format string, health map[string]any, from origin) (resource.Record, error) {
	object := row.Object()
	if c.leftOpen(row) {
		object["over"] = true // Nothing of Omniview works on it any more. The record alone still says so.
	}
	switch format {
	case indexFormat.ID:
		return c.record(row, object, indexFormat, from)
	case healthFormat.ID:
		object["health"] = health
		return c.record(row, object, healthFormat, from)
	}
	return c.record(row, object, releaseFormat, from)
}

func (c *Client) record(row releases.Row, object map[string]any, format resource.Representation, from origin) (resource.Record, error) {
	body, err := resource.ValueFromNative(object)
	if err != nil {
		return resource.Record{}, err
	}
	coverage := resource.Coverage{Kind: "complete"}
	switch {
	case row.Payload == releases.PayloadRead:
	case row.Problem != "":
		coverage = resource.Coverage{Kind: "partial", Reason: row.Problem}
	default:
		coverage = resource.Coverage{Kind: "partial", Reason: "The stored record is not read yet."}
		if format == indexFormat {
			coverage.Reason = "This format does not read the stored record."
		}
	}
	reference := from.reference(releases.Key{Namespace: row.Namespace, Name: row.Name})
	out := resource.Record{Reference: reference, Body: body, Representation: format, Coverage: coverage, SourceRevision: row.SourceRevision()}
	if row.Kept != nil {
		out.Derived = c.from.Derive(row.Kept, reference)
	}
	return out, nil
}

func (o origin) reference(k releases.Key) resource.ResourceReference {
	return resource.ResourceReference{Address: resource.ResourceAddress{
		Provider: o.provider, Authority: o.authority, Type: o.typ, Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: k.Namespace}}, ID: k.Name,
	}}
}

// Never surface server responses, cluster addresses or client-go diagnostics.
func classify(err error) error {
	var told *resource.ResourceOperationError
	switch {
	case err == nil, errors.As(err, &told), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	case errors.Is(err, releases.ErrNotFollowed):
		return resource.NewError("FORBIDDEN", "This context may list Helm releases but not watch them. Read them without updates.")
	case errors.Is(err, releases.ErrTooMany):
		return resource.NewError("RESOURCE_LIMIT", "Too many stored Helm revisions for one read. Choose a namespace.")
	case errors.Is(err, releases.ErrMissing):
		return resource.NewError("NOT_FOUND", "Helm no longer stores this revision or object.")
	case errors.Is(err, releases.ErrUnreadable):
		return resource.NewError("UNSUPPORTED", "Helm stores this revision, but its record cannot be read.")
	case errors.Is(err, releases.ErrTooLarge):
		return resource.NewError("RESOURCE_LIMIT", "This revision is too large to read one object of it.")
	case apierrors.IsForbidden(err):
		return resource.NewError("FORBIDDEN", "The selected context cannot perform this Kubernetes read.")
	case cluster.LoginRefused(err):
		return resource.NewError("UNAUTHORIZED", "Authenticate the selected Kubernetes context and reconnect.")
	case apierrors.IsNotFound(err):
		return resource.NewError("NOT_FOUND", "The requested Helm release was not found.")
	case apierrors.IsTimeout(err), apierrors.IsServerTimeout(err):
		return resource.NewError("TIMEOUT", "The Kubernetes read timed out.")
	default:
		return resource.NewError("UNAVAILABLE", "Could not read from the selected Kubernetes context.")
	}
}

// Installed is a release with its chart, as the open lists of a connection hold it.
type Installed struct {
	Namespace, Name, Chart, Version, App string
	Revision                             int
	// First is when the release began, and From the source of its chart, where Omniview took it from there.
	First string
	From  host.Home
}

// Installed answers the releases that are followed at the moment, and asks the cluster nothing. An uninstalled one of
// which only the history is left is none of them. all says that no release can be missing, and known that anybody
// follows them.
func (c *Client) Installed() (installed []Installed, all, known bool) {
	rows, all, known := c.reader.Installed()
	for _, row := range rows {
		if row.Status != "uninstalled" {
			installed = append(installed, Installed{row.Namespace, row.Name, row.Chart, row.ChartVersion, row.AppVersion, row.Revision, row.FirstDeployed, row.From})
		}
	}
	return installed, all, known
}
