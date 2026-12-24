// Package host is everything the Helm module asks of the plugin that it is part of: live objects and the kinds
// that a connection serves, its two clients of the core API, and the facts of a release. The module imports
// nothing else of the plugin but package manifests, and the plugin implements Connection.
package host

import (
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"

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
}

// Connection is one login to one cluster.
type Connection interface {
	cluster.Connection
	API
	Facts
}
