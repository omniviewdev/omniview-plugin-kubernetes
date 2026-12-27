package operate

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
	"helm.sh/helm/v4/pkg/chart/common/util"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	chartutil "helm.sh/helm/v4/pkg/chart/v2/util"
	sorting "helm.sh/helm/v4/pkg/release/v1/util"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What the process does for a person who looks into charts. No template is run.
const (
	toDescribe = "describe"
	toDiffer   = "differ"
)

const (
	maxFiles        = 5000
	maxPackageTexts = 24 << 20
	maxFields       = 2000
	maxSchemaDepth  = 24
	// maxPath is the longest path of a value that is told, and maxEnum how many of its choices.
	maxPath, maxEnum = 512, 50
	maxSchemaSteps   = 20_000
	maxImages        = 200
	maxOthers        = 256
	maxFieldTexts    = 2 << 20
	maxChanged       = 500
	maxShownValue    = 200
	maxFieldAbout    = 600
)

// Package is what a chart says of itself, and what is in it.
type Package struct {
	Name, Version, AppVersion, KubeVersion, Description, Type, Home, Icon string
	Deprecated                                                            bool
	Sources, Keywords                                                     []string
	Maintainers                                                           []Maintainer
	Licence                                                               Licence
	Dependencies                                                          []Part
	CRDs                                                                  []BroughtDefinition
	Images                                                                []Image
	Fields                                                                []Field
	// Closed are the paths of the objects that take no other names than those of their fields. The root is the empty one.
	// It is empty where the list of fields was cut, because then nobody can say which names are left.
	Closed []string
	// RemoteSchema says that the schema refers to another file or address, which nobody followed.
	RemoteSchema bool
	Files        []File
	// More counts what was left out of the lists.
	More map[string]int
	// Texts are the files that can be read, by their path.
	Texts map[string]string
}

type Maintainer struct{ Name, Email, URL string }

// Licence is what a chart states. Without a statement Path can still name a file.
type Licence struct{ Text, Path string }

// Part is a chart that another one is made of.
type Part struct {
	Name, Alias, Version, Locked, Repository, Condition string
	Tags                                                []string
	Included                                            bool
}

type BroughtDefinition struct {
	Name, Kind, Path string
	Versions         []string
}

// Image is one that the default values name, and where they do.
type Image struct{ Image, Path string }

// Field is a value that a person can set.
type Field struct {
	Path, Type, Description, Default string
	Enum                             []string
	Required                         bool
	// Typed says that Helm refuses every other type here. Else the type is a guess, or nobody can say it surely.
	Typed bool
	// Only says that Helm refuses everything that is not in Enum.
	Only bool
	// Line is that of the default values, or 0.
	Line int
	// From is "schema" or "values".
	From string
}

type File struct {
	Path, Kind, State string
	Size              int
}

// Difference is what changed from one version of a chart to another.
type Difference struct{ Values, Schema, Templates, Images, Dependencies Changes }

type Changes struct {
	Items []Change
	More  int
}

type Change struct{ Path, Change, Before, After string }

// DescribeChart answers what is in a package. An error of it can be printed.
func DescribeChart(ctx context.Context, data []byte) (*Package, error) {
	out, err := alone(ctx, &task{Do: toDescribe, Package: data})
	if err != nil {
		return nil, err
	}
	return out.About, nil
}

// CompareCharts answers what changed between two packages.
func CompareCharts(ctx context.Context, from, to []byte) (*Difference, error) {
	out, err := alone(ctx, &task{Do: toDiffer, Former: from, Package: to})
	if err != nil {
		return nil, err
	}
	return out.Difference, nil
}

func (m *maker) describe() {
	c := m.open()
	if c == nil {
		return
	}
	p := &Package{More: make(map[string]int), Texts: make(map[string]string)}
	m.About = p
	about := c.Metadata
	p.Name, p.Version, p.AppVersion, p.KubeVersion = line(about.Name), line(about.Version), line(about.AppVersion), line(about.KubeVersion)
	p.Description, p.Type, p.Deprecated, p.Home = manifests.Clip(manifests.Plain(about.Description), 4096), cmp.Or(line(about.Type), "application"), about.Deprecated, line(about.Home)
	p.Icon = line(about.Icon)
	p.Sources, p.Keywords = lines(about.Sources), lines(about.Keywords)
	for _, one := range about.Maintainers {
		if one != nil && len(p.Maintainers) < maxOthers {
			p.Maintainers = append(p.Maintainers, Maintainer{line(one.Name), line(one.Email), line(one.URL)})
		}
	}
	p.Licence.Text = line(cmp.Or(about.Annotations["artifacthub.io/license"], about.Annotations["licenses"]))
	p.files(c)
	p.definitions(c)
	p.Dependencies, p.More["dependencies"] = namedParts(c)
	p.fields(c)
	p.Images, p.More["images"] = imagesOf(c)
}

// line is a short text of a chart without anything that moves a cursor.
func line(text string) string {
	return manifests.Clip(strings.Join(strings.Fields(manifests.Plain(text)), " "), 1024)
}

func lines(of []string) []string {
	out := make([]string, 0, min(len(of), maxOthers))
	for _, text := range of[:min(len(of), maxOthers)] {
		if text = line(text); text != "" {
			out = append(out, text)
		}
	}
	return out
}

func fileKind(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.HasPrefix(name, "charts/"):
		return "subchart"
	case strings.HasPrefix(name, "crds/"):
		return "crd"
	case name == "templates/NOTES.txt":
		return "notes"
	case strings.HasPrefix(name, "templates/"):
		return "template"
	case isAbout(name):
		return "chart"
	case name == "values.yaml":
		return "values"
	case name == "values.schema.json":
		return "schema"
	case slices.Contains([]string{"readme.md", "readme.txt", "readme"}, lower):
		return "readme"
	case slices.Contains([]string{"license", "licence"}, strings.TrimSuffix(lower, path.Ext(lower))):
		return "licence"
	}
	return "other"
}

// ownPath is the name of a file as a person can read it. Two names that look the same stay two.
func ownPath(name string, taken map[string]bool) string {
	var out strings.Builder
	for _, r := range name {
		if one := string(r); manifests.Plain(one) == "" || r == '\n' || r == '\t' || r == '\u200d' {
			out.WriteString(strings.Trim(strconv.QuoteRuneToASCII(r), "'"))
		} else {
			out.WriteString(one)
		}
	}
	shown := manifests.Clip(out.String(), 1024)
	own := shown
	for n := 2; taken[own]; n++ {
		own = shown + " (" + strconv.Itoa(n) + ")"
	}
	taken[own] = true
	return own
}

func (p *Package) files(c *chart.Chart) {
	left, taken := maxPackageTexts, make(map[string]bool, len(c.Raw))
	for _, file := range c.Raw {
		if file == nil {
			continue
		}
		if len(p.Files) == maxFiles {
			p.More["files"]++
			continue
		}
		one := File{Path: ownPath(file.Name, taken), Kind: fileKind(file.Name), Size: len(file.Data), State: "text"}
		switch {
		case !utf8.Valid(file.Data) || bytes.IndexByte(file.Data, 0) >= 0:
			one.State = "binary"
		case len(file.Data) > maxContent || len(file.Data) > left:
			one.State = "large"
		default:
			left -= len(file.Data)
			p.Texts[one.Path] = manifests.Plain(string(file.Data))
		}
		if one.Kind == "licence" && p.Licence.Path == "" {
			p.Licence.Path = one.Path
		}
		p.Files = append(p.Files, one)
	}
	slices.SortFunc(p.Files, func(a, b File) int { return strings.Compare(a.Path, b.Path) })
}

func (p *Package) definitions(c *chart.Chart) {
	for _, file := range c.CRDObjects() {
		var parser manifests.Parser
		docs := sorting.SplitManifests(string(file.File.Data))
		for _, name := range slices.Sorted(maps.Keys(docs)) {
			entries, _, _ := parser.Read([]byte(docs[name]))
			for _, e := range entries {
				if len(p.CRDs) == maxOthers {
					p.More["crds"]++
					continue
				}
				kind, versions := e.Kind, []string(nil)
				if e.Kind == definition {
					spec, _ := e.Fields["spec"].(map[string]any)
					names, _ := spec["names"].(map[string]any)
					kind, _ = names["kind"].(string)
					all, _ := spec["versions"].([]any)
					for _, v := range all[:min(len(all), maxDefinitionFields)] {
						version, _ := v.(map[string]any)
						if name, _ := version["name"].(string); name != "" {
							versions = append(versions, line(name))
						}
					}
				}
				p.CRDs = append(p.CRDs, BroughtDefinition{Name: line(e.Name), Kind: line(kind), Path: line(strings.TrimPrefix(file.Filename, c.Name()+"/")), Versions: versions})
			}
		}
	}
}

func namedParts(c *chart.Chart) (out []Part, more int) {
	for _, d := range c.Metadata.Dependencies {
		if d == nil {
			continue
		}
		if len(out) == maxDependencies {
			more++
			continue
		}
		one := Part{Name: line(d.Name), Alias: line(d.Alias), Version: line(d.Version), Repository: line(withoutLogin(d.Repository)), Condition: line(d.Condition), Tags: lines(d.Tags)}
		if c.Lock != nil {
			for _, locked := range c.Lock.Dependencies {
				if locked != nil && locked.Name == d.Name && (one.Locked == "" || locked.Repository == d.Repository) {
					one.Locked = line(locked.Version)
				}
			}
		}
		one.Included = slices.ContainsFunc(c.Dependencies(), func(c *chart.Chart) bool { return c.Name() == d.Name })
		out = append(out, one)
	}
	return out, more
}

var loginInAddress = regexp.MustCompile(`//.*@`)

// withoutLogin takes the login out of an address, also out of one that is wrong because its password has a slash.
func withoutLogin(address string) string {
	if at, err := url.Parse(address); err == nil {
		if at.User == nil {
			return address
		}
		at.User = nil
		return at.String()
	}
	return loginInAddress.ReplaceAllString(address, "//")
}

// ---- Images ----

var imageText = regexp.MustCompile(`^[a-z0-9][A-Za-z0-9._:/@-]{1,400}$`)

// imagesOf reads the images out of the default values, with those of the subcharts that are on by default. A template can
// make others of them, so nobody can say that these are all, or that they are used. It changes the chart.
func imagesOf(c *chart.Chart) (out []Image, more int) {
	values := c.Values
	if chartutil.ProcessDependencies(c, clones(orEmpty(values))) == nil {
		if merged, err := util.CoalesceValues(c, nil); err == nil {
			values = merged
		}
	}
	seen := make(map[Image]bool)
	add := func(image, at string) {
		one := Image{image, manifests.Clip(manifests.Plain(at), 512)}
		switch {
		case !imageText.MatchString(image) || seen[one]:
		case len(out) == maxImages:
			more++
		default:
			seen[one] = true
			out = append(out, one)
		}
	}
	walkValues(values, "", func(at, name string, value any) bool {
		isImage := strings.HasSuffix(strings.ToLower(name), "image")
		switch v := value.(type) {
		case string:
			if isImage && v != "" {
				add(v, at)
			}
		case map[string]any:
			_, tagged := v["tag"]
			image, digest := text(v["repository"]), text(v["digest"])
			for _, other := range []string{"image", "name"} {
				if image == "" && isImage && (tagged || other == "name") {
					image = text(v[other])
				}
			}
			if image == "" || !isImage && !tagged && digest == "" {
				return true
			}
			if host := strings.TrimSuffix(text(v["registry"]), "/"); host != "" {
				image = host + "/" + image
			}
			if tag := text(v["tag"]); tag != "" {
				image += ":" + tag
			}
			if digest != "" {
				image += "@" + digest
			}
			add(image, at)
			return false
		}
		return true
	})
	return out, more
}

// text is a value as an image would have it: a tag can be written as a number.
func text(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case int64:
		return strconv.FormatInt(v, 10)
	case int:
		return strconv.Itoa(v)
	case json.Number:
		return v.String()
	}
	return ""
}

func childPath(at, name string) string {
	switch {
	case strings.ContainsAny(name, "./"):
		return at + "[" + name + "]"
	case at == "":
		return name
	}
	return at + "." + name
}

// namable says that a path can name a value. One with a bracket of its own, one without a name and one that is too long cannot.
func namable(at, name string) bool {
	return name != "" && !strings.ContainsAny(name, "[]") && len(childPath(at, name)) <= maxPath
}

// walkValues visits maps and lists in the order of their names. visit answers whether to go into a value.
func walkValues(value any, at string, visit func(at, name string, value any) bool) {
	switch v := value.(type) {
	case map[string]any:
		for _, name := range slices.Sorted(maps.Keys(v)) {
			if inner := childPath(at, name); visit(inner, name, v[name]) {
				walkValues(v[name], inner, visit)
			}
		}
	case []any:
		for i, item := range v {
			if inner := at + "[" + strconv.Itoa(i) + "]"; visit(inner, "", item) {
				walkValues(item, inner, visit)
			}
		}
	}
}

// ---- Fields ----

// fields joins what the schema says with the default values, in the order of their file.
func (p *Package) fields(c *chart.Chart) {
	known, order := make(map[string]*Field), []string(nil)
	keep := func(f Field) {
		if old := known[f.Path]; old != nil {
			old.Type, old.Description, old.Enum, old.Required, old.Typed, old.Only, old.From = cmp.Or(f.Type, old.Type), cmp.Or(f.Description, old.Description), f.Enum, f.Required, f.Typed, f.Only, f.From
			return
		}
		if len(order) == maxFields {
			p.More["fields"]++
			return
		}
		known[f.Path] = &f
		order = append(order, f.Path)
	}
	// The lines are those of the text that a person reads, which is a file of the package.
	if text, ok := p.Texts["values.yaml"]; ok {
		var doc yaml.Node
		if yaml.Unmarshal([]byte(text), &doc) == nil && len(doc.Content) == 1 {
			fieldsOfValues(doc.Content[0], "", documented(text), keep)
		}
	}
	p.Closed, p.RemoteSchema = fieldsOfSchema(c.Schema, keep)
	left := maxFieldTexts
	for _, at := range order {
		f := known[at]
		for _, choice := range f.Enum {
			left -= len(choice)
		}
		if left -= len(f.Path) + len(f.Description) + len(f.Default); left < 0 {
			p.More["fields"]++
			continue
		}
		p.Fields = append(p.Fields, *f)
	}
	if p.More["fields"] != 0 {
		p.Closed = nil
	}
}

var paramLine = regexp.MustCompile(`(?m)^[ \t]*##?[ \t]*@param[ \t]+(\S+)[ \t]+(?:\[[^\]\n]*\][ \t]*)?(.+)$`)

// documented reads the comments that name the value which they describe.
func documented(text string) map[string]string {
	out := make(map[string]string)
	for _, found := range paramLine.FindAllStringSubmatch(text, maxFields) {
		out[found[1]] = found[2]
	}
	return out
}

func fieldsOfValues(node *yaml.Node, at string, told map[string]string, keep func(Field)) {
	if node.Kind != yaml.MappingNode {
		return
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		key, value := node.Content[i], node.Content[i+1]
		if !namable(at, key.Value) {
			continue
		}
		f := Field{Path: childPath(at, key.Value), Line: key.Line, From: "values", Description: about(cmp.Or(told[childPath(at, key.Value)], commentOf(key.HeadComment), commentOf(value.LineComment)))}
		switch value.Kind {
		case yaml.MappingNode:
			f.Type = "object"
			if len(value.Content) == 0 {
				f.Default = "{}"
			}
		case yaml.SequenceNode:
			f.Type = "array"
			if len(value.Content) == 0 {
				f.Default = "[]"
			}
		case yaml.ScalarNode:
			f.Type = map[string]string{"!!int": "integer", "!!float": "number", "!!bool": "boolean", "!!null": ""}[value.Tag]
			if value.Tag == "!!str" {
				f.Type, f.Default = "string", strconv.Quote(value.Value)
			} else if value.Tag != "!!null" {
				f.Default = value.Value
			}
			f.Default = manifests.Clip(f.Default, maxShownValue)
		}
		if f.Type != "object" || f.Description != "" || f.Default != "" { // A group that nobody describes is seen from what is in it.
			keep(f)
		}
		fieldsOfValues(value, childPath(at, key.Value), told, keep)
	}
}

// turnedOff is a value in a comment.
var turnedOff = regexp.MustCompile(`^(- )?[a-z][A-Za-z0-9_.-]*:( |$)`)

// commentOf answers the last paragraph of a comment, which stands right above the value, and nothing for one that is
// values that somebody turned off, or a heading.
func commentOf(comment string) string {
	if comment == "" || strings.Contains(comment, "@param") || strings.Contains(comment, "@section") {
		return ""
	}
	if at := strings.LastIndex(comment, "\n\n"); at >= 0 {
		comment = comment[at+2:]
	}
	var out []string
	for text := range strings.SplitSeq(comment, "\n") {
		text = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(text), "#"))
		if after, marked := strings.CutPrefix(text, "-- "); marked { // helm-docs: the text begins here.
			out, text = nil, after
		} else if strings.HasPrefix(text, "@") {
			continue
		}
		if strings.Trim(text, "-=*#") != "" && !turnedOff.MatchString(text) {
			out = append(out, text)
		}
	}
	return strings.Join(out, " ")
}

func about(text string) string { return manifests.Clip(line(text), maxFieldAbout) }

type schemaWalk struct {
	root   map[string]any
	keep   func(Field)
	steps  int
	remote bool
	// inside are the references that lead to where the walk is. One that leads to itself is entered once.
	inside []string
	closed []string
	// unsure is how many schemas around the walk are read in another way by some validators, so nothing in them forbids surely.
	unsure int
}

func fieldsOfSchema(data []byte, keep func(Field)) (closed []string, remote bool) {
	if len(data) == 0 || len(data) > maxContent {
		return nil, false
	}
	w := &schemaWalk{keep: keep}
	if json.Unmarshal(data, &w.root) != nil {
		return nil, false
	}
	w.walk(w.root, "", 0)
	if w.steps > maxSchemaSteps {
		return nil, w.remote
	}
	return w.closed, w.remote
}

// harmless are the words of a schema that forbid nothing.
var harmless = []string{"$ref", "title", "description", "default", "examples", "$comment", "deprecated", "readOnly", "writeOnly"}

// resolve follows a reference inside of the schema. One that leads out of it is never followed. unsure says that something beside
// a reference forbids: up to draft 7 only the reference counts there, and after it both do.
func (w *schemaWalk) resolve(schema map[string]any) (found map[string]any, unsure bool) {
	for range maxSchemaDepth {
		to, _ := schema["$ref"].(string)
		if to == "" {
			return schema, unsure
		}
		for name := range schema {
			unsure = unsure || !slices.Contains(harmless, name)
		}
		rest, inside := strings.CutPrefix(to, "#")
		if !inside {
			w.remote = true
			return schema, true
		}
		var at any = w.root
		for name := range strings.SplitSeq(strings.TrimPrefix(rest, "/"), "/") {
			if name == "" {
				continue
			}
			inner, _ := at.(map[string]any)
			at = inner[strings.ReplaceAll(strings.ReplaceAll(name, "~1", "/"), "~0", "~")]
		}
		target, ok := at.(map[string]any)
		if !ok {
			return schema, true
		}
		// What stands beside the reference is said of this place.
		if len(schema) > 1 {
			target = maps.Clone(target)
			for name, value := range schema {
				if name != "$ref" {
					target[name] = value
				}
			}
		}
		schema = target
	}
	return schema, true
}

func (w *schemaWalk) walk(schema map[string]any, at string, depth int) {
	if w.steps++; w.steps > maxSchemaSteps || depth > maxSchemaDepth {
		return
	}
	schema, unsure := w.resolve(schema)
	if unsure {
		w.unsure++
		defer func() { w.unsure-- }()
	}
	required, _ := schema["required"].([]any)
	properties, _ := schema["properties"].(map[string]any)
	if w.closes(schema, at) {
		w.closed = append(w.closed, at)
	}
	for _, name := range slices.Sorted(maps.Keys(properties)) {
		if !namable(at, name) {
			continue
		}
		inner, ok := properties[name].(map[string]any)
		if !ok {
			if properties[name] == any(true) { // It takes anything.
				w.keep(Field{Path: childPath(at, name), From: "schema", Required: slices.Contains(required, any(name))})
			}
			continue
		}
		if w.steps++; w.steps > maxSchemaSteps {
			return
		}
		to, _ := inner["$ref"].(string)
		inner, unsure := w.resolve(inner)
		sure := !unsure && w.unsure == 0
		f := Field{Path: childPath(at, name), Type: schemaType(inner), From: "schema", Required: slices.Contains(required, any(name)), Typed: sure && inner["type"] != nil}
		description, _ := inner["description"].(string)
		title, _ := inner["title"].(string)
		f.Description = about(cmp.Or(description, title))
		if value, ok := inner["default"]; ok {
			f.Default = shownValue(value)
		}
		choices, _ := inner["enum"].([]any)
		f.Only = sure && len(choices) != 0 && len(choices) <= maxEnum
		for _, value := range choices[:min(len(choices), maxEnum)] {
			shown := shownValue(value)
			f.Enum = append(f.Enum, shown)
			// A number and a truth can be written in more ways than an editor knows, and a text can be told with less space than it has.
			var same string
			f.Only = f.Only && json.Unmarshal([]byte(shown), &same) == nil && any(same) == value
		}
		again := to != "" && slices.Contains(w.inside, to)
		if inside, _ := inner["properties"].(map[string]any); again || len(inside) == 0 || f.Description != "" || f.Required {
			w.keep(f)
		}
		if again {
			continue
		}
		w.inside = append(w.inside, to)
		if unsure {
			w.unsure++
		}
		w.walk(inner, childPath(at, name), depth+1)
		if unsure {
			w.unsure--
		}
		w.inside = w.inside[:len(w.inside)-1]
	}
	if items, ok := schema["items"].(map[string]any); ok && at != "" {
		w.walk(items, at+"[]", depth+1)
	}
	all, _ := schema["allOf"].([]any)
	for _, one := range all {
		if inner, ok := one.(map[string]any); ok {
			w.walk(inner, at, depth+1)
		}
	}
}

// closes says that a schema takes only the names that it lists itself. Where another part of it can add some, it says nothing.
func (w *schemaWalk) closes(schema map[string]any, at string) bool {
	if w.unsure != 0 || schema["additionalProperties"] != any(false) || slices.Contains(w.closed, at) || len(w.closed) == maxFields {
		return false
	}
	for _, other := range []string{"patternProperties", "allOf", "anyOf", "oneOf", "if", "$ref", "$dynamicRef"} {
		if schema[other] != nil {
			return false
		}
	}
	properties, _ := schema["properties"].(map[string]any)
	for name := range properties {
		if !namable(at, name) {
			return false
		}
	}
	return true
}

func schemaType(schema map[string]any) string {
	switch v := schema["type"].(type) {
	case string:
		return line(v)
	case []any:
		var out []string
		for _, one := range v {
			if name, _ := one.(string); name != "" {
				out = append(out, line(name))
			}
		}
		return manifests.Clip(strings.Join(out, " | "), 200)
	}
	if _, ok := schema["properties"]; ok {
		return "object"
	}
	return ""
}

func shownValue(value any) string {
	var out bytes.Buffer
	body := json.NewEncoder(&out)
	body.SetEscapeHTML(false)
	if body.Encode(value) != nil {
		return ""
	}
	return manifests.Clip(line(out.String()), maxShownValue)
}

// ---- Two versions ----

func (m *maker) differ() {
	next := m.open()
	if next == nil {
		return
	}
	m.Package, m.Former = m.Former, nil
	former := m.open()
	if former == nil {
		return
	}
	out := &Difference{Values: changesOf(leavesIn(former.Values), leavesIn(next.Values)), Schema: changesOf(schemaLeaves(former), schemaLeaves(next)), Templates: changesOf(templatesIn(former), templatesIn(next))}
	for i := range out.Templates.Items { // The texts are read one by one.
		out.Templates.Items[i].Before, out.Templates.Items[i].After = "", ""
	}
	out.Dependencies = changesOf(partVersions(former), partVersions(next))
	out.Images = changesOf(imageTags(former), imageTags(next)) // It changes the charts, so it comes last.
	m.Difference = out
}

// changesOf compares texts by their path, and shows them cut.
func changesOf(before, after map[string]string) (out Changes) {
	paths := make(map[string]bool, len(after))
	for at := range before {
		paths[at] = true
	}
	for at := range after {
		paths[at] = true
	}
	for _, at := range slices.Sorted(maps.Keys(paths)) {
		was, had := before[at]
		is, has := after[at]
		change := "changed"
		switch {
		case had && has && was == is:
			continue
		case !had:
			change = "added"
		case !has:
			change = "removed"
		}
		if len(out.Items) == maxChanged {
			out.More++
			continue
		}
		out.Items = append(out.Items, Change{manifests.Clip(manifests.Plain(at), 512), change, manifests.Clip(line(was), maxShownValue), manifests.Clip(line(is), maxShownValue)})
	}
	return out
}

// leavesIn answers the values by their path. A list is one value, because its items have no names.
func leavesIn(values map[string]any) map[string]string {
	out := make(map[string]string)
	walkValues(values, "", func(at, _ string, value any) bool {
		if inner, ok := value.(map[string]any); ok && len(inner) != 0 {
			return true
		}
		if body, err := json.Marshal(value); err == nil {
			out[at] = string(body)
		}
		return false
	})
	return out
}

func schemaLeaves(c *chart.Chart) map[string]string {
	out := make(map[string]string)
	fieldsOfSchema(c.Schema, func(f Field) {
		told := f.Type
		if len(f.Enum) != 0 {
			told += " " + strings.Join(f.Enum, " | ")
		}
		if f.Required {
			told += ", required"
		}
		out[f.Path] = strings.TrimSpace(told)
	})
	return out
}

func templatesIn(c *chart.Chart) map[string]string {
	out, taken := make(map[string]string), make(map[string]bool, len(c.Raw))
	for _, file := range c.Raw {
		if file == nil {
			continue
		}
		if at := ownPath(file.Name, taken); slices.Contains([]string{"template", "notes", "crd"}, fileKind(file.Name)) {
			out[at] = string(file.Data)
		}
	}
	return out
}

func partVersions(c *chart.Chart) map[string]string {
	out := make(map[string]string)
	parts, _ := namedParts(c)
	for _, d := range parts {
		out[cmp.Or(d.Alias, d.Name)] = cmp.Or(d.Locked, d.Version)
	}
	return out
}

func imageTags(c *chart.Chart) map[string]string {
	images, _ := imagesOf(c)
	tags := make(map[string][]string)
	for _, one := range images {
		name, digest, _ := strings.Cut(one.Image, "@")
		tag := ""
		if at := strings.LastIndex(name, ":"); at > strings.LastIndex(name, "/") {
			name, tag = name[:at], name[at+1:]
		}
		if tag = cmp.Or(tag, digest); !slices.Contains(tags[name], tag) {
			tags[name] = append(tags[name], tag)
		}
	}
	out := make(map[string]string, len(tags))
	for name, of := range tags {
		slices.Sort(of)
		out[name] = strings.Join(of, ", ")
	}
	return out
}
