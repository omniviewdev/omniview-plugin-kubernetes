package facts

import (
	"reflect"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The revisions of a rollout that moves only a tag or a digest differ in the facts that history tracks.
func TestADeploymentKeepsTheTagAndDigestOfItsImages(t *testing.T) {
	digest := "@sha256:" + strings.Repeat("a", 64)
	extract := func(group, name string, images ...string) resource.DerivedFacts {
		containers := make([]any, len(images))
		for i, image := range images {
			containers[i] = map[string]any{"name": "c", "image": image}
		}
		object := &unstructured.Unstructured{Object: map[string]any{"spec": map[string]any{"template": map[string]any{"spec": map[string]any{"containers": containers}}}}}
		var derived resource.DerivedFacts
		NewNative(group, name, "Kind", nil).For("kubernetes", "test").Extract(object, &derived)
		return derived
	}
	for _, tc := range []struct {
		name   string
		images []string
		want   []string
	}{
		{"a tag", []string{"nginx:1.25"}, []string{"docker.io/library/nginx:1.25"}},
		{"a digest", []string{"ghcr.io/shop/web" + digest}, []string{"ghcr.io/shop/web" + digest}},
		{"a tag and a digest behind a registry with a port", []string{"reg.example:5000/web:v2" + digest}, []string{"reg.example:5000/web:v2" + digest}},
		{"no tag", []string{"reg.example:5000/web"}, []string{"reg.example:5000/web"}},
		{"two tags of one repository, one of them twice", []string{"nginx:1", "nginx:1", "nginx:2"}, []string{"docker.io/library/nginx:1", "docker.io/library/nginx:2"}},
		{"a reference longer than a fact holds", []string{"nginx", "ghcr.io/" + strings.Repeat("a", 240) + digest}, nil},
	} {
		if got := extract("apps", "deployments", tc.images...).Facts[ImageReferences].Strings; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
	if _, kept := extract("apps", "statefulsets", "nginx:1").Facts[ImageReferences]; kept {
		t.Error("only a Deployment keeps the references")
	}
}
