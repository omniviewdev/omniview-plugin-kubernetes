package resource

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
	"weak"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/json"
	"k8s.io/apimachinery/pkg/watch"
)

func TestNativeMemberPath(t *testing.T) {
	for expression, want := range map[string]resourcev2.FieldPath{
		".spec.replicas": {"spec", "replicas"},
		".status.phase":  {"status", "phase"},
		".a":             {"a"},
		".metadata.labels.app\\.kubernetes\\.io/name": {"metadata", "labels", "app.kubernetes.io/name"},
		".spec['issuer-ref'].name":                    {"spec", "issuer-ref", "name"},
		".spec['a\\.b']":                              {"spec", "a.b"},
		".metadata.creationTimestamp":                 {"metadata", "creationTimestamp"},
	} {
		got, ok := nativeMemberPath(expression)
		require.True(t, ok, expression)
		require.Equal(t, want, got, expression)
	}
	for _, expression := range []string{
		"", ".", "spec.replicas", "{.spec.replicas}", "$.spec.replicas", "@.spec",
		`.status.conditions[?(@.type=="Ready")].status`,
		".status.conditions[0].type", ".status.conditions[*]", ".status.conditions[-1:]",
		".spec.ports[0:2]", ".spec.ports[0,1]", ".spec['a','b']", ".spec[:]",
		".spec.*", ".*", "..name", ".spec..name", ".spec.containers[*].image",
		".spec.length()", ".spec.name()", "len(.spec)", ".spec.a,.spec.b", ".spec a", ".spec.a .spec.b",
		".spec.{a}", ".spec}", ".spec.", ".spec[", ".spec['a'", ".spec['a']b", ".spec[a]", `.spec["a"]`,
		".spec['a.b']", ".spec['']", ".spec[0]", ".spec.0", ".spec.__proto__", ".spec.constructor",
		".spec.a\\nb", ".spec.a\\", ".spec.\u202ea", ".spec.a\nb", ".spec.\x00",
		"." + strings.Repeat("a.", 17) + "a",
		".spec." + strings.Repeat("a", 257),
		".spec" + strings.Repeat(".a", 10000),
		strings.Repeat("[", 100000),
	} {
		_, ok := nativeMemberPath(expression)
		require.False(t, ok, "%.80q", expression)
	}
}

func printerColumn(name, kind, path string) map[string]any {
	return map[string]any{"name": name, "type": kind, "jsonPath": path}
}

// describing is a schema that declares every member path of the columns as a string, so that a column left out is left out for another reason.
func describing(listed []any) map[string]any {
	root := map[string]any{"type": "object"}
	for _, entry := range listed {
		definition, _ := entry.(map[string]any)
		expression, _ := definition["jsonPath"].(string)
		path, ok := nativeMemberPath(expression)
		if !ok || path[0] == "metadata" {
			continue
		}
		node := root
		for _, segment := range path {
			properties, _ := node["properties"].(map[string]any)
			if properties == nil {
				properties = map[string]any{}
				node["properties"], node["type"] = properties, "object"
			}
			child, _ := properties[segment].(map[string]any)
			if child == nil {
				child = map[string]any{"type": "string"}
				properties[segment] = child
			}
			node = child
		}
	}
	return root
}

func describedColumns(listed []any) ([]resourcev2.ColumnHint, int) {
	return nativePrinterColumns(listed, describing(listed))
}

func columnTitles(columns []resourcev2.ColumnHint) []string {
	titles := []string{}
	for _, column := range columns {
		titles = append(titles, column.Title)
	}
	return titles
}

func TestNativePrinterColumnCells(t *testing.T) {
	for _, tc := range []struct {
		kind, format string
		cell         resourcev2.CellKind
	}{
		{"string", "", resourcev2.CellKindText},
		{"string", "byte", resourcev2.CellKindText},
		{"string", "date", resourcev2.CellKindText},
		{"string", "date-time", resourcev2.CellKindText},
		{"integer", "", resourcev2.CellKindNumber},
		{"integer", "int32", resourcev2.CellKindNumber},
		{"integer", "int64", resourcev2.CellKindNumber},
		{"number", "float", resourcev2.CellKindNumber},
		{"number", "double", resourcev2.CellKindNumber},
		{"boolean", "", resourcev2.CellKindBool},
		{"date", "", resourcev2.CellKindAge},
		{"made-up", "", resourcev2.CellKindText},
	} {
		column := printerColumn("Value", tc.kind, ".spec.value")
		column["format"] = tc.format
		columns, dropped := describedColumns([]any{column})
		require.Zero(t, dropped, "%s/%s", tc.kind, tc.format)
		require.Equal(t, []resourcev2.ColumnHint{{ID: "/spec/value", Title: "Value", Path: resourcev2.FieldPath{"spec", "value"}, Cell: tc.cell}}, columns, "%s/%s", tc.kind, tc.format)
	}
}

func TestNativePrinterColumnsDropWhatMayHoldASecret(t *testing.T) {
	password := printerColumn("Login", "string", ".spec.login")
	password["format"] = "password"
	columns, dropped := describedColumns([]any{
		password,
		printerColumn("Data", "string", ".data.value"),
		printerColumn("All data", "string", ".status.data"),
		printerColumn("Plain", "string", ".stringData.value"),
		printerColumn("Binary", "string", ".binaryData.value"),
		printerColumn("Nested value", "string", ".spec.data.value"),
		printerColumn("Nested plain", "string", ".spec.template.stringData.value"),
		printerColumn("Nested binary", "string", ".spec.binaryData.value"),
		printerColumn("Pass", "string", ".spec.password"),
		printerColumn("Token", "string", ".status.apiToken"),
		printerColumn("Key", "string", ".spec.privateKey.pem"),
		printerColumn("Ref", "string", ".spec.secretName"),
		printerColumn("Applied", "string", ".metadata.annotations.kubectl\\.kubernetes\\.io/last-applied-configuration"),
		printerColumn("Annotations", "string", ".metadata.annotations"),
		printerColumn("Metadata", "string", ".metadata"),
		printerColumn("Owner", "string", ".metadata.annotations.owner"),
		printerColumn("Database", "string", ".spec.database"),
	})
	require.Equal(t, []string{"Owner", "Database"}, columnTitles(columns))
	require.Equal(t, 15, dropped)
}

// A column is taken only where the version's schema says what it reads: a scalar that no schema on the way marks sensitive.
func TestNativePrinterColumnsFollowTheSchema(t *testing.T) {
	root := definitionObject(t, `{"type":"object","properties":{"spec":{"type":"object","properties":{
		"login":{"type":"string","format":"password"},"blob":{"type":"string","format":"byte"},"file":{"type":"string","format":"binary"},
		"pin":{"type":"string","writeOnly":true},"code":{"type":"string","x-sensitive":true},
		"vault":{"type":"object","writeOnly":true,"properties":{"user":{"type":"string"}}},
		"object":{"type":"object","properties":{"a":{"type":"string"}}},"list":{"type":"array","items":{"type":"string"}},
		"names":{"type":"object","additionalProperties":{"type":"string"}},"open":{"type":"object","additionalProperties":true},
		"free":{"type":"object","x-kubernetes-preserve-unknown-fields":true,"properties":{"known":{"type":"string"}}},
		"untyped":{"x-kubernetes-preserve-unknown-fields":true},"port":{"x-kubernetes-int-or-string":true},
		"composed":{"type":"object","properties":{"pin":{"type":"string"},"plain":{"type":"string"}},"allOf":[{"anyOf":[{"properties":{"pin":{"format":"password"}}}]}]},
		"negated":{"type":"string","not":{"format":"password"}}}}}}`).Object
	var listed []any
	for _, path := range []string{
		".spec.login", ".spec.blob", ".spec.file", ".spec.pin", ".spec.code", ".spec.vault.user", ".spec.object", ".spec.list", ".spec.names",
		".spec.open.x", ".spec.free.x", ".spec.free", ".spec.untyped", ".spec.composed.pin", ".spec.negated", ".spec.absent", ".spec.login.deeper",
		".other.a", ".metadata.unknown", ".metadata.labels", ".metadata.name.a",
		".spec.names.key", ".spec.free.known", ".spec.port", ".spec.composed.plain", ".spec.object.a",
		".metadata.name", ".metadata.creationTimestamp", ".metadata.labels.app", ".metadata.generation",
	} {
		listed = append(listed, printerColumn(path, "string", path))
	}
	columns, _ := nativePrinterColumns(listed, root)
	require.Equal(t, []string{
		".spec.names.key", ".spec.free.known", ".spec.port", ".spec.composed.plain", ".spec.object.a",
		".metadata.name", ".metadata.creationTimestamp", ".metadata.labels.app", ".metadata.generation",
	}, columnTitles(columns))

	bare, _ := nativePrinterColumns([]any{printerColumn("A", "string", ".spec.a"), printerColumn("Age", "date", ".metadata.creationTimestamp")}, nil)
	require.Equal(t, []string{"Age"}, columnTitles(bare))
}

func TestNativeSchemaStatusFollowsTheSchema(t *testing.T) {
	status := func(schema string) (bool, *resourcev2.ConditionsHint) {
		hints := &nativeCRDHints{}
		hints.observe(watch.Added, definitionObject(t, widgetDefinition(`{"name":"v1","served":true,"schema":{"openAPIV3Schema":`+schema+`}}`)))
		held := hints.of(widgetsV1)
		if held == nil {
			return false, nil
		}
		return held.Phase, held.Conditions
	}
	phase, conditions := status(`{"properties":{"status":{"type":"object","properties":{"phase":{"type":"string","format":"password"},
		"conditions":{"type":"array","items":{"type":"object","properties":{"type":{"type":"string"},"status":{"type":"string"},
		"reason":{"type":"object"},"message":{"type":"string","writeOnly":true},"lastTransitionTime":{"type":"string"}}}}}}}}`)
	require.False(t, phase)
	require.Equal(t, &resourcev2.ConditionsHint{Path: resourcev2.FieldPath{"status", "conditions"}, Type: "type", Status: "status", Time: "lastTransitionTime"}, conditions)

	const described = `"phase":{"type":"string"},"conditions":{"type":"array","items":{"type":"object","properties":{"type":{"type":"string"},"status":{"type":"string"}}}}`
	for _, schema := range []string{
		`{"properties":{"status":{"type":"object","writeOnly":true,"properties":{` + described + `}}}}`,
		`{"x-sensitive":true,"properties":{"status":{"type":"object","properties":{` + described + `}}}}`,
		`{"properties":{"status":{"type":"object","x-kubernetes-preserve-unknown-fields":true}}}`,
		`{"properties":{"status":{"type":"object","properties":{"conditions":{"type":"array","items":{"type":"object","format":"password","properties":{"type":{"type":"string"},"status":{"type":"string"}}}}}}}}`,
		`{"properties":{"status":{"type":"object","properties":{"conditions":{"type":"array","items":{"type":"object","properties":{"type":{"type":"string","format":"byte"},"status":{"type":"string"}}}}}}}}`,
	} {
		phase, conditions = status(schema)
		require.False(t, phase, schema)
		require.Nil(t, conditions, schema)
	}
}

func TestNativePrinterColumnsRefuseHostileLabelsAndKeepTheRest(t *testing.T) {
	described := printerColumn("Described", "string", ".spec.d")

	described["description"] = "  First line\n\tsecond   line  "
	long := printerColumn(strings.Repeat("é", 100), "string", ".spec.long")
	long["description"] = strings.Repeat("é", 1<<20)
	spoofed := printerColumn("Spoofed description", "string", ".spec.s")
	spoofed["description"] = "safe \u202egnorw"
	columns, dropped := describedColumns([]any{
		printerColumn("", "string", ".spec.a"),
		printerColumn("   ", "string", ".spec.b"),
		printerColumn("a\nb", "string", ".spec.c"),
		printerColumn("a\u202eb", "string", ".spec.e"),
		printerColumn("a\x00b", "string", ".spec.f"),
		map[string]any{"name": 7, "type": "string", "jsonPath": ".spec.g"},
		map[string]any{"name": "No path", "type": "string"},
		"not a column",
		described, long, spoofed,
		printerColumn("Again", "string", ".spec.d"),
	})
	require.Equal(t, 9, dropped)
	require.Len(t, columns, 3)
	require.Equal(t, "First line second line", columns[0].Description)
	for _, text := range []struct {
		value string
		limit int
	}{{columns[1].Title, resourcev2.MaxColumnTitleBytes}, {columns[1].Description, resourcev2.MaxColumnDescriptionBytes}} {
		require.LessOrEqual(t, len(text.value), text.limit)
		require.True(t, utf8.ValidString(text.value))
		require.True(t, strings.HasSuffix(text.value, "…"))
	}
	require.Equal(t, "Spoofed description", columns[2].Title)
	require.Empty(t, columns[2].Description)
}

func TestNativePrinterColumnsAreBoundedAndOrderedByPriority(t *testing.T) {
	var listed []any
	for i := range 10000 {
		column := printerColumn(fmt.Sprintf("c%d", i), "string", fmt.Sprintf(".spec.f%d", i))
		if i%2 == 0 {
			column["priority"] = int64(5)
		}
		listed = append(listed, column)
	}
	columns, dropped := describedColumns(listed)
	require.Len(t, columns, resourcev2.MaxPresentationColumns)
	require.Equal(t, 10000-resourcev2.MaxPresentationColumns, dropped)
	// The columns that are always shown come first, each set in the definition's order.
	require.Equal(t, "c1", columns[0].Title)
	require.Equal(t, "c3", columns[1].Title)
	require.Zero(t, columns[31].Priority)

	mixed, _ := describedColumns([]any{listed[0], listed[1], listed[2], listed[3]})
	require.Equal(t, []string{"c1", "c3", "c0", "c2"}, columnTitles(mixed))
	require.Equal(t, 1, mixed[2].Priority)
}

func TestNativePrinterColumnsBoundTheBytesOfOneType(t *testing.T) {
	var listed []any
	for i := range 32 {
		column := printerColumn(fmt.Sprintf("c%d", i), "string", fmt.Sprintf(".spec.%s%d", strings.Repeat("p", 200), i))
		column["description"] = strings.Repeat("d", 250)
		listed = append(listed, column)
	}
	columns, dropped := describedColumns(listed)
	require.NotEmpty(t, columns)
	require.Equal(t, 32-len(columns), dropped)
	total := 0
	ids := map[string]bool{}
	for _, column := range columns {
		total += len(column.ID) + len(column.Title) + len(column.Description)
		for _, segment := range column.Path {
			total += len(segment)
		}
		require.LessOrEqual(t, len(column.ID), resourcev2.MaxColumnIDBytes)
		require.False(t, ids[column.ID])
		ids[column.ID] = true
	}
	require.LessOrEqual(t, total, nativeColumnBytesPerType)
	require.NoError(t, (&resourcev2.TypePresentation{Columns: columns}).Validate())
}

func definitionObject(t testing.TB, document string) *unstructured.Unstructured {
	t.Helper()
	object := map[string]any{}
	require.NoError(t, json.Unmarshal([]byte(document), &object))
	return &unstructured.Unstructured{Object: object}
}

func widgetDefinition(versions string) string {
	return `{"apiVersion":"apiextensions.k8s.io/v1","kind":"CustomResourceDefinition","metadata":{"name":"widgets.example.com"},
	"spec":{"group":"example.com","names":{"plural":"widgets","kind":"Widget"},"versions":[` + versions + `]}}`
}

var widgetsV1 = schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}

func TestNativeCRDHintsFollowTheSchemaOfEachServedVersion(t *testing.T) {
	hints := &nativeCRDHints{}
	hints.observe(watch.Added, definitionObject(t, widgetDefinition(`
		{"name":"v1","served":true,"additionalPrinterColumns":[{"name":"One","type":"string","jsonPath":".spec.one"}],
		 "schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{"one":{"type":"string"}}},"status":{"properties":{
			"phase":{"type":"string"},
			"conditions":{"type":"array","items":{"properties":{"type":{"type":"string"},"status":{"type":"string"},"message":{"type":"string"}}}}}}}}}},
		{"name":"v2","served":true,"additionalPrinterColumns":[{"name":"Two","type":"string","jsonPath":".spec.two"}],
		 "schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{"two":{"type":"string"}}},"status":{"properties":{"phase":{"type":"object"},"conditions":{"type":"object"}}}}}}},
		{"name":"v3","served":false,"additionalPrinterColumns":[{"name":"Three","type":"string","jsonPath":".metadata.name"}]}`)))

	v1 := hints.of(widgetsV1)
	require.NotNil(t, v1)
	require.Equal(t, []string{"One"}, columnTitles(v1.Columns))
	require.True(t, v1.Phase)
	require.Equal(t, &resourcev2.ConditionsHint{Path: resourcev2.FieldPath{"status", "conditions"}, Type: "type", Status: "status", Message: "message"}, v1.Conditions)

	v2 := hints.of(widgetsV1.GroupResource().WithVersion("v2"))
	require.NotNil(t, v2)
	require.Equal(t, []string{"Two"}, columnTitles(v2.Columns))
	require.False(t, v2.Phase)
	require.Nil(t, v2.Conditions)

	require.Nil(t, hints.of(widgetsV1.GroupResource().WithVersion("v3")))

	// A change replaces what the definition said before, and a deletion takes it away.
	hints.observe(watch.Modified, definitionObject(t, widgetDefinition(`{"name":"v1","served":true}`)))
	require.Nil(t, hints.of(widgetsV1))
	require.Zero(t, hints.size())
	hints.observe(watch.Added, definitionObject(t, widgetDefinition(`{"name":"v1","served":true,"additionalPrinterColumns":[{"name":"One","type":"string","jsonPath":".metadata.name"}]}`)))
	require.Equal(t, 1, hints.size())
	hints.observe(watch.Deleted, definitionObject(t, widgetDefinition(`{"name":"v1","served":true}`)))
	require.Zero(t, hints.size())
}

// Of one definition the first entries are looked at, served or not, and of those the served storage version and then the served ones by name are kept.
func TestNativeCRDHintsBoundTheVersionsOfOneDefinition(t *testing.T) {
	versions := make([]string, 10000)
	for i := range versions {
		served := i%2 == 0 || i == nativeDefinitionVersions+2
		storage := i == 60
		versions[i] = fmt.Sprintf(`{"name":"v%05d","served":%t,"storage":%t,"additionalPrinterColumns":[{"name":"N","type":"string","jsonPath":".metadata.name"}]}`, i, served, storage)
	}
	hints := &nativeCRDHints{}
	hints.observe(watch.Added, definitionObject(t, widgetDefinition(strings.Join(versions, ","))))
	var held []string
	for i := range versions {
		if version := fmt.Sprintf("v%05d", i); hints.of(widgetsV1.GroupResource().WithVersion(version)) != nil {
			held = append(held, version)
		}
	}
	require.Equal(t, []string{"v00000", "v00002", "v00004", "v00006", "v00008", "v00010", "v00012", "v00060"}, held)
}

func manyDefinition(t testing.TB, i int, title string) *unstructured.Unstructured {
	return definitionObject(t, fmt.Sprintf(`{"metadata":{"name":"widgets%05d.example.com"},"spec":{"versions":[{"name":"v1","served":true,
		"additionalPrinterColumns":[{"name":%q,"type":"string","jsonPath":".metadata.name","description":%q}]}]}}`, i, title, strings.Repeat("d", 250)))
}

// What a connection keeps is bounded in definitions and bytes, and which definitions it keeps follows their names, whatever order the watch gave them in.
func TestNativeCRDHintsBoundWhatAConnectionKeeps(t *testing.T) {
	held := func(hints *nativeCRDHints, i int) bool {
		return hints.of(schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: fmt.Sprintf("widgets%05d", i)}) != nil
	}
	const listed = nativeRetainedDefinitions + 500
	forward, backward := &nativeCRDHints{}, &nativeCRDHints{}
	for i := range listed {
		forward.observe(watch.Added, manyDefinition(t, i, "N"))
		backward.observe(watch.Added, manyDefinition(t, listed-1-i, "N"))
	}
	require.Equal(t, forward.size(), backward.size())
	require.LessOrEqual(t, forward.size(), nativeRetainedDefinitions)
	require.LessOrEqual(t, forward.bytes(), nativeRetainedHintBytes)
	require.Greater(t, forward.size(), 1000)
	for i := range listed {
		require.Equal(t, i < forward.size(), held(forward, i), i)
		require.Equal(t, i < forward.size(), held(backward, i), i)
	}

	// Large ones reach the byte bound first.
	columns := make([]string, 32)
	for i := range columns {
		columns[i] = fmt.Sprintf(`{"name":"c%d","type":"string","jsonPath":".metadata.labels.l%d","description":%q}`, i, i, strings.Repeat("d", 80))
	}
	large := definitionObject(t, `{"metadata":{"name":"x"},"spec":{"versions":[{"name":"v1","served":true,"additionalPrinterColumns":[`+strings.Join(columns, ",")+`]}]}}`)
	heavy := &nativeCRDHints{}
	for i := range listed {
		large.SetName(fmt.Sprintf("widgets%05d.example.com", i))
		heavy.observe(watch.Added, large)
	}
	require.LessOrEqual(t, heavy.bytes(), nativeRetainedHintBytes)
	require.Less(t, heavy.size(), nativeRetainedDefinitions)
	require.True(t, held(heavy, 0))
	require.False(t, held(heavy, listed-1))
}

// The watch reads whole definitions, which hold schemas of any size: what is kept of them is the hints and no object.
func TestNativeCRDHintsKeepNoDefinition(t *testing.T) {
	hints := &nativeCRDHints{}
	observed := make([]weak.Pointer[unstructured.Unstructured], 500)
	for i := range observed {
		object := definitionObject(t, fmt.Sprintf(`{"metadata":{"name":"widgets%d.example.com"},"spec":{"group":"example.com","names":{"plural":"widgets%d"},
			"versions":[{"name":"v1","served":true,"additionalPrinterColumns":[{"name":"One","type":"string","jsonPath":".spec.one","description":"d"}],
			"schema":{"openAPIV3Schema":{"description":%q,"properties":{"spec":{"properties":{"one":{"type":"string"}}}}}}}]}}`, i, i, strings.Repeat("s", 4096)))
		observed[i] = weak.Make(object)
		hints.observe(watch.Added, object)
	}
	require.Equal(t, 500, hints.size())
	runtime.GC()
	retained := 0
	for _, object := range observed {
		if object.Value() != nil {
			retained++
		}
	}
	require.Zero(t, retained)
	require.NotNil(t, hints.of(schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets499"}))
}
