package facts_test

import (
	"os"
	"regexp"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The sets the point package publishes to other plugins (`ui/extension-points/index.ts`) name facts of this catalog. A field that the catalog does not
// declare for the set's type, or declares as another kind, never matches in the host and says nothing of it.
func TestPublishedFactSetsSayWhatTheCatalogSays(t *testing.T) {
	source, err := os.ReadFile("../../../../ui/extension-points/index.ts")
	if err != nil {
		t.Fatal(err)
	}
	sets := regexp.MustCompile(`(?s)defineProtocol\('kubernetes/[a-z]+-facts@1', \{.*?type: 'k8s:([a-z]*)/?([a-z]+)' \}\),\s*fields: \{(.*?)\}`).FindAllStringSubmatch(string(source), -1)
	if len(sets) != 3 {
		t.Fatalf("read %d fact sets of the point package, want 3", len(sets))
	}
	kinds := map[string]resource.FactKind{"string": resource.FactKindString, "list": resource.FactKindStrings, "number": resource.FactKindNumber}
	for _, set := range sets {
		group, name, fields := set[1], set[2], set[3]
		declared := map[string]resource.FactKind{}
		for _, field := range facts.Fields(group, name) {
			declared[field.Name] = field.Kind
		}
		said := regexp.MustCompile(`(\w+): '(\w+)'`).FindAllStringSubmatch(fields, -1)
		if len(said) == 0 {
			t.Errorf("the set of %s/%s names no field", group, name)
		}
		for _, field := range said {
			kind, known := kinds[field[2]]
			if found, is := declared[field[1]]; !known || !is || found != kind {
				t.Errorf("the set of %s/%s says %s is a %s, the catalog declares %q", group, name, field[1], field[2], declared[field[1]])
			}
		}
	}
}
