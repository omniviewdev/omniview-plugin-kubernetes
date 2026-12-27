package operate

import (
	"context"
	"net/http"
	"slices"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/metadata"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	choicesWithin = 5 * time.Second
	// maxChoices is how many names of a kind are told. They help to type, and are no list of what is there.
	maxChoices = 500
)

// choices are the kinds whose names a chart asks for in its values.
var choices = []struct {
	name       string
	of         schema.GroupVersionResource
	namespaced bool
	selector   string
}{
	{"storageClasses", schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}, false, ""},
	{"ingressClasses", schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingressclasses"}, false, ""},
	// Without the records of Helm, which no chart names.
	{"secrets", schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, true, "type!=helm.sh/release.v1"},
}

// Choices answers the names in a cluster that the values of a chart can name. The API server is asked for metadata alone, so
// nothing of a Secret but its name is told. A kind that this login may not list, or that had no answer in time, is left out.
func (o *Operations) Choices(ctx context.Context, from host.Connection, namespace string) (map[string]any, error) {
	found := make([][]string, len(choices))
	err := within(ctx, from, func(ctx context.Context, access way.Looking) error {
		ctx, cancel := context.WithTimeout(ctx, choicesWithin)
		defer cancel()
		reads := newLane(ctx, access, namespace).plain
		client, err := metadata.NewForConfigAndClient(metadata.ConfigFor(reads.config), &http.Client{Transport: reads.client.Transport})
		if err != nil {
			return err
		}
		_ = each(ctx, len(choices), func(i int) {
			var of metadata.ResourceInterface = client.Resource(choices[i].of)
			if choices[i].namespaced {
				of = client.Resource(choices[i].of).Namespace(namespace)
			}
			page, err := of.List(ctx, metav1.ListOptions{Limit: maxChoices, FieldSelector: choices[i].selector})
			if err != nil {
				return
			}
			found[i] = make([]string, 0, len(page.Items))
			for _, it := range page.Items {
				found[i] = append(found[i], it.Name)
			}
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	out := make(map[string]any, len(choices))
	for i, names := range found {
		if names != nil {
			slices.Sort(names)
			out[choices[i].name] = manifests.List(names)
		}
	}
	return out, nil
}
