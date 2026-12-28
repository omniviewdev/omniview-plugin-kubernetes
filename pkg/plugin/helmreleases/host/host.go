// Package host is everything the Helm module asks of the plugin that it is part of: live objects and the kinds
// that a connection serves, its two clients of the core API, and the facts of a release. The module imports
// nothing else of the plugin but package manifests, and the plugin implements Connection.
package host

import (
	"context"
	"net/http"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// API is the transport of Helm's storage reader, with the login of the connection.
type API interface {
	Secrets() core.SecretsGetter
	ConfigMaps() core.ConfigMapsGetter
	Metadata() metadata.Interface
}

// Facts says what the plugin draws and links of a release.
type Facts interface {
	// Keep answers what Derive needs of one stored record, or nil. objects are those of its
	// manifest, without their fields, or nil when it was not read whole. It keeps nothing of either.
	Keep(record []byte, objects []manifests.Entry) any
	// Derive answers the facts of a release from what was kept, with the kinds that the cluster serves now.
	Derive(kept any, release resource.ResourceReference) *resource.DerivedFacts
	// Look answers what may be told on of the icon and the sources that a chart declares: nothing that could hold a login.
	Look(icon string, sources []string) (string, []string)
}

// Access is the login of the connection for work that outlives one request: its transport has no limit for a body or a time.
// The transport of Client counts each write for the run that its context names, as it is handed out (package writeoutcome).
type Access struct {
	Config *rest.Config
	Client *http.Client
	// Session names one opening of the connection. Another one can have another login.
	Session string
}

// Operator holds the connection for a change of the cluster.
type Operator interface {
	// Operate calls work with the login, and keeps it until work returns. The context of work ends when the connection
	// is being closed, which waits for work: it stops what it does and tells how that ended. The end of ctx does not end it.
	Operate(ctx context.Context, work func(context.Context, Access)) error
}

// ChartRef names one version of a chart: of a configured repository, or of a registry (oci://host/path).
type ChartRef struct {
	Repository, Chart, Reference, Version string
	// Mark tells which address the repository had when it was chosen. Another repository can take the name.
	Mark string
	// Digest is what the package has to be, when a person states it or looked at it. The plan compares it.
	Digest string
	// Hub says that Repository is the name of one on Artifact Hub.
	Hub bool
}

// Package is a chart as its source gave it.
type Package struct {
	Data []byte
	// Origin and Address say where it came from, without any login.
	Origin, Address string
	// Digest is the one that the source states of the package (sha256:…), or empty when it states none. ManifestDigest is
	// what names the version in a registry.
	Digest, ManifestDigest string
	// Signature is "notVerified" when the source has a provenance file of Helm for the package, and "unsigned" when a
	// repository over HTTP answered that it has none. Everything else is "notChecked", also a registry without one: it
	// often holds signatures of Cosign or Notation.
	Signature string
	// Repository is the address of the repository of a chart of Artifact Hub. No source has it yet.
	Repository string
}

// Home is a source by its id, and by a mark that tells its address from another one under the same name. It is empty for a
// chart of no source.
type Home struct{ ID, Mark string }

// Charts fetches charts with the logins that the Helm client of this machine has. No login is in an answer or an error.
// An error that is an sdk error can be printed.
type Charts interface {
	Chart(ctx context.Context, ref ChartRef) (Package, error)
	// KeepSource puts the repository of a chart of Artifact Hub into the list of sources, once its install starts.
	// It answers the id of the source.
	KeepSource(name, address, chart, version string) (id string, _ error)
	// Home answers the source that a chart comes from. kept is what KeepSource answered of one of Artifact Hub.
	Home(ref ChartRef, kept string) Home
	// TookFrom remembers the source of a revision, by the uid of the object that holds its record. Origin answers it, or
	// nothing for one that Omniview did not make.
	TookFrom(revision int, uid string, home Home)
	Origin(revision int, uid string) Home
}

// Connection is one login to one cluster.
type Connection interface {
	Charts
	cluster.Connection
	API
	Facts
	Operator
	// Lease calls work while the connection is held open, as one read does. ctx ends when the connection is being closed, which
	// waits for work, and one that is being closed or was opened again since leases nothing. Lease answers an error in all of these cases.
	Lease(ctx context.Context, work func(context.Context) error) error
}
