package releases

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"iter"
	"strings"

	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// storage is one kind of object that Helm keeps releases in. Names, labels and the record are the same in both. A
// Secret has a type beside them.
type storage struct {
	// word is what an answer says, and name what a person reads.
	word, name string
	resource   schema.GroupVersionResource
	kind       cluster.Kind
	// fields selects the storage objects among all of the kind, where a field can.
	fields string
	list   func(ctx context.Context, from host.API, namespace string, options metav1.ListOptions) (page iter.Seq[entry], next string, err error)
	// text answers the record in an object that another reader holds, and whether the object can be one.
	text func(object *unstructured.Unstructured) ([]byte, bool)
}

var (
	inSecrets = &storage{
		word: "secret", name: "Secrets", resource: v1.SchemeGroupVersion.WithResource("secrets"), kind: cluster.Kind{Resource: "secrets"}, fields: "type=" + storageType,
		list: func(ctx context.Context, from host.API, namespace string, options metav1.ListOptions) (iter.Seq[entry], string, error) {
			page, err := from.Secrets().Secrets(namespace).List(ctx, options)
			if err != nil {
				return nil, "", err
			}
			return func(yield func(entry) bool) {
				for i := range page.Items {
					if s := &page.Items[i]; s.Type == storageType && !yield(entryOf(&s.ObjectMeta, s.Data["release"])) {
						return
					}
				}
			}, page.Continue, nil
		},
		text: func(object *unstructured.Unstructured) ([]byte, bool) {
			if kind, _ := object.Object["type"].(string); kind != storageType {
				return nil, false
			}
			text, err := base64.StdEncoding.DecodeString(released(object))
			return text, err == nil
		},
	}
	inConfigMaps = &storage{
		word: "configmap", name: "ConfigMaps", resource: v1.SchemeGroupVersion.WithResource("configmaps"), kind: cluster.Kind{Resource: "configmaps"},
		list: func(ctx context.Context, from host.API, namespace string, options metav1.ListOptions) (iter.Seq[entry], string, error) {
			page, err := from.ConfigMaps().ConfigMaps(namespace).List(ctx, options)
			if err != nil {
				return nil, "", err
			}
			return func(yield func(entry) bool) {
				for i := range page.Items {
					if s := &page.Items[i]; !yield(entryOf(&s.ObjectMeta, []byte(s.Data["release"]))) {
						return
					}
				}
			}, page.Continue, nil
		},
		text: func(object *unstructured.Unstructured) ([]byte, bool) { return []byte(released(object)), true },
	}
)

func released(object *unstructured.Unstructured) string {
	data, _ := object.Object["data"].(map[string]any)
	text, _ := data["release"].(string)
	return text
}

func entryOf(object *metav1.ObjectMeta, data []byte) entry {
	k, revision, at, _ := markOf(&metav1.PartialObjectMetadata{ObjectMeta: *object}, Scope{})
	return entry{k, revision, at, data, madeBy(object.ManagedFields)}
}

// madeBy answers the name of the client that stored a revision. Every later write of the record, such as the one that
// calls it superseded, has a manager too, and the last one says nothing of who made the revision. The label of the
// number is written once and never changed, so it stays with the first.
func madeBy(fields []metav1.ManagedFieldsEntry) string {
	for _, field := range fields {
		var owned struct {
			Metadata struct {
				Labels map[string]json.RawMessage `json:"f:labels"`
			} `json:"f:metadata"`
		}
		if field.FieldsV1 == nil || field.Subresource != "" || json.Unmarshal(field.FieldsV1.GetRawBytes(), &owned) != nil {
			continue
		}
		if _, ok := owned.Metadata.Labels["f:version"]; ok {
			return manifests.Clip(manifests.Plain(field.Manager), 128)
		}
	}
	return ""
}

// of says that it is a revision of a release in a scope. An object that Helm did not write is none.
func (e entry) of(scope Scope) bool { return e.revision != 0 && scope.has(e.key) }

func (s *storage) options(scope Scope) metav1.ListOptions {
	selector := "owner=helm"
	switch n := len(scope.Names); {
	case n == 1:
		selector = "name=" + scope.Names[0] + "," + selector
	case n > 1 && n <= maxSelected:
		selector = "name in (" + strings.Join(scope.Names, ",") + ")," + selector
	}
	return metav1.ListOptions{LabelSelector: selector, FieldSelector: s.fields}
}

// named selects one object.
func (s *storage) named(name string) string {
	if s.fields == "" {
		return "metadata.name=" + name
	}
	return "metadata.name=" + name + "," + s.fields
}

// metadata answers what the index needs of an object that another reader holds, and nil for one that is no storage.
func (s *storage) metadata(object *unstructured.Unstructured) *metav1.PartialObjectMetadata {
	if kind, _ := object.Object["type"].(string); s == inSecrets && kind != storageType {
		return nil
	}
	return &metav1.PartialObjectMetadata{ObjectMeta: metadataOf(object)}
}

func metadataOf(object *unstructured.Unstructured) metav1.ObjectMeta {
	return metav1.ObjectMeta{
		Name: object.GetName(), Namespace: object.GetNamespace(), Labels: object.GetLabels(), UID: object.GetUID(), ResourceVersion: object.GetResourceVersion(),
	}
}

func (s *storage) read(object *unstructured.Unstructured) (entry, bool) {
	data, ok := s.text(object)
	metadata := metadataOf(object)
	metadata.ManagedFields = object.GetManagedFields()
	return entryOf(&metadata, data), ok
}

// failure never forwards raw server bodies or transport errors into the UI.
func (s *storage) failure(ctx context.Context, err error) error {
	switch {
	case ctx.Err() != nil:
		return ctx.Err()
	case apierrors.IsForbidden(err):
		return apierrors.NewForbidden(resource, "", errors.New("listing Helm storage "+s.name+" is not permitted"))
	case cluster.PathRefused(err):
		return ErrUnavailable
	case cluster.LoginRefused(err):
		return apierrors.NewUnauthorized("cluster authentication required")
	default:
		return ErrUnavailable
	}
}
