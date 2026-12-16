package resourcers

import (
	"bytes"
	"encoding/json"
	"flag"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var updateKeys = flag.Bool("update", false, "rewrite testdata/keys.golden.json, which these tests make the same bytes every time")

// keysGolden is what the host is given of the keys of the plugin: the keys of each type the table declares, and the keys that the rule of an API group declares for a type that discovery finds there. It is held as a golden
// so that a change of any of them is seen as a change of what the host reads, and the estate proof of the host reads the file as the declarations of this plugin, in place of a copy of the paths.
type keysGolden struct {
	Types  map[string][]link.KeyField `json:"types"`
	Groups map[string][]link.KeyField `json:"groups"`
}

// keysGoldenOf is the golden of the plugin: the table, and the rule of each API group the tests name (one of each controller of AWS).
func keysGoldenOf() keysGolden {
	golden := keysGolden{Types: KeyTable(), Groups: map[string][]link.KeyField{}}
	for _, group := range []string{keyACKGroup, keyCrossplaneGroup} {
		golden.Groups[group] = GroupKeys(group)
	}
	return golden
}

// encode writes the golden as JSON with one line for each declaration, so that a change of one is a change of one line. A declaration is written as the SDK's own JSON tags write it, which is how the host reads it.
func (g keysGolden) encode(t *testing.T) []byte {
	t.Helper()
	compact := func(value any) string {
		encoded, err := json.Marshal(value)
		require.NoError(t, err)
		return string(encoded)
	}
	var out bytes.Buffer
	section := func(name string, entries map[string][]link.KeyField, last bool) {
		out.WriteString("  " + compact(name) + ": {\n")
		names := slices.Sorted(maps.Keys(entries))
		for i, entry := range names {
			out.WriteString("    " + compact(entry) + ": [\n")
			for j, field := range entries[entry] {
				out.WriteString("      " + compact(field))
				if j < len(entries[entry])-1 {
					out.WriteString(",")
				}
				out.WriteString("\n")
			}
			out.WriteString("    ]")
			if i < len(names)-1 {
				out.WriteString(",")
			}
			out.WriteString("\n")
		}
		out.WriteString("  }")
		if !last {
			out.WriteString(",")
		}
		out.WriteString("\n")
	}
	out.WriteString("{\n")
	section("types", g.Types, false)
	section("groups", g.Groups, true)
	out.WriteString("}\n")
	return out.Bytes()
}

func TestTheKeysTheHostIsGivenAreTheGolden(t *testing.T) {
	golden := keysGoldenOf()
	made := golden.encode(t)
	var roundTrip keysGolden
	require.NoError(t, json.Unmarshal(made, &roundTrip), "the golden is JSON")
	require.Equal(t, golden, roundTrip, "the golden holds every member of every declaration, conditions included")
	path := filepath.Join("testdata", "keys.golden.json")
	if *updateKeys {
		require.NoError(t, os.MkdirAll("testdata", 0o755))
		require.NoError(t, os.WriteFile(path, made, 0o644))
	}
	committed, err := os.ReadFile(path)
	require.NoError(t, err)
	if !bytes.Equal(made, committed) {
		t.Fatalf("what the host would read of the plugin's key declarations is not the golden; look at the change, and rewrite it with `go test ./pkg/plugin/resource/resourcers -run TestTheKeysTheHostIsGivenAreTheGolden -update`")
	}
}

// A catalog that carries a key declaration the SDK refuses is not admitted, and the connection to a cluster that serves a type with one would not start. Every declaration of the table and of the rules of the groups is one the
// SDK admits: a path it may read (it may not end with `#`), a kind it knows and a condition it can meet.
func TestEveryKeyDeclarationOfThePluginIsOneTheSDKAdmits(t *testing.T) {
	types := KeyTable()
	for group, fields := range keysGoldenOf().Groups {
		types["a type of the group "+group] = fields
	}

	require.NoError(t, link.Validate(link.Declarations{Owner: "kubernetes", Types: types}))
}

// A reference is read from the end that holds it, and every relationship of the vocabulary but `owns` is held by its origin, which names its target. The objects these fields are read from are the origins of the links they
// make: a Node runs on its instance and the instance does not run the Node, a PersistentVolume is backed by its volume, and an object of a controller manages what the controller made. A field under `owns` would be
// held by the owned end, and the object that declares it would read backwards.
func TestEveryKeyTheTableDeclaresIsAReferenceFromTheObjectToWhatItNames(t *testing.T) {
	declared := KeyTable()
	for group, fields := range keysGoldenOf().Groups {
		declared["a type of the group "+group] = fields
	}
	for name, fields := range declared {
		for _, field := range fields {
			relationship := resource.RelationshipType(field.Relationship)
			require.True(t, relationship.Core(), "%s refers to %s under %q, which is no relationship of the vocabulary", name, field.Kind, field.Relationship)
			holder, core := relationship.HolderDirection()
			require.True(t, core)
			assert.Equal(t, resource.EdgeOutgoing, holder, "%s refers to %s under %s, which the other end holds: the object would read backwards", name, field.Kind, relationship)
		}
	}
}
