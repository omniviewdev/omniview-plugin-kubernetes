package operate

import (
	"bytes"
	"cmp"
	"encoding/json"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
	"helm.sh/helm/v4/pkg/chart/common/util"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/chart/v2/loader"
	chartutil "helm.sh/helm/v4/pkg/chart/v2/util"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What an upgrade does with the values of the release.
const (
	ResetThenReuse = "resetThenReuse"
	Reset          = "reset"
	Reuse          = "reuse"
)

const (
	maxValueFields = 200
	maxValueIssues = 100
	maxPlaces      = 50
)

type choice struct {
	strategy, flag, text string
}

var strategies = [...]choice{
	{strategy: ResetThenReuse, flag: "--reset-then-reuse-values", text: "The defaults of the new chart, then the values of the release, then this file."},
	{strategy: Reset, flag: "--reset-values", text: "The defaults of the new chart, then this file. The values of the release are dropped."},
	{strategy: Reuse, flag: "--reuse-values", text: "The defaults of the former chart, then the values of the release, then this file. Defaults that are new in the new chart are missing, and its templates can fail."},
}

// valuesTold is what is told of the values of an upgrade: names and types, and no value.
type valuesTold struct {
	// Choices has one number for each of the strategies, or none when nothing was counted.
	Choices                             []counts
	Fields, Issues                      []any
	ByIssue                             map[string][]string
	Edited, Dropped, Kept, More, MoreOf int
	Partial                             bool
}

type counts struct{ Kept, Dropped, Changes int }

// valuesReport is what that is made from.
type valuesReport struct {
	valuesTold
	edit, release, former, defaults, config map[string]any
	// merged is what the templates get.
	merged map[string]any
	// formerDefaults are those of the chart of the former revision.
	formerDefaults map[string]any
	// fetched says that the defaults are those of a package, so their names are the ones of the chart.
	fetched  bool
	strategy string
	// emptied are the places where the release that this one is a copy of has a value.
	emptied  [][]string
	parts    []string // names of subcharts
	switches []string // paths that turn subcharts on and off
}

func (r *valuesTold) answer(strategy string) map[string]any {
	choices := strategies[:]
	if strategy == "" { // An install has nothing to keep.
		choices = nil
	}
	told := make([]any, len(choices))
	for i, c := range choices {
		it := map[string]any{"strategy": c.strategy, "flag": c.flag, "text": c.text, "selected": c.strategy == strategy}
		if len(r.Choices) == len(strategies) {
			n := r.Choices[i]
			it["kept"], it["dropped"], it["changes"] = int64(n.Kept), int64(n.Dropped), int64(n.Changes)
		}
		told[i] = it
	}
	return map[string]any{
		"strategy": strategy, "edited": int64(r.Edited), "kept": int64(r.Kept), "dropped": int64(r.Dropped), "partial": r.Partial,
		"fields": append([]any{}, r.Fields...), "moreFields": int64(r.More), "issues": append([]any{}, r.Issues...), "moreIssues": int64(r.MoreOf), "choices": told,
	}
}

// leftOut answers the first line that Helm leaves out without a word: a text ends for it at `...`, after a map in braces, and where a line is indented less than the first.
func leftOut(text string) int {
	decoder := yaml.NewDecoder(strings.NewReader(text))
	for i := 0; ; i++ {
		var doc yaml.Node
		if err := decoder.Decode(&doc); err != nil {
			if at := yamlLine.FindStringSubmatch(err.Error()); i != 0 && at != nil {
				near, _ := strconv.Atoi(at[1])
				return outdented(text, near)
			}
			return 0
		}
	}
}

// outdented finds the line that ends a document. The reader names one that can be some lines above it.
func outdented(text string, near int) int {
	first, next := -1, 0
	for i, line := range strings.Split(text, "\n") {
		it := strings.TrimLeft(line, " ")
		indent := len(line) - len(it)
		switch it = strings.TrimSpace(it); {
		case strings.HasPrefix(line, "---"):
			first = -1
		case strings.HasPrefix(line, "..."):
			first = math.MaxInt
		case it == "" || it[0] == '#':
		case first < 0:
			first = indent
		case i+1 >= near && indent < first:
			return i + 1
		case i+1 > near && next == 0:
			next = i + 1
		}
	}
	return cmp.Or(next, near)
}

var yamlLine = regexp.MustCompile(`line ([0-9]{1,7})`)

// merge answers the values that the release will have of its own, as Helm merges them, and makes the chart ready for
// them. It has no answer when a check blocks.
func (m *maker) merge(made *chart.Chart) (map[string]any, bool) {
	r := &m.values
	edit, err := loader.LoadValues(strings.NewReader(m.task.Values))
	bad := err != nil
	if bad {
		edit = map[string]any{}
	}
	r.edit, r.release, r.strategy, r.fetched = edit, m.Base.Config, m.Strategy, m.Source.Kind != FromRelease
	r.parts, r.emptied = partsOf(made), m.Emptied
	if !m.Install {
		if r.former, err = util.CoalesceValues(m.Base.Chart, m.Base.Config); err != nil {
			r.former = clones(m.Base.Config)
		}
		if r.formerDefaults, err = util.CoalesceValues(m.Base.Chart, nil); err != nil {
			r.formerDefaults = nil
		}
	}
	r.defaults = defaultsOf(made)
	for _, d := range made.Metadata.Dependencies {
		if d != nil {
			for path := range strings.SplitSeq(d.Condition, ",") {
				r.switches = append(r.switches, strings.TrimSpace(path))
			}
		}
	}
	r.Edited = len(leavesOf(edit))
	if m.Install { // What a person changes is told against the defaults of the chart.
		r.former, r.formerDefaults = clones(r.defaults), r.defaults
	} else {
		for _, c := range strategies {
			r.Choices = append(r.Choices, r.count(c.strategy))
		}
	}
	if bad {
		state := check{id: "values", state: fail, text: "The values are no valid YAML."}
		text := ""
		if _, err := loader.LoadValues(strings.NewReader(m.task.Values)); err != nil {
			text = err.Error()
		}
		if at := yamlLine.FindStringSubmatch(text); at != nil {
			state.line, _ = strconv.Atoi(at[1])
			state.text = "The values are no valid YAML: look at line " + at[1] + "."
		}
		m.say(state)
		return nil, false
	}
	if line := leftOut(m.task.Values); line != 0 {
		m.say(check{id: "values", state: fail, line: line, text: "Helm reads nothing from line " + strconv.Itoa(line) + " on. Those values would be lost."})
		return nil, false
	}
	config := r.of(m.Strategy)
	if m.Strategy == Reuse {
		made.Values = clones(r.former)
	}
	if err := chartutil.ProcessDependencies(made, clones(config)); err != nil {
		m.say(check{id: "values", state: fail, text: "Helm cannot give the values to the subcharts of the chart."})
		return nil, false
	}
	for i := range m.Chart.Dependencies {
		d := &m.Chart.Dependencies[i]
		d.Enabled = slices.ContainsFunc(made.Dependencies(), func(c *chart.Chart) bool { return c.Name() == d.Name })
	}
	r.config = config
	return config, true
}

// defaultsOf are the values that a chart states, with those of its subcharts under the names that they have here.
func defaultsOf(made *chart.Chart) map[string]any {
	out, err := util.CoalesceValues(made, nil)
	if err != nil {
		out = clones(made.Values)
	}
	for _, d := range made.Metadata.Dependencies {
		if d != nil && d.Alias != "" {
			below, _ := out[d.Name].(map[string]any)
			above, _ := out[d.Alias].(map[string]any)
			out[d.Alias] = util.CoalesceTables(orEmpty(clones(above)), clones(below))
		}
	}
	return out
}

func partsOf(c *chart.Chart) []string {
	var out []string
	for _, d := range c.Dependencies() {
		out = append(out, d.Name())
	}
	for _, d := range c.Metadata.Dependencies {
		if d != nil {
			out = append(out, cmp.Or(d.Alias, d.Name), d.Name)
		}
	}
	return out
}

// of answers the own values of the release with a strategy. It merges as Helm does.
func (r *valuesReport) of(strategy string) map[string]any {
	edit := orEmpty(clones(r.edit))
	if strategy == Reset {
		return edit
	}
	return util.CoalesceTables(edit, orEmpty(clones(r.release)))
}

func (r *valuesReport) count(strategy string) counts {
	var c counts
	config := r.of(strategy)
	kept, edited := leavesOf(config), leavesOf(r.edit)
	for path := range leavesOf(r.release) {
		if _, changed := edited[path]; changed {
			continue
		}
		if _, ok := kept[path]; ok {
			c.Kept++
		} else if !replaced(edited, path) {
			c.Dropped++
		}
	}
	defaults := clones(r.defaults)
	if strategy == Reuse {
		defaults = clones(r.former)
		for _, name := range r.parts {
			if below, ok := r.defaults[name].(map[string]any); ok {
				above, _ := defaults[name].(map[string]any)
				defaults[name] = util.CoalesceTables(orEmpty(clones(above)), clones(below))
			}
		}
	}
	after := leavesOf(util.CoalesceTables(config, defaults))
	r.differences(after, func([]string, string, any, any) { c.Changes++ })
	if strategy == r.strategy {
		r.Kept, r.Dropped = c.Kept, c.Dropped
	}
	return c
}

// replaced says that something above a path was replaced as a whole.
func replaced(edited map[string]any, path string) bool {
	for {
		at := strings.LastIndex(path, "\x00")
		if at < 0 {
			return false
		}
		path = path[:at]
		if _, ok := edited[path]; ok {
			return true
		}
	}
}

// differences visits the places where the templates get another value than those of the former revision got.
func (r *valuesReport) differences(after map[string]any, visit func(path []string, change string, was, will any)) {
	before := leavesOf(r.former)
	paths := slices.Collect(maps.Keys(after))
	for path := range before {
		if _, ok := after[path]; !ok {
			paths = append(paths, path)
		}
	}
	slices.Sort(paths)
	for _, path := range paths {
		was, had := before[path]
		will, has := after[path]
		names := strings.Split(path, "\x00")
		switch {
		case !had && will == nil, !has && was == nil:
		case !had:
			// Helm does not store the defaults of a subchart with the release, so nobody knows whether this is new.
			if slices.Contains(r.parts, names[0]) && r.setBy(names, r.edit, r.release) == "" {
				r.Partial = true
				continue
			}
			visit(names, "added", nil, will)
		case !has:
			visit(names, "removed", was, nil)
		case !alike(was, will):
			visit(names, "changes", was, will)
		}
	}
}

func alike(a, b any) bool {
	one, _ := json.Marshal(a) // A record, a text and a chart do not have numbers of one type.
	two, _ := json.Marshal(b)
	return bytes.Equal(one, two)
}

// setBy says which of two groups has a place: what was typed, or what the release has.
func (r *valuesReport) setBy(path []string, edit, release map[string]any) string {
	if _, ok := at(edit, path); ok {
		return "edit"
	}
	if _, ok := at(release, path); ok {
		return "release"
	}
	return ""
}

func at(values map[string]any, path []string) (any, bool) {
	var value any = values
	for _, name := range path {
		fields, ok := value.(map[string]any)
		if !ok {
			return nil, false
		}
		if value, ok = fields[name]; !ok {
			return nil, false
		}
	}
	return value, true
}

// compare says what the templates get now that those of the former revision did not.
func (r *valuesReport) compare(merged map[string]any) {
	r.merged = merged
	r.differences(leavesOf(merged), func(path []string, change string, was, will any) {
		if len(r.Fields) == maxValueFields {
			r.More++
			return
		}
		before, after := cmp.Or(r.setBy(path, nil, r.release), "chart"), r.setBy(path, r.edit, r.config)
		if after == "" {
			if after = "chart"; r.strategy == Reuse {
				if _, ok := at(r.former, path); ok {
					after = "formerChart"
				}
			}
		}
		out := map[string]any{"path": r.told(path), "change": change, "before": before, "after": after, "beforeType": typeOf(was), "afterType": typeOf(will), "hidden": true}
		if change == "added" {
			out["before"], out["beforeType"] = "none", ""
		}
		if change == "removed" {
			out["after"], out["afterType"] = "none", ""
		}
		r.Fields = append(r.Fields, out)
	})
}

func (r *valuesReport) issue(id string, path []string, more map[string]any) {
	if r.ByIssue == nil {
		r.ByIssue = make(map[string][]string)
	}
	told := r.told(path)
	r.ByIssue[id] = append(r.ByIssue[id], told)
	if len(r.Issues) == maxValueIssues {
		r.MoreOf++
		return
	}
	out := map[string]any{"id": id, "path": told}
	maps.Copy(out, more)
	r.Issues = append(r.Issues, out)
}

// judge looks for values that the new chart may not take as they are meant.
func (r *valuesReport) judge(knows func(path []string) bool) {
	kept, edited := leavesOf(r.config), leavesOf(r.edit)
	r.empties(edited)
	for _, path := range slices.Sorted(maps.Keys(leavesOf(r.release))) {
		_, stays := kept[path]
		_, changed := edited[path]
		if !stays && !changed && !replaced(edited, path) {
			r.issue("dropped", strings.Split(path, "\x00"), nil)
		}
	}
	var walk func(path []string, values, defaults map[string]any)
	walk = func(path []string, values, defaults map[string]any) {
		for _, name := range manifests.SortedNames(values) {
			here := append(slices.Clone(path), name)
			value, wanted := values[name], defaults[name]
			_, known := defaults[name]
			inner, isMap := value.(map[string]any)
			group, wantsMap := wanted.(map[string]any)
			switch {
			case !known:
				own := len(path) == 0 && (name == "global" || name == "tags" || slices.Contains(r.parts, name))
				if !own && !slices.Contains(r.switches, strings.Join(here, ".")) && !knows(here) {
					r.issue("unknown", here, nil)
				}
			case value == nil || wanted == nil, wantsMap && len(group) == 0 && isMap:
			case isMap && wantsMap:
				walk(here, inner, group)
			case typeOf(value) != typeOf(wanted):
				// The former chart had the same type here, and the value worked with it.
				former, _ := at(r.former, here)
				if _, own := at(r.edit, here); !own && r.setBy(here, nil, r.release) == "release" && typeOf(former) == typeOf(value) && r.worked(here, wanted) {
					continue
				}
				r.issue("type", here, map[string]any{"is": typeOf(value), "wants": typeOf(wanted)})
			}
		}
	}
	walk(nil, r.config, r.defaults)
}

// empties looks for values that were left empty where the chart has a default, or the release a value. An empty value is null, which takes a
// value of the release away, and then the default is back. Where the release had none, it takes the default away.
func (r *valuesReport) empties(edited map[string]any) {
	for _, joined := range slices.Sorted(maps.Keys(edited)) {
		path := strings.Split(joined, "\x00")
		wanted, _ := at(r.defaults, path)
		had, _ := at(r.release, path)
		copied := slices.ContainsFunc(r.emptied, func(it []string) bool { return slices.Equal(it, path) })
		if edited[joined] != nil || isBlank(wanted) && isBlank(had) && !copied {
			continue
		}
		becomes := "nothing"
		if value, ok := at(r.merged, path); ok && !isBlank(value) {
			if becomes = "chart"; r.strategy == Reuse {
				becomes = "former"
			}
		}
		r.issue("empty", path, map[string]any{"becomes": becomes})
	}
}

func isBlank(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case string:
		return v == ""
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

func (r *valuesReport) worked(path []string, wanted any) bool {
	before, ok := at(r.formerDefaults, path)
	return ok && typeOf(before) == typeOf(wanted)
}

func (r *valuesTold) warn(say func(id, text, detail string, objects ...string)) {
	for _, it := range []struct{ id, warning, text, detail string }{
		{"dropped", "valuesDropped", " of the release not kept", "This file does not have them, so the default of the chart applies, or nothing: "},
		{"empty", "valuesEmpty", " left empty", "Empty is null for Helm, which takes a value away. The default of the chart comes in its place, or nothing: "},
		{"type", "valuesType", " of another type than the chart expects", "A template can fail or pass over them: "},
		{"unknown", "valuesUnknown", " that the chart does not name", "Perhaps nothing reads them: "},
	} {
		if found := r.ByIssue[it.id]; len(found) != 0 {
			say(it.warning, count(len(found), "value")+it.text, it.detail+list(found)+".")
		}
	}
}

// told writes a path. A name that a person can have chosen is hidden, as in the rest of the module: only the names of a
// fetched chart are known to be the ones of the chart.
func (r *valuesReport) told(path []string) string {
	out := make([]string, len(path))
	for i, name := range path {
		out[i] = "<hidden name>"
		_, named := at(r.defaults, path[:i+1])
		if releases.ValueTold(name, i) || r.fetched && named && manifests.Tellable(name) {
			out[i] = name
		}
	}
	return strings.Join(out, ".")
}

func typeOf(value any) string {
	switch value.(type) {
	case nil:
		return ""
	case string:
		return "string"
	case bool:
		return "boolean"
	case []any:
		return "list"
	case map[string]any:
		return "map"
	}
	return "number"
}

// leavesOf answers every value that is no group of others, by its path.
func leavesOf(values map[string]any) map[string]any {
	out := make(map[string]any)
	var visit func(path string, value any)
	visit = func(path string, value any) {
		if group, ok := value.(map[string]any); ok && len(group) != 0 {
			for name, inner := range group {
				visit(path+"\x00"+name, inner)
			}
			return
		}
		out[path] = value
	}
	for name, value := range values {
		visit(name, value)
	}
	return out
}

func clones(values map[string]any) map[string]any {
	if values == nil {
		return nil
	}
	return cloned(values).(map[string]any)
}

func cloned(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, inner := range v {
			out[name] = cloned(inner)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, inner := range v {
			out[i] = cloned(inner)
		}
		return out
	}
	return value
}

func orEmpty(values map[string]any) map[string]any {
	if values == nil {
		return map[string]any{}
	}
	return values
}

// knownTo says whether the schema of a chart, or of the subchart that a path leads into, names a place.
func knownTo(c *chart.Chart, path []string) bool {
	if len(path) > 1 {
		for _, d := range c.Dependencies() {
			if d.Name() == path[0] {
				return knownTo(d, path[1:])
			}
		}
	}
	var root any
	if len(c.Schema) == 0 || json.Unmarshal(c.Schema, &root) != nil {
		return false
	}
	return schemaNames(root, root, path, 0)
}

func schemaNames(root, node any, path []string, depth int) bool {
	fields, _ := node.(map[string]any)
	if fields == nil || depth > 32 {
		return false
	}
	if len(path) == 0 {
		return true
	}
	if to, ok := fields["$ref"].(string); ok {
		if inner, ok := strings.CutPrefix(to, "#/"); ok {
			var target = root
			for _, name := range strings.Split(inner, "/") {
				group, _ := target.(map[string]any)
				target = group[strings.NewReplacer("~1", "/", "~0", "~").Replace(name)]
			}
			if schemaNames(root, target, path, depth+1) {
				return true
			}
		}
	}
	for _, name := range []string{"allOf", "anyOf", "oneOf"} {
		all, _ := fields[name].([]any)
		for _, one := range all {
			if schemaNames(root, one, path, depth+1) {
				return true
			}
		}
	}
	properties, _ := fields["properties"].(map[string]any)
	if inner, ok := properties[path[0]]; ok {
		return len(path) == 1 || schemaNames(root, inner, path[1:], depth+1)
	}
	patterns, _ := fields["patternProperties"].(map[string]any)
	return len(patterns) != 0 || isGroup(fields["additionalProperties"])
}

func isGroup(value any) bool { _, ok := value.(map[string]any); return ok }

var (
	refusedAt   = regexp.MustCompile(`^\s*- at '([^']*)': (.*)$`)
	schemaTypes = regexp.MustCompile(`^got ([a-z]+), want ([a-z]+(?: or [a-z]+|, [a-z]+)*)$`)
	lacksNames  = regexp.MustCompile(`^missing propert(?:y|ies) (.*)$`)
	quotedName  = regexp.MustCompile(`'([^']*)'`)
	subject     = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9._-]*):$`)
)

// refusedPlaces tells what a schema refuses, in words that hold no value: a refusal can quote one.
func refusedPlaces(text string, told func([]string) string) []any {
	out := []any{}
	root, part := "", ""
	for line := range strings.SplitSeq(text, "\n") {
		if name := subject.FindStringSubmatch(line); name != nil {
			if part = name[1]; root == "" {
				root = part
			}
			continue
		}
		at := refusedAt.FindStringSubmatch(line)
		if at == nil || len(out) == maxPlaces || strings.HasSuffix(at[2], " failed") {
			continue
		}
		path := pointed(at[1], told)
		if part != root && part != "" {
			path = strings.TrimSuffix(told([]string{part})+"."+path, ".")
		}
		says := "does not fit what the chart allows"
		if types := schemaTypes.FindStringSubmatch(at[2]); types != nil {
			says = "is of the type " + types[1] + ", and the chart wants " + types[2]
		} else if lacks := lacksNames.FindStringSubmatch(at[2]); lacks != nil {
			var names []string
			for _, name := range quotedName.FindAllStringSubmatch(lacks[1], -1) {
				if manifests.Tellable(name[1]) {
					names = append(names, name[1])
				}
			}
			if says = "lacks a value that the chart needs"; len(names) != 0 {
				says = "lacks " + list(names)
			}
		} else if strings.HasPrefix(at[2], "additional propert") {
			says = "has a name that the chart does not allow"
		}
		out = append(out, map[string]any{"path": path, "text": says})
	}
	return out
}

func pointed(pointer string, told func([]string) string) string {
	if pointer == "" {
		return ""
	}
	var path []string
	index := ""
	for _, name := range strings.Split(strings.TrimPrefix(pointer, "/"), "/") {
		if n, err := strconv.Atoi(name); err == nil && len(path) != 0 {
			index += "[" + strconv.Itoa(n) + "]"
			continue
		}
		if index != "" {
			break // What lies in an item of a list is told as the item.
		}
		path = append(path, strings.NewReplacer("~1", "/", "~0", "~").Replace(name))
	}
	return told(path) + index
}
