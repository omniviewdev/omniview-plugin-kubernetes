// Package cluster is how the modules of the plugin read live objects: through the watches that a connection
// holds already. The plugin implements Connection.
package cluster

import (
	"context"
	"errors"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

type Kind struct{ Group, Resource string }

// String is the name that a permission is given for, such as deployments.apps.
func (k Kind) String() string {
	if k.Group == "" {
		return k.Resource
	}
	return k.Resource + "." + k.Group
}

// Judged says that a health rule reads the body of the kind. Of any other object the module needs to know
// only that it is there, so a named read asks for its metadata, and the contents of a Secret stay in the cluster.
func (k Kind) Judged() bool { return health.JudgedResource(k.Group, k.Resource) }

// Whole says that the body of the kind is read: it is judged, or it says what its Pods need.
func (k Kind) Whole() bool { return k.Judged() || k == Kind{Group: "batch", Resource: "cronjobs"} }

type Ref struct {
	Kind
	Namespace, Name string
}

// Query is one kind in one namespace; an empty namespace is every one the person may read.
type Query struct {
	Kind
	Namespace string
}

// Event is one step of a follow: exactly one of its fields is set. Synced ends the first snapshot.
type Event struct {
	// Set is the object as it is now. It is shared with other readers, so nobody changes it.
	Set    *unstructured.Unstructured
	Gone   *Ref
	Synced bool
}

var (
	// ErrNotShared says that no other reader holds the kind. It is not "none" and not "denied".
	ErrNotShared = errors.New("no other reader holds this kind")
	// ErrMoved ends a follow of one namespace when somebody follows every namespace. The next one joins that watch.
	ErrMoved = errors.New("a wider watch holds this kind now")
	// ErrNotServed says that the cluster has no such kind in that version.
	ErrNotServed = errors.New("the cluster does not serve this kind")
)

// LoginRefused says that a request failed for its login: the cluster refused it, or the program that makes one had none. The
// second is no answer of the cluster, and only its text tells it from a cluster that is away.
func LoginRefused(err error) bool {
	return apierrors.IsUnauthorized(err) || err != nil && (strings.Contains(err.Error(), "getting credentials") || strings.Contains(err.Error(), "failed to generate EKS token"))
}

// LoggingInMessage is how the connection words that a login failed and is made once more in a while. Nothing is sent until then.
const LoggingInMessage = "Logging in"

// LoggingIn says that an error is that.
func LoggingIn(err error) bool {
	told := new(resource.ResourceOperationError)
	return errors.As(err, &told) && told.Code == "UNAVAILABLE" && told.Message == LoggingInMessage
}

// PathRefusedMessage is how the connection words a path that was refused although the cluster takes the login, as by a proxy.
const PathRefusedMessage = "Login not accepted"

// PathRefused says that an error is that.
func PathRefused(err error) bool {
	var status apierrors.APIStatus
	return apierrors.IsUnauthorized(err) && errors.As(err, &status) && status.Status().Message == PathRefusedMessage
}

// Reader reads live objects through what the connection holds already.
type Reader interface {
	// Get answers from a held watch, else with one named read. NotFound and Forbidden keep their
	// Kubernetes meaning. Of a kind that is not Whole only the metadata is sure to be there.
	Get(context.Context, Ref) (*unstructured.Unstructured, error)
	// Follow shares the watch of whoever reads the kind, and opens one when nobody does. It calls emit in
	// order until the context ends or the watch is lost. It answers Forbidden when the kind may be listed and
	// not watched, and ErrMoved: what was told until then still holds. It never polls.
	Follow(ctx context.Context, query Query, emit func(Event) error) error
	// List reads the objects once, page by page, and leaves no watch behind. visit may keep an object, and nobody
	// changes one.
	List(ctx context.Context, query Query, visit func(*unstructured.Unstructured) error) error
	// Heads reads the metadata of the objects of a query, without what is in them: one page, after what next was before.
	// next is empty at the end.
	Heads(ctx context.Context, query Query, after string) (page []metav1.PartialObjectMetadata, next string, _ error)
	// Join is Follow of a watch that another reader holds. It answers ErrNotShared when there is none, and
	// when the last of those readers leaves: it never keeps a watch open.
	Join(ctx context.Context, query Query, emit func(Event) error) error
	// Held answers an object of a held watch, or nil. It asks the cluster nothing.
	Held(Ref) *unstructured.Unstructured
	// Holds says that a watch which covers the query is open and answers.
	Holds(Query) bool
}

// Served is how a cluster serves the kind that a manifest names.
type Served struct {
	Kind
	Namespaced bool
}

// Kinds translates the API version and kind of a manifest. It answers ErrNotServed for one the cluster does not have.
type Kinds interface {
	Resolve(ctx context.Context, apiVersion, kind string) (Served, error)
	// Changed is closed when the cluster serves other kinds, so that Resolve can answer differently.
	Changed() <-chan struct{}
}

// Connection is the objects and the kinds of one login to one cluster.
type Connection interface {
	Reader
	Kinds
}
