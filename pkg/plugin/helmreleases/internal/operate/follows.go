package operate

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"maps"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What an upgrade from one version of a chart to another does, told from what both make. Of an object that goes it is
// unknown whether data goes with it, until a rule knows it.

// Where an object of a chart comes from. It decides what an upgrade does with it.
const (
	fromTemplate    = ""
	fromHook        = "hook"
	fromDefinitions = "crds" // Helm makes these with an install, and never touches them again.
)

// What goes with an object.
const (
	holdsData    = "data"
	holdsUnknown = "unknown"
)

// maxTold objects are named. With more nobody can say what changes.
const maxTold = 2000

// OutlineObject is one object that a chart makes.
type OutlineObject struct {
	Kind, Group, Name, File string
	// From is where it comes from. There says that the cluster has it after an install, and Anew that Helm deletes it and
	// makes it again with each upgrade. Kept stays when the release has it no more.
	From              string
	There, Anew, Kept bool
	// Later is one that only an upgrade makes.
	Later bool
	// Ends is a Job that Kubernetes removes after it finished.
	Ends bool
	// Holds is what goes with it, Sum a digest of what it says, and Fixed one of each part that nobody can change.
	Holds, Sum string
	Fixed      map[string]string
	// Bytes is the size of a claim.
	Bytes int64
	// Claims are those that a StatefulSet makes for each of its Copies. They can go with it, or with a copy.
	Claims              []string
	Copies              int
	WithSet, WithCopies bool
}

// OutlineAsk is something that templates look up in a cluster. Data says that what they make then can decide over data.
type OutlineAsk struct {
	Kind, Name string
	Data       bool
	// Found says that the former version made it, so it is known that it is there.
	Found bool
}

// OutlineRight is what one account can do, and where: in a namespace, or without one in all of them.
type OutlineRight struct{ Grant, Where, Who string }

// OutlineSums are digests of all that a fact is made of. A text can be the same where these are not.
type OutlineSums struct{ Data, Requests, Reach string }

// OutlineChange is what an upgrade does.
type OutlineChange struct {
	// Partial says that there are too many objects to say what happens to them.
	Partial bool
	Kinds   []OutlineMoves
	// Changed counts the objects that are in both and say something else.
	Changed int
	// Deleted go with their data. Of Unknown nobody can say whether data goes with them. Left stay, and nothing of the
	// release has them any more.
	Deleted, Unknown, Left []OutlineLoss
	Fixed                  []OutlineFixed
	// NotInstalled and NotUpdated count definitions outside of the templates: Helm leaves those to a person.
	NotInstalled, NotUpdated int
	// Asks says that the templates look something up that nobody knows here.
	Asks bool
	// Silent says that the chart could not be rendered.
	Silent bool
	// Rights are those that the version before does not give.
	Rights []OutlineRight
	// Same are the facts that are known and the same as a whole.
	Same []string
}

// OutlineMoves is what is new and gone of a kind. File is the first that makes one, in the version that has it.
type OutlineMoves struct {
	Kind, Group, File string
	Added, Gone       int
	Names             []string
}

// OutlineLoss is an object that goes or stays. Of a StatefulSet it means Claims of its claims, or all without a number.
type OutlineLoss struct {
	Kind, Name string
	Claims     int
	// Asks says that the templates look it up, and nobody knows what they do then.
	Asks bool
}

// OutlineFixed is an object at which an upgrade fails, because it changes parts that nobody can change. Loses says that
// its claims go when somebody deletes it to make it anew.
type OutlineFixed struct {
	Kind, Name string
	Parts      []string
	Loses      bool
}

// Follow says what an upgrade from one outline to the other does. The one after has to be rendered as an upgrade.
func Follow(before, after *Outline) *OutlineChange {
	out := &OutlineChange{Partial: before.Partial || after.Partial}
	out.same("Data", before.Sums.Data, after.Sums.Data, slices.Contains(before.Data.Places, "unknown") || slices.Contains(after.Data.Places, "unknown"))
	out.same("Requests", before.Sums.Requests, after.Sums.Requests, false)
	out.same("Reach", before.Sums.Reach, after.Sums.Reach, before.Unknown || after.Unknown || len(before.Strange)+len(after.Strange) != 0)
	out.same("Images", strings.Join(before.Images, " "), strings.Join(after.Images, " "), max(len(before.Images), len(after.Images)) >= maxImages)
	for _, right := range after.Rights {
		if !slices.Contains(before.Rights, right) {
			out.Rights = append(out.Rights, right)
		}
	}
	if out.Partial {
		out.Same = slices.DeleteFunc(out.Same, func(fact string) bool { return fact == "Data" })
		return out
	}
	type place struct{ kind, group, name, from string }
	type thing struct{ kind, group, name string }
	was, is, now := make(map[place]bool), make(map[place]*OutlineObject), make(map[thing][]*OutlineObject)
	for i := range after.Named {
		o := &after.Named[i]
		is[place{o.Kind, o.Group, o.Name, o.From}] = o
		now[thing{o.Kind, o.Group, o.Name}] = append(now[thing{o.Kind, o.Group, o.Name}], o)
	}
	for i := range before.Named {
		o := &before.Named[i]
		at := place{o.Kind, o.Group, o.Name, o.From}
		was[at] = true
		next := is[at]
		if next == nil && o.From != fromDefinitions && !o.Later {
			it := out.moves(o)
			it.Gone++
			it.name("− ", o)
		}
		if next != nil && next.Sum != o.Sum && !o.Later {
			if out.Changed++; o.From == fromDefinitions {
				out.NotUpdated++
			}
		}
		if !o.There {
			continue
		}
		others := now[thing{o.Kind, o.Group, o.Name}]
		anew := o.Kind != definition && slices.ContainsFunc(others, func(n *OutlineObject) bool { return n.Anew })
		if o.From != fromTemplate && !anew && slices.ContainsFunc(others, func(n *OutlineObject) bool { return n.From == fromTemplate }) {
			// Helm takes no object that it did not make as a part of the release.
			out.Fixed = append(out.Fixed, OutlineFixed{Kind: o.Kind, Name: o.Name, Parts: []string{"owner"}})
			continue
		}
		switch {
		case anew:
			out.goes(o)
		case next != nil:
			if o.From == fromTemplate {
				out.stays(o, next)
			}
		case o.From == fromTemplate && !o.Kept:
			out.goes(o)
		case o.From == fromTemplate || len(others) == 0:
			out.leaves(o)
		}
	}
	for i := range after.Named {
		if o := &after.Named[i]; !was[place{o.Kind, o.Group, o.Name, o.From}] {
			if o.From == fromDefinitions {
				out.NotInstalled++
				continue
			}
			it := out.moves(o)
			if it.Added++; it.Added == 1 { // The version that is looked at leads.
				it.File = o.File
			}
			it.name("+ ", o)
		}
	}
	asks := slices.Concat(before.Asks, after.Asks)
	for _, ask := range asks {
		out.Asks = out.Asks || !ask.Found
		loss := OutlineLoss{Kind: ask.Kind, Name: ask.Name, Asks: true}
		if ask.Data && !slices.Contains(out.Unknown, loss) && !slices.ContainsFunc(slices.Concat(out.Deleted, out.Unknown, out.Left), func(l OutlineLoss) bool { return l.Kind == ask.Kind && l.Name == ask.Name }) {
			out.Unknown = append(out.Unknown, loss)
		}
	}
	if len(out.Kinds) == 0 && out.Changed == 0 && before.Objects == after.Objects && out.NotInstalled == 0 && !out.Asks {
		out.Same = append([]string{"Objects"}, out.Same...)
	}
	if len(out.Deleted)+len(out.Unknown)+len(out.Left) != 0 {
		out.Same = slices.DeleteFunc(out.Same, func(fact string) bool { return fact == "Data" })
	}
	weight := func(m OutlineMoves) int {
		if m.Kind == "StatefulSet" && m.Group == "apps" || m.Kind == "PersistentVolumeClaim" && m.Group == "" {
			return 2*maxTold + m.Added + m.Gone
		}
		return m.Added + m.Gone
	}
	slices.SortStableFunc(out.Kinds, func(a, b OutlineMoves) int { return cmp.Compare(weight(b), weight(a)) })
	return out
}

// differs says that an upgrade deletes, leaves or fails at something else, by what and how much of it.
func (c *OutlineChange) differs(other *OutlineChange) bool {
	count := func(of *OutlineChange) map[string]int {
		out := make(map[string]int)
		for word, all := range map[string][]OutlineLoss{"deleted ": of.Deleted, "unknown ": of.Unknown, "left ": of.Left} {
			for _, l := range all {
				out[word+l.Kind] += max(l.Claims, 1)
			}
		}
		for _, f := range of.Fixed {
			out["fixed "+f.Kind]++
		}
		return out
	}
	return !maps.Equal(count(c), count(other))
}

func (c *OutlineChange) same(fact, before, after string, unknown bool) {
	if !unknown && before == after {
		c.Same = append(c.Same, fact)
	}
}

func (m *OutlineMoves) name(sign string, o *OutlineObject) {
	if len(m.Names) < 9 {
		m.Names = append(m.Names, sign+o.Name)
	}
}

func (c *OutlineChange) moves(o *OutlineObject) *OutlineMoves {
	at := slices.IndexFunc(c.Kinds, func(m OutlineMoves) bool { return m.Kind == o.Kind && m.Group == o.Group })
	if at < 0 {
		at = len(c.Kinds)
		c.Kinds = append(c.Kinds, OutlineMoves{Kind: o.Kind, Group: o.Group, File: o.File})
	}
	return &c.Kinds[at]
}

// goes tells an object that Helm deletes.
func (c *OutlineChange) goes(o *OutlineObject) {
	switch {
	case len(o.Claims) != 0 && o.WithSet || o.Holds == holdsData:
		c.Deleted = append(c.Deleted, OutlineLoss{Kind: o.Kind, Name: o.Name})
	case len(o.Claims) != 0:
		c.Left = append(c.Left, OutlineLoss{Kind: o.Kind, Name: o.Name})
	case o.Holds != "":
		c.Unknown = append(c.Unknown, OutlineLoss{Kind: o.Kind, Name: o.Name})
	}
}

// leaves tells an object that stays without the release.
func (c *OutlineChange) leaves(o *OutlineObject) {
	if o.Holds != "" || len(o.Claims) != 0 {
		c.Left = append(c.Left, OutlineLoss{Kind: o.Kind, Name: o.Name})
	}
}

// stays compares an object that both versions have.
func (c *OutlineChange) stays(before, after *OutlineObject) {
	var parts []string
	for part, sum := range after.Fixed {
		if before.Fixed[part] != sum {
			parts = append(parts, part)
		}
	}
	for part := range before.Fixed {
		if _, still := after.Fixed[part]; !still {
			parts = append(parts, part)
		}
	}
	if after.Bytes != 0 && after.Bytes < before.Bytes { // A claim can only grow.
		parts = append(parts, "size")
	}
	// A Secret or a ConfigMap can be closed, but not opened again.
	if open := before.Kind == "Secret" || before.Kind == "ConfigMap"; open && len(before.Fixed) == 0 {
		parts = nil
	}
	if len(parts) != 0 && !before.Ends {
		slices.Sort(parts)
		c.Fixed = append(c.Fixed, OutlineFixed{before.Kind, before.Name, parts, len(before.Claims) != 0 && before.WithSet})
	}
	if !before.WithSet {
		for _, claim := range before.Claims {
			if !slices.Contains(after.Claims, claim) {
				c.Left = append(c.Left, OutlineLoss{Kind: "PersistentVolumeClaim", Name: claim + "-" + before.Name})
			}
		}
	}
	if fewer := (before.Copies - after.Copies) * len(before.Claims); fewer > 0 {
		loss := OutlineLoss{Kind: before.Kind, Name: before.Name, Claims: fewer}
		if after.WithCopies {
			c.Deleted = append(c.Deleted, loss)
		} else {
			c.Left = append(c.Left, loss)
		}
	}
}

// ---- What an outline says of each object ----

// object reads one object. h is the hook that it is.
func (c *counter) object(file, from string, h *release.Hook, e manifests.Entry) OutlineObject {
	o := OutlineObject{
		Kind: plainly(e.Kind), Group: plainly(group(e)), Name: c.called(e), File: file, From: from, There: true, Kept: kept(e.Fields), Holds: dataIn(e),
		Sum: digestIn(unmarked(e.Fields)), Fixed: fixedIn(e),
	}
	if h != nil {
		on := func(events ...release.HookEvent) bool {
			return slices.ContainsFunc(events, func(event release.HookEvent) bool { return slices.Contains(h.Events, event) })
		}
		upgrades := on(release.HookPreUpgrade, release.HookPostUpgrade)
		o.There = (upgrades || on(release.HookPreInstall, release.HookPostInstall)) && !slices.Contains(h.DeletePolicies, release.HookSucceeded)
		o.Anew = upgrades && (len(h.DeletePolicies) == 0 || slices.Contains(h.DeletePolicies, release.HookBeforeHookCreation))
	}
	spec := under(e.Fields, "spec")
	switch {
	case e.Kind == "Job" && group(e) == "batch":
		o.Ends = spec["ttlSecondsAfterFinished"] != nil
	case e.Kind == "PersistentVolumeClaim" && group(e) == "":
		if size := quantity(under(spec, "resources", "requests")["storage"]); size != nil {
			o.Bytes = size.Value()
		}
	case e.Kind == "StatefulSet" && group(e) == "apps":
		o.Copies = int(min(max(whole(spec["replicas"], 1), 0), 10_000))
		for claim := range groupsIn(spec["volumeClaimTemplates"]) {
			name, _ := under(claim, "metadata")["name"].(string)
			o.Claims = append(o.Claims, plainly(name))
		}
		policy := under(spec, "persistentVolumeClaimRetentionPolicy")
		o.WithSet, o.WithCopies = policy["whenDeleted"] == "Delete", policy["whenScaled"] == "Delete"
	}
	return o
}

// dataIn says what goes with an object. A namespace takes all that is in it, and a definition all objects of its kind.
func dataIn(e manifests.Entry) string {
	switch {
	case e.Kind == definition || group(e) == "" && (e.Kind == "PersistentVolumeClaim" || e.Kind == "Namespace"):
		return holdsData
	case group(e) == "" && (e.Kind == "PersistentVolume" || e.Kind == "Secret"): // Its policy decides, or a key in it opens data.
		return holdsUnknown
	case builtIn(e) || knownDataless(e):
		return ""
	}
	return holdsUnknown
}

func knownDataless(e manifests.Entry) bool {
	kinds := dataless[group(e)]
	return slices.Contains(kinds, e.Kind) || slices.Contains(kinds, "*")
}

// called is the name of an object, with its namespace when that is another one than the release has.
func (c *counter) called(e manifests.Entry) string {
	name := plainly(e.Name)
	if e.Namespace != "" && e.Namespace != c.w.key.Namespace {
		return plainly(e.Namespace) + "/" + name
	}
	return name
}

// fixedIn digests what Kubernetes lets nobody change: an upgrade fails at it, and somebody has to delete the object first.
func fixedIn(e manifests.Entry) map[string]string {
	spec := under(e.Fields, "spec")
	var parts []string
	switch group(e) + "/" + e.Kind {
	case "apps/Deployment", "apps/DaemonSet":
		parts = []string{"selector"}
	case "apps/StatefulSet":
		parts = []string{"selector", "serviceName", "podManagementPolicy", "volumeClaimTemplates"}
	case "/PersistentVolumeClaim":
		parts = []string{"storageClassName", "accessModes", "volumeName", "volumeMode", "selector", "dataSource", "dataSourceRef"}
	case "batch/Job":
		parts = []string{"template", "selector", "completionMode"}
	case "/Secret", "/ConfigMap":
		if e.Fields["immutable"] != true {
			return nil
		}
		spec, parts = e.Fields, []string{"immutable", "data", "stringData", "binaryData"}
	case rbac + "/RoleBinding", rbac + "/ClusterRoleBinding":
		spec, parts = e.Fields, []string{"roleRef"}
	default:
		return nil
	}
	out := make(map[string]string, len(parts))
	for _, part := range parts {
		value := filled(spec[part])
		if list, ok := value.([]any); ok && part == "volumeClaimTemplates" {
			for _, one := range list {
				claim, _ := one.(map[string]any)
				delete(claim, "apiVersion")
				delete(claim, "kind")
				delete(claim, "status")
				of := under(claim, "spec")
				if of["volumeMode"] == "Filesystem" {
					delete(of, "volumeMode")
				}
				asks := under(of, "resources", "requests")
				if size := quantity(asks["storage"]); size != nil {
					asks["storage"] = size.Value()
				}
			}
		}
		switch { // What Kubernetes fills in is the same as none.
		case value == nil, part == "podManagementPolicy" && value == "OrderedReady", part == "volumeMode" && value == "Filesystem", part == "completionMode" && value == "NonIndexed":
			continue
		}
		out[part] = digestIn(value)
	}
	return out
}

// filled copies a value without what says nothing.
func filled(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, one := range v {
			if one = filled(one); one != nil {
				out[name] = one
			}
		}
		if len(out) != 0 {
			return out
		}
		return nil
	case []any:
		out := make([]any, 0, len(v))
		for _, one := range v {
			out = append(out, filled(one))
		}
		if len(out) != 0 {
			return out
		}
		return nil
	case string:
		if v == "" {
			return nil
		}
	}
	return value
}

// unmarked is what an object says without the marks that every version of a chart sets anew.
func unmarked(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, one := range v {
			if name != "helm.sh/chart" && name != "app.kubernetes.io/version" && !strings.HasPrefix(name, "checksum/") {
				out[name] = unmarked(one)
			}
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, one := range v {
			out[i] = unmarked(one)
		}
		return out
	}
	return value
}

func digestIn(value any) string {
	body, _ := json.Marshal(value)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:8])
}

// sums digests what the facts are made of.
func (c *counter) sums() {
	slices.Sort(c.stored)
	slices.Sort(c.asked)
	reach, rights := make([]any, 0, len(c.entries)), make(map[OutlineRight]bool)
	for _, e := range c.entries {
		found := c.one(e)
		who := found.to
		if len(who) == 0 {
			who = []string{e.Kind + "/" + c.called(e)}
		}
		where := home(e, c.w.key)
		if found.clusterWide {
			where = ""
		}
		for _, grant := range found.grants {
			for _, name := range who {
				right := OutlineRight{grant, plainly(where), plainly(name)}
				if rights[right] {
					continue
				}
				if rights[right] = true; len(c.Rights) < maxKinds {
					c.Rights = append(c.Rights, right)
				}
			}
		}
		if group(e) == rbac { // Also what is too small for a word.
			reach = append(reach, []any{e.Kind, c.called(e), filled(e.Fields["rules"]), filled(e.Fields["roleRef"]), filled(e.Fields["subjects"]), filled(e.Fields["aggregationRule"])})
		}
	}
	others := slices.Clone(c.Others)
	slices.SortFunc(others, func(a, b OutlineSpace) int { return cmp.Compare(a.Name, b.Name) })
	parts := make([]string, 0, len(reach)+len(rights))
	for _, part := range reach {
		parts = append(parts, digestIn(part))
	}
	for r := range rights {
		parts = append(parts, r.Grant+" "+r.Where+" "+r.Who)
	}
	slices.Sort(parts)
	// How many containers ask for nothing says nothing when none asks for anything.
	r, requests := c.Requests, ""
	if r.CPU|r.Memory|r.NodeCPU|r.NodeMemory != 0 {
		requests = digestIn([]any{c.asked, r.Containers, r.Bare})
	} else {
		requests = digestIn([]any{r.Containers != 0, r.Containers == 0 && r.Jobs})
	}
	c.Sums = OutlineSums{Data: digestIn([]any{c.Data, c.stored}), Requests: requests, Reach: digestIn([]any{c.Cluster, others, parts})}
}

// stores remembers a place where data is, so that another one of the same sort is not the same.
func (c *counter) stores(parts ...any) { c.stored = append(c.stored, digestIn(parts)) }

func (c *counter) wants(e manifests.Entry, copies, cpu, memory int64) {
	c.asked = append(c.asked, e.Kind+" "+c.called(e)+" "+strconv.FormatInt(copies, 10)+" "+strconv.FormatInt(cpu, 10)+" "+strconv.FormatInt(memory, 10))
}

// ---- What templates look up ----

// present is an object that is there already. released says that Helm made it as a part of the release.
type present struct {
	manifests.Entry
	released bool
}

// maxAsks lookups are remembered. After more nobody can say what the chart makes.
const maxAsks = 200

// supposed answers a template without a cluster: with what the former version made, and else with nothing. The namespace of
// the release is always there.
func (m *maker) supposed(what lookup) map[string]any {
	if !slices.Contains(m.asks, what) && len(m.asks) <= maxAsks {
		m.asks = append(m.asks, what)
	}
	key := Key{Namespace: m.Namespace, Name: m.Name}
	var items []any
	for _, e := range m.had {
		if !what.means(e.Entry, key) {
			continue
		}
		object := e.stands(key)
		if what.Name != "" {
			return object
		}
		items = append(items, object)
	}
	switch {
	case len(items) != 0:
		return map[string]any{"apiVersion": what.APIVersion, "kind": what.Kind + "List", "items": items}
	case what.Kind == "Namespace" && what.Name == m.Namespace:
		return map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": what.Name}}
	}
	return map[string]any{}
}

// means says that a lookup is for an object, or that a list has it.
func (l lookup) means(e manifests.Entry, key Key) bool {
	if gvkOf(e.APIVersion, e.Kind).GroupKind() != gvkOf(l.APIVersion, l.Kind).GroupKind() || l.Name != "" && l.Name != e.Name {
		return false
	}
	return l.Namespace == home(e, key) || slices.Contains(clusterKinds, e.Kind) || l.Name == "" && l.Namespace == ""
}

// stands is the object as a cluster gives it back.
func (e present) stands(key Key) map[string]any {
	out, _ := asNumbers(e.Fields).(map[string]any)
	part := func(name string) map[string]any {
		metadata, _ := out["metadata"].(map[string]any)
		if metadata == nil {
			metadata = make(map[string]any)
			out["metadata"] = metadata
		}
		if name == "" {
			return metadata
		}
		marks, _ := metadata[name].(map[string]any)
		if marks == nil {
			marks = make(map[string]any)
			metadata[name] = marks
		}
		return marks
	}
	if !slices.Contains(clusterKinds, e.Kind) {
		part("")["namespace"] = home(e.Entry, key)
	}
	if e.released {
		part("labels")[managedBy], part("annotations")[releaseName], part("annotations")[releaseNamespace] = "Helm", key.Name, key.Namespace
	}
	if texts, _ := out["stringData"].(map[string]any); e.Kind == "Secret" && texts != nil {
		data, _ := out["data"].(map[string]any)
		if data == nil {
			data = make(map[string]any, len(texts))
		}
		for name, value := range texts {
			if text, ok := value.(string); ok {
				data[name] = base64.StdEncoding.EncodeToString([]byte(text))
			}
		}
		delete(out, "stringData")
		out["data"] = data
	}
	return out
}

// asNumbers copies a value with its numbers as a cluster gives them.
func asNumbers(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, one := range v {
			out[name] = asNumbers(one)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, one := range v {
			out[i] = asNumbers(one)
		}
		return out
	case json.Number:
		if whole, err := v.Int64(); err == nil {
			return whole
		}
		if part, err := v.Float64(); err == nil {
			return part
		}
	}
	return value
}

// dataKind is a line of a template that makes what holds data, also in a List.
var dataKind = regexp.MustCompile(`(?m)^(?:- |  )?kind:\s*["']?(?:PersistentVolumeClaim|PersistentVolume|StatefulSet|Namespace|CustomResourceDefinition)\b`)

// lookups keeps what the templates asked. Here nobody has a cluster: what the former version made is supposed to be there as
// it was made, and that is not all that a cluster says of it.
func (c *counter) lookups(asks []lookup, of *chart.Chart) {
	c.Looks, c.Partial = len(asks) != 0, c.Partial || len(asks) > maxAsks
	others := false
	for _, what := range asks {
		e := manifests.Entry{Object: manifests.Object{APIVersion: what.APIVersion, Kind: what.Kind, Namespace: what.Namespace, Name: what.Name}}
		if what.Kind == "Namespace" && what.Name == c.w.key.Namespace {
			continue
		}
		data := what.Kind != "Secret" && dataIn(e) != "" || what.Kind == "StatefulSet"
		// What the chart makes itself is there after an install, and not before it. Of a Secret that says all. A cluster and an
		// app write into other objects what nobody knows here.
		known := (data || what.Kind == "Secret") && what.Name != "" && slices.ContainsFunc(c.entries, func(e manifests.Entry) bool { return what.means(e, c.w.key) })
		others = others || !data && !known
		c.Asks = append(c.Asks, OutlineAsk{plainly(what.Kind), c.called(e), data, known})
	}
	if others {
		c.decides(of, reaching(of, func(text string) bool { return strings.Contains(text, "lookup") }, true), reaching(of, dataKind.MatchString, false))
	}
}

var (
	defined  = regexp.MustCompile(`\{\{-?\s*define\s+"([^"]+)"`)
	included = regexp.MustCompile(`\b(?:include|template)\s+(?:"([^"]+)"|[^"\s])`)
)

// reaching answers whether a template has something in it, also by way of the named templates of the chart and its subcharts.
// open says that one whose name is only known when it runs can have it.
func reaching(of *chart.Chart, has func(text string) bool, open bool) func(text string) bool {
	bodies, found := make(map[string]string), make(map[string]bool)
	var collect func(c *chart.Chart)
	collect = func(c *chart.Chart) {
		for _, f := range c.Templates {
			if f == nil {
				continue
			}
			text := string(f.Data)
			at := defined.FindAllStringSubmatchIndex(text, -1)
			for i, one := range at {
				end := len(text)
				if i+1 < len(at) {
					end = at[i+1][0]
				}
				bodies[text[one[2]:one[3]]] += text[one[1]:end]
			}
		}
		for _, part := range c.Dependencies() {
			collect(part)
		}
	}
	collect(of)
	reaches := func(text string) bool {
		return has(text) || slices.ContainsFunc(included.FindAllStringSubmatch(text, -1), func(m []string) bool {
			return m[1] == "" && open || found[m[1]]
		})
	}
	for more := true; more; {
		more = false
		for name, body := range bodies {
			if !found[name] && reaches(body) {
				found[name], more = true, true
			}
		}
	}
	return reaches
}

// decides names the templates that make what holds data and look something up. It is not known what they do then.
func (c *counter) decides(of *chart.Chart, asks, makes func(string) bool) {
	for _, f := range of.Templates {
		if f == nil || strings.HasPrefix(path.Base(f.Name), "_") || len(c.Asks) >= 2*maxAsks {
			continue
		}
		if text := string(f.Data); makes(text) && asks(text) {
			c.Asks = append(c.Asks, OutlineAsk{Name: plainly(f.Name), Data: true})
		}
	}
	for _, part := range of.Dependencies() {
		c.decides(part, asks, makes)
	}
}

// depends says that a template asks whether it is an upgrade.
func depends(c *chart.Chart) bool {
	return slices.ContainsFunc(c.Templates, func(f *common.File) bool {
		return f != nil && slices.ContainsFunc([]string{"IsUpgrade", "IsInstall", "Release.Revision"}, func(word string) bool { return bytes.Contains(f.Data, []byte(word)) })
	}) || slices.ContainsFunc(c.Dependencies(), depends)
}

// later adds what only an upgrade to this version makes: a release can have that too.
func (o *Outline) later(upgraded *Outline) {
	for _, one := range upgraded.Named {
		if !slices.ContainsFunc(o.Named, func(n OutlineObject) bool {
			return n.Kind == one.Kind && n.Group == one.Group && n.Name == one.Name && n.From == one.From
		}) {
			one.Later = true
			o.Named = append(o.Named, one)
		}
	}
	for _, ask := range upgraded.Asks {
		if !slices.Contains(o.Asks, ask) {
			o.Asks = append(o.Asks, ask)
		}
	}
}
