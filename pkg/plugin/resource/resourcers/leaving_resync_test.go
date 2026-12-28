package resourcers

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Nothing in an object changes when its deletion has taken long, so a resync is what has it read again and its role turn into a warning.
func TestAResyncIsPassedOnForAnObjectThatDoesNotGoAway(t *testing.T) {
	for deleted, want := range map[string]int{"2000-01-01T00:00:00Z": 1, "2999-01-01T00:00:00Z": 0, "": 0} {
		object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "a", "namespace": "n", "uid": "u", "resourceVersion": "7"}}}
		if deleted != "" {
			object.Object["metadata"].(map[string]any)["deletionTimestamp"] = deleted
		}
		queue := newSourceQueue(4)

		makeSourceHandler(context.Background(), queue).UpdateFunc(object, object)

		assert.Len(t, queue.take(), want, deleted)
	}
}
