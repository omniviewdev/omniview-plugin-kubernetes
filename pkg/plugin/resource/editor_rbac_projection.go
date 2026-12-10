package resource

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"maps"
	"slices"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	rbacv1 "k8s.io/api/rbac/v1"
)

type rbacPermissionTarget struct {
	group, resource, url string
}

func (t rbacPermissionTarget) textBytes() int {
	return len(t.group) + len(t.resource) + len(t.url)
}

// Row IDs identify the declared target alone, independent of its permissions.
func (t rbacPermissionTarget) id() string {
	var buffer [128]byte
	key := buffer[:0]
	if t.url != "" {
		key = append(append(key, 'u'), t.url...)
	} else {
		key = append(key, 'r')
		for _, part := range [...]string{t.group, t.resource} {
			key = append(binary.AppendUvarint(key, uint64(len(part))), part...)
		}
	}
	digest := sha256.Sum256(key)
	return hex.EncodeToString(digest[:])
}

func compareRBACTargets(a, b rbacPermissionTarget) int {
	if order := cmp.Compare(a.group, b.group); order != 0 {
		return order
	}
	if order := cmp.Compare(a.resource, b.resource); order != 0 {
		return order
	}
	return cmp.Compare(a.url, b.url)
}

type rbacNameSet struct {
	names   map[string]struct{}
	bytes   int
	ordered []string
}

func (s *rbacNameSet) sorted() []string {
	if s.ordered == nil {
		s.ordered = slices.AppendSeq(make([]string, 0, len(s.names)), maps.Keys(s.names))
		slices.Sort(s.ordered)
	}
	return s.ordered
}

// The union of explicitly declared grants on a target. A nil set is an
// unrestricted grant; a verb absent from the map has no explicit grant.
type rbacVerbGrants map[string]*rbacNameSet

type rbacSize struct{ nodes, bytes int }

func (s *rbacSize) charge(nodes, bytes int) error {
	s.nodes += nodes
	s.bytes += bytes
	// The SDK also checks the complete encoded size, including wire overhead.
	if s.nodes > resourcev2.MaxValueNodes || s.bytes > resourcev2.MaxDocumentBytes {
		return resourcev2.NewError("RESOURCE_LIMIT", "Declared permissions exceed the projection limit")
	}
	return nil
}

type rbacProjection struct {
	stored, output, work rbacSize
	selection            map[rbacPermissionTarget]struct{} // Covering patterns for the current resource window.
}

// Deduplication and dominance can leave a small result despite many attempts.
// Bound rule expansion, lookups/overlaps, and name-set work independently.
func (p *rbacProjection) attempt(nodes, bytes int) error {
	p.work.nodes += nodes
	p.work.bytes += bytes
	if p.work.nodes > 4*resourcev2.MaxValueNodes || p.work.bytes > 4*resourcev2.MaxDocumentBytes {
		return resourcev2.NewError("RESOURCE_LIMIT", "Declared permissions exceed the rule projection work limit")
	}
	return nil
}

func projectRBACPermissionsV1(ctx context.Context, version string, rules []rbacv1.PolicyRule, view rbacProjectionView) (rbacPermissionsV1, error) {
	projection := rbacProjection{output: rbacSize{nodes: 11, bytes: len(version) + len(view.catalog.revision)}}
	resources, urls, err := projection.partitionRules(ctx, rules)
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	source := rbacResourceSource{namespaced: view.namespaced}
	var groups []string
	if view.all {
		source.catalog = view.catalog
		groups, err = projection.groupDirectory(ctx, view, source)
	} else {
		groups, err = projection.declaredGroupDirectory(ctx, resources, view.search)
	}
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	if err := projection.output.charge(len(groups), rbacTextBytes(groups)); err != nil {
		return rbacPermissionsV1{}, err
	}
	urlWindow, urlCount, next, err := projection.urlWindow(ctx, view, urls)
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	result := rbacPermissionsV1{
		ResourceVersion: version, CatalogRevision: view.catalog.revision, DiscoveryIncomplete: view.catalog.incomplete,
		Groups: groups, URLCount: urlCount,
	}
	if view.urls {
		result.NextCursor = view.cursorFor(next)
		err = projection.projectURLs(ctx, urls, urlWindow, &result)
	} else {
		err = projection.projectResources(ctx, view, source, resources, &result)
	}
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	if err := projection.output.charge(0, len(result.NextCursor)); err != nil {
		return rbacPermissionsV1{}, err
	}
	return result, ctx.Err()
}

func (p *rbacProjection) projectResources(ctx context.Context, view rbacProjectionView, source rbacResourceSource, rules []*rbacv1.PolicyRule, result *rbacPermissionsV1) error {
	prepared, verbs, err := p.prepareRules(ctx, rules, view.group)
	if err != nil {
		return err
	}
	var advertised rbacAdvertisedAxis
	visible := false
	if view.all {
		advertised = view.catalog.advertisedExtras(view.namespaced, view.group)
		start, end := source.bounds(view.group)
		visible = start != end
	} else if view.summary {
		visible = hasRBACDeclaredGroup(prepared, view.group)
	} else {
		source.declared, err = p.declaredTargets(ctx, prepared, view.group)
		if err != nil {
			return err
		}
		visible = len(source.declared) != 0
	}
	result.Columns, err = p.columns(verbs, rbacResourceVerbs[:], advertised, visible)
	if err != nil || view.summary {
		return err
	}
	keys, next, err := p.resourceWindow(ctx, view, source, prepared)
	if err != nil {
		return err
	}
	result.NextCursor = view.cursorFor(next)
	if len(keys) == 0 {
		return nil
	}
	p.selection = make(map[rbacPermissionTarget]struct{}, len(keys))
	var candidates [6]rbacPermissionTarget
	for _, target := range keys {
		for _, candidate := range rbacResourceCandidates(candidates[:0], target) {
			p.selection[candidate] = struct{}{}
		}
	}
	grants := make(map[rbacPermissionTarget]rbacVerbGrants)
	// Unrestricted grants dominate restrictions independent of rule order.
	// Collecting them first avoids allocating sets they make redundant.
	for _, restricted := range [...]bool{false, true} {
		for i := range prepared {
			rule := &prepared[i]
			if (len(rule.terms.names) != 0) == restricted {
				if err := p.addResourceRule(ctx, grants, rule.groups, rule.resources, rule.terms); err != nil {
					return err
				}
			}
		}
	}
	result.Rows, err = p.rows(ctx, grants, result.Columns, keys, view, rbacURLPrefixes{})
	return err
}

func (p *rbacProjection) projectURLs(ctx context.Context, rules []*rbacv1.PolicyRule, keys []rbacPermissionTarget, result *rbacPermissionsV1) error {
	prepared, verbs, err := p.prepareRules(ctx, rules, nil)
	if err != nil {
		return err
	}
	result.URLColumns, err = p.columns(verbs, []string{"get", "head", "post", "put", "patch", "delete", "options", "connect", "trace"}, rbacAdvertisedAxis{}, len(prepared) != 0)
	if err != nil || len(keys) == 0 {
		return err
	}
	grants, err := p.windowURLGrants(ctx, prepared, keys)
	if err != nil {
		return err
	}
	covering := slices.AppendSeq(make([]rbacPermissionTarget, 0, len(grants)), maps.Keys(grants))
	slices.SortFunc(covering, compareRBACTargets)
	result.URLRows, err = p.rows(ctx, grants, result.URLColumns, keys, rbacProjectionView{}, indexRBACURLPrefixes(covering, grants))
	return err
}

type rbacRuleTerms struct {
	verbs, names         []string
	verbBytes, nameBytes int
}

type rbacPreparedRule struct {
	terms                   rbacRuleTerms
	groups, resources, urls []string
}

func (p *rbacProjection) partitionRules(ctx context.Context, rules []rbacv1.PolicyRule) (resources, urls []*rbacv1.PolicyRule, err error) {
	for i := range rules {
		if err = ctx.Err(); err != nil {
			return nil, nil, err
		}
		if err = p.attempt(1, 0); err != nil {
			return nil, nil, err
		}
		rule := &rules[i]
		if len(rule.Verbs) == 0 {
			return nil, nil, invalidRBACRoleRead()
		}
		if len(rule.NonResourceURLs) != 0 {
			if len(rule.APIGroups) != 0 || len(rule.Resources) != 0 || len(rule.ResourceNames) != 0 {
				return nil, nil, invalidRBACRoleRead()
			}
			urls = append(urls, rule)
		} else {
			if len(rule.APIGroups) == 0 || len(rule.Resources) == 0 {
				return nil, nil, invalidRBACRoleRead()
			}
			resources = append(resources, rule)
		}
	}
	return resources, urls, nil
}

func (p *rbacProjection) prepareRules(ctx context.Context, rules []*rbacv1.PolicyRule, group *string) ([]rbacPreparedRule, map[string]struct{}, error) {
	var prepared []rbacPreparedRule
	declaredVerbs := make(map[string]struct{})
	for _, rule := range rules {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		if group != nil {
			if err := p.attempt(len(rule.APIGroups), rbacTextBytes(rule.APIGroups)); err != nil {
				return nil, nil, err
			}
			if !slices.Contains(rule.APIGroups, *group) && !slices.Contains(rule.APIGroups, rbacv1.APIGroupAll) {
				continue
			}
		}
		verbs := sortedRBACSet(rule.Verbs)
		if verbs[0] == "" {
			return nil, nil, invalidRBACRoleRead()
		}
		next := rbacPreparedRule{terms: rbacRuleTerms{verbs: verbs, verbBytes: rbacTextBytes(verbs)}}
		if len(rule.NonResourceURLs) != 0 {
			next.urls = sortedRBACSet(rule.NonResourceURLs)
			if next.urls[0] == "" {
				return nil, nil, invalidRBACRoleRead()
			}
		} else {
			next.groups = sortedRBACSet(rule.APIGroups)
			next.resources = sortedRBACSet(rule.Resources)
			if next.resources[0] == "" {
				return nil, nil, invalidRBACRoleRead()
			}
			next.terms.names = sortedRBACSet(rule.ResourceNames)
			next.terms.nameBytes = rbacTextBytes(next.terms.names)
		}
		if err := p.attempt(1+len(verbs)+len(next.terms.names)+len(next.groups)+len(next.resources)+len(next.urls),
			next.terms.verbBytes+next.terms.nameBytes+rbacTextBytes(next.groups)+rbacTextBytes(next.resources)+rbacTextBytes(next.urls)); err != nil {
			return nil, nil, err
		}
		prepared = append(prepared, next)
		for _, verb := range verbs {
			declaredVerbs[verb] = struct{}{}
		}
	}
	return prepared, declaredVerbs, nil
}

func (p *rbacProjection) addResourceRule(ctx context.Context, declared map[rbacPermissionTarget]rbacVerbGrants, groups, resources []string, terms rbacRuleTerms) error {
	// Visit the smaller of the rule's Cartesian product and the window's
	// covering patterns. Do not materialize grants for off-window rows.
	if len(groups) > len(p.selection)/len(resources) {
		for target := range p.selection {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := p.attempt(1, target.textBytes()); err != nil {
				return err
			}
			_, group := slices.BinarySearch(groups, target.group)
			if !group {
				continue
			}
			if _, resource := slices.BinarySearch(resources, target.resource); resource {
				if err := p.addTarget(ctx, declared, target, terms); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for _, group := range groups {
		for _, resource := range resources {
			target := rbacPermissionTarget{group: group, resource: resource}
			if err := p.attempt(1, target.textBytes()); err != nil {
				return err
			}
			if _, covered := p.selection[target]; !covered {
				continue
			}
			if err := p.addTarget(ctx, declared, target, terms); err != nil {
				return err
			}
		}
	}
	return nil
}

func (p *rbacProjection) addTarget(ctx context.Context, declared map[rbacPermissionTarget]rbacVerbGrants, target rbacPermissionTarget, terms rbacRuleTerms) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := p.attempt(1+len(terms.verbs), target.textBytes()+terms.verbBytes); err != nil {
		return err
	}
	grants := declared[target]
	if grants == nil {
		if err := p.stored.charge(1, target.textBytes()); err != nil {
			return err
		}
		grants = make(rbacVerbGrants)
		declared[target] = grants
	}
	if all, found := grants[rbacv1.VerbAll]; len(terms.names) != 0 && found && all == nil {
		return nil
	}
	for _, verb := range terms.verbs {
		names, found := grants[verb]
		if found && names == nil {
			continue
		}
		if !found && len(terms.names) == 0 {
			if err := p.stored.charge(1, len(verb)); err != nil {
				return err
			}
			grants[verb] = nil
			continue
		}
		if err := p.attempt(len(terms.names), terms.nameBytes); err != nil {
			return err
		}
		if !found {
			if err := p.stored.charge(1+len(terms.names), len(verb)+terms.nameBytes); err != nil {
				return err
			}
			names = &rbacNameSet{names: make(map[string]struct{}, len(terms.names)), bytes: terms.nameBytes}
			for _, name := range terms.names {
				names.names[name] = struct{}{}
			}
			grants[verb] = names
			continue
		}
		for _, name := range terms.names {
			if _, present := names.names[name]; present {
				continue
			}
			if err := p.stored.charge(1, len(name)); err != nil {
				return err
			}
			names.names[name] = struct{}{}
			names.bytes += len(name)
		}
	}
	return nil
}

// Consider only declared targets whose pattern contains this whole row. The
// resource hierarchy is exact, */subresource, and *; pods/* is not a glob.
func rbacResourceCandidates(dst []rbacPermissionTarget, target rbacPermissionTarget) []rbacPermissionTarget {
	groups := [...]string{target.group, rbacv1.APIGroupAll}
	nGroups := 2
	if target.group == rbacv1.APIGroupAll {
		nGroups = 1
	}
	options := [...]string{target.resource, rbacv1.ResourceAll, ""}
	nOptions := 2
	if target.resource == rbacv1.ResourceAll {
		nOptions = 1
	} else if resource, subresource, ok := strings.Cut(target.resource, "/"); ok && resource != "*" && subresource != "" {
		options[2] = "*/" + subresource
		nOptions = 3
	}
	for _, group := range groups[:nGroups] {
		for _, resource := range options[:nOptions] {
			dst = append(dst, rbacPermissionTarget{group: group, resource: resource})
		}
	}
	return dst
}

func (p *rbacProjection) resourceMatches(declared map[rbacPermissionTarget]rbacVerbGrants, target rbacPermissionTarget, matches []rbacVerbGrants) ([]rbacVerbGrants, error) {
	var buffer [6]rbacPermissionTarget
	for _, candidate := range rbacResourceCandidates(buffer[:0], target)[1:] { // Exclude the exact declaration.
		if err := p.attempt(1, candidate.textBytes()); err != nil {
			return nil, err
		}
		if grants := declared[candidate]; grants != nil {
			matches = append(matches, grants)
		}
	}
	return matches, nil
}

type rbacURLPattern struct {
	url    string
	grants rbacVerbGrants
}

type rbacURLPrefixes struct {
	byPrefix map[string][]rbacURLPattern
	lengths  []int
}

func indexRBACURLPrefixes(targets []rbacPermissionTarget, declared map[rbacPermissionTarget]rbacVerbGrants) rbacURLPrefixes {
	var index rbacURLPrefixes
	if len(targets) == 0 || targets[0].url == "" {
		return index
	}
	for _, target := range targets {
		if !strings.HasSuffix(target.url, "*") {
			continue
		}
		if index.byPrefix == nil {
			index.byPrefix = make(map[string][]rbacURLPattern)
		}
		prefix := strings.TrimRight(target.url, "*")
		if index.byPrefix[prefix] == nil {
			index.lengths = append(index.lengths, len(prefix))
		}
		index.byPrefix[prefix] = append(index.byPrefix[prefix], rbacURLPattern{target.url, declared[target]})
	}
	slices.Sort(index.lengths)
	index.lengths = slices.Compact(index.lengths)
	return index
}

func (p *rbacProjection) urlMatches(target rbacPermissionTarget, index rbacURLPrefixes, matches []rbacVerbGrants) ([]rbacVerbGrants, error) {
	// Kubernetes removes trailing stars before doing a prefix match. For a
	// symbolic row itself, use its prefix to rule out partial coverage.
	path := strings.TrimRight(target.url, "*")
	for _, length := range index.lengths {
		if length > len(path) {
			break
		}
		if err := p.attempt(1, length); err != nil {
			return nil, err
		}
		candidates := index.byPrefix[path[:length]]
		if err := p.attempt(len(candidates), 0); err != nil {
			return nil, err
		}
		for _, candidate := range candidates {
			if candidate.url != target.url {
				matches = append(matches, candidate.grants)
			}
		}
	}
	return matches, nil
}

func (p *rbacProjection) rows(ctx context.Context, declared map[rbacPermissionTarget]rbacVerbGrants, columns []string, keys []rbacPermissionTarget, view rbacProjectionView, prefixes rbacURLPrefixes) ([]rbacPermissionRowV1, error) {
	if len(keys) == 0 {
		return []rbacPermissionRowV1{}, ctx.Err()
	}
	var displayed map[string]struct{}
	if view.catalog != nil {
		displayed = make(map[string]struct{}, len(columns))
		for _, verb := range columns {
			displayed[verb] = struct{}{}
		}
	}
	columnBytes := rbacTextBytes(columns)
	rows := make([]rbacPermissionRowV1, 0, len(keys))
	var buffer [6]rbacVerbGrants
	matches := buffer[:0]
	for _, target := range keys {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Row map plus its six fields (cells and operations are charged separately).
		if err := p.output.charge(7, 2*sha256.Size+target.textBytes()); err != nil {
			return nil, err
		}
		matches = matches[:0]
		if exact := declared[target]; exact != nil {
			matches = append(matches, exact)
		}
		var err error
		if target.url != "" {
			matches, err = p.urlMatches(target, prefixes, matches)
		} else {
			matches, err = p.resourceMatches(declared, target, matches)
		}
		if err != nil {
			return nil, err
		}
		cells, err := p.cells(ctx, matches, columns, columnBytes, target.resource)
		if err != nil {
			return nil, err
		}
		operations, err := p.operations(view, target, displayed)
		if err != nil {
			return nil, err
		}
		rows = append(rows, rbacPermissionRowV1{
			ID: target.id(), Group: target.group, Resource: target.resource, NonResourceURL: target.url, Cells: cells, Operations: operations,
		})
	}
	return rows, ctx.Err()
}

func (p *rbacProjection) operations(view rbacProjectionView, target rbacPermissionTarget, displayed map[string]struct{}) (map[string]string, error) {
	if view.catalog == nil {
		return nil, nil // URL rows are not part of Kubernetes API discovery.
	}
	known, found := view.catalog.lookup(target, view.namespaced)
	if !found {
		return nil, nil
	}
	operations := make(map[string]string)
	for _, verb := range known.Advertised {
		if _, visible := displayed[verb]; !visible {
			continue
		}
		if err := p.output.charge(1, len(verb)+len("served")); err != nil {
			return nil, err
		}
		operations[verb] = "served"
	}
	if known.Complete {
		// Discovery omits RBAC-only and custom operations even when the
		// server uses them; absence is only meaningful for standard verbs.
		for _, verb := range rbacResourceVerbs {
			if operations[verb] != "" {
				continue
			}
			if err := p.output.charge(1, len(verb)+len("not-served")); err != nil {
				return nil, err
			}
			operations[verb] = "not-served"
		}
	}
	return operations, nil
}

func (p *rbacProjection) cells(ctx context.Context, matches []rbacVerbGrants, columns []string, columnBytes int, resource string) (map[string][]string, error) {
	if len(matches) == 0 {
		return nil, nil
	}
	wildcard, hasWildcard, err := p.resolveVerb(ctx, matches, rbacv1.VerbAll, nil)
	if err != nil {
		return nil, err
	}
	if hasWildcard {
		if err := p.output.charge(len(columns), columnBytes); err != nil {
			return nil, err
		}
		cells := make(map[string][]string, len(columns))
		for _, verb := range columns {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			names := wildcard
			if wildcard != nil && verb != rbacv1.VerbAll {
				names, _, err = p.resolveVerb(ctx, matches, verb, wildcard)
				if err != nil {
					return nil, err
				}
			}
			if names != nil && !rbacVerbHasName(verb, resource) {
				continue
			}
			if err := p.setCell(cells, verb, names); err != nil {
				return nil, err
			}
		}
		return cells, nil
	}

	// Sparse rows visit only verbs from matching declarations, not every column.
	cells := make(map[string][]string, len(matches[0]))
	for _, grants := range matches {
		for verb, names := range grants {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if err := p.attempt(1, len(verb)); err != nil {
				return nil, err
			}
			if _, found := cells[verb]; found {
				continue
			}
			if len(matches) > 1 && names != nil {
				names, _, err = p.resolveVerb(ctx, matches, verb, nil)
				if err != nil {
					return nil, err
				}
			}
			if names != nil && !rbacVerbHasName(verb, resource) {
				continue
			}
			if err := p.output.charge(1, len(verb)); err != nil {
				return nil, err
			}
			if err := p.setCell(cells, verb, names); err != nil {
				return nil, err
			}
		}
	}
	return cells, nil
}

// Top-level creates and collection deletes are authorized without an object
// name. A subresource create can name its parent; the symbolic resource "*"
// includes those named subresource requests.
func rbacVerbHasName(verb, resource string) bool {
	return verb != "deletecollection" && (verb != "create" || resource == rbacv1.ResourceAll || strings.Contains(resource, "/"))
}

func (p *rbacProjection) setCell(cells map[string][]string, verb string, names *rbacNameSet) error {
	if names == nil {
		cells[verb] = nil
		return nil
	}
	if err := p.output.charge(len(names.names), names.bytes); err != nil {
		return err
	}
	cells[verb] = names.sorted()
	return nil
}

// Resolve every covering declaration for one verb. A restricted wildcard, when
// supplied, is the fallback set for that verb. Look for full grants before
// doing any union work, and copy the fallback only when a name is added.
func (p *rbacProjection) resolveVerb(ctx context.Context, matches []rbacVerbGrants, verb string, base *rbacNameSet) (*rbacNameSet, bool, error) {
	var buffer [6]*rbacNameSet
	others := buffer[:0]
	for _, grants := range matches {
		if err := p.attempt(1, len(verb)); err != nil {
			return nil, false, err
		}
		names, found := grants[verb]
		if !found {
			continue
		}
		if names == nil {
			return nil, true, nil
		}
		if base == nil {
			base = names
		} else if names != base {
			others = append(others, names)
		}
	}
	cloned := false
	for _, names := range others {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		if err := p.attempt(len(names.names), names.bytes); err != nil {
			return nil, false, err
		}
		for name := range names.names {
			if _, found := base.names[name]; found {
				continue
			}
			if !cloned {
				if err := p.attempt(len(base.names), base.bytes); err != nil {
					return nil, false, err
				}
				base = &rbacNameSet{names: maps.Clone(base.names), bytes: base.bytes}
				cloned = true
			}
			base.names[name] = struct{}{}
			base.bytes += len(name)
		}
	}
	return base, base != nil, nil
}

// A rule's terms are sets. Copy only if the caller's slice needs normalization.
func sortedRBACSet(values []string) []string {
	for i := 1; i < len(values); i++ {
		if values[i-1] >= values[i] {
			ordered := slices.Clone(values)
			slices.Sort(ordered)
			return slices.Compact(ordered)
		}
	}
	return values
}

func (p *rbacProjection) columns(declared map[string]struct{}, defaults []string, advertised rbacAdvertisedAxis, visible bool) ([]string, error) {
	if !visible {
		return []string{}, nil
	}
	// Reject an oversized cached axis before copying or sorting any part of
	// it. Charge only policy extras that do not already appear in discovery.
	count := len(defaults) + advertised.size.nodes
	if count > rbacPermissionsMaxVerbs {
		return nil, resourcev2.NewError("RESOURCE_LIMIT", "A permissions axis cannot exceed 128 verbs")
	}
	if err := p.output.charge(len(defaults)+advertised.size.nodes, rbacTextBytes(defaults)+advertised.size.bytes); err != nil {
		return nil, err
	}
	for _, verb := range defaults {
		delete(declared, verb)
	}
	for verb := range declared {
		if _, found := slices.BinarySearch(advertised.verbs, verb); found {
			delete(declared, verb)
		} else {
			count++
			if count > rbacPermissionsMaxVerbs {
				return nil, resourcev2.NewError("RESOURCE_LIMIT", "A permissions axis cannot exceed 128 verbs")
			}
			if err := p.output.charge(1, len(verb)); err != nil {
				return nil, err
			}
		}
	}
	columns := make([]string, count)
	copy(columns, defaults)
	extras := columns[len(defaults):]
	policy := slices.AppendSeq(extras[:0], maps.Keys(declared))
	slices.Sort(policy)
	// Merge backwards into the result, leaving the unread policy prefix
	// intact and the shared discovery axis read-only.
	i, j := len(policy)-1, len(advertised.verbs)-1
	for i >= 0 && j >= 0 {
		at := i + j + 1
		if policy[i] > advertised.verbs[j] {
			extras[at] = policy[i]
			i--
		} else {
			extras[at] = advertised.verbs[j]
			j--
		}
	}
	copy(extras, advertised.verbs[:j+1])
	return columns, nil
}

func rbacTextBytes(terms []string) int {
	total := 0
	for _, term := range terms {
		total += len(term)
	}
	return total
}
