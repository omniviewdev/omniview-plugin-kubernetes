package resource

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strings"

	rbacv1 "k8s.io/api/rbac/v1"
)

func appendRBACGroup(groups []string, group string) []string {
	if len(groups) == 0 || groups[len(groups)-1] != group {
		return append(groups, group)
	}
	return groups
}

const rbacCoreGroupLabel = "(core)"

func rbacGroupLabel(group string) string {
	if group == "" {
		return rbacCoreGroupLabel
	}
	return strings.ToLower(group)
}

func rbacTargetMatchesText(key rbacPermissionTarget, search string) bool {
	if search == "" {
		return true
	}
	if key.url != "" {
		return strings.Contains(strings.ToLower(key.url), search)
	}
	if search == rbacCoreGroupLabel {
		return key.group == ""
	}
	group := rbacGroupLabel(key.group)
	resource := strings.ToLower(key.resource)
	return strings.Contains(group, search) || strings.Contains(resource, search) ||
		strings.Contains(search, "/") && strings.Contains(group+"/"+resource, search)
}

func (p *rbacProjection) declaredTargets(ctx context.Context, rules []rbacPreparedRule, view rbacProjectionView) ([]rbacPermissionTarget, error) {
	keys := make(map[rbacPermissionTarget]struct{})
	add := func(key rbacPermissionTarget) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := p.attempt(1, key.textBytes()); err != nil {
			return err
		}
		if !view.includesDeclaredTarget(key) {
			return nil
		}
		if _, found := keys[key]; !found {
			if err := p.stored.charge(1, key.textBytes()); err != nil {
				return err
			}
			keys[key] = struct{}{}
		}
		return nil
	}
	for i := range rules {
		rule := &rules[i]
		groups, required := rule.groupCandidates(view.groups)
		for _, group := range groups {
			if len(required) != 0 {
				if _, found := slices.BinarySearch(required, group); !found {
					continue
				}
			}
			for _, resource := range rule.resources {
				if err := add(rbacPermissionTarget{group: group, resource: resource}); err != nil {
					return nil, err
				}
			}
		}
	}
	sorted := slices.AppendSeq(make([]rbacPermissionTarget, 0, len(keys)), maps.Keys(keys))
	slices.SortFunc(sorted, compareRBACTargets)
	return sorted, ctx.Err()
}

func (rule rbacPreparedRule) groupCandidates(selected []string) (candidates, required []string) {
	if len(selected) != 0 && len(selected) < len(rule.groups) {
		return selected, rule.groups
	}
	return rule.groups, selected
}

func hasRBACDeclaredGroup(rules []rbacPreparedRule, selected []string) bool {
	if len(selected) == 0 {
		return len(rules) != 0
	}
	for _, rule := range rules {
		groups, required := rule.groupCandidates(selected)
		for _, group := range groups {
			if _, found := slices.BinarySearch(required, group); found {
				return true
			}
		}
	}
	return false
}

func (v rbacProjectionView) includesDeclaredTarget(key rbacPermissionTarget) bool {
	if !v.scoped || key.group == rbacv1.APIGroupAll || strings.Contains(key.resource, "*") {
		return true
	}
	if _, inScope := v.catalog.lookup(key, v.scope); inScope {
		return true
	}
	_, known := v.catalog.lookup(key, rbacTargetsAll)
	return !known
}

// A rule declares every group/resource pair, but membership in the group
// directory factors into group text and resource text/prefix checks. Never
// expand that product just to show headers or an exact-group picker.
func (p *rbacProjection) declaredGroupDirectory(ctx context.Context, rules []*rbacv1.PolicyRule, view rbacProjectionView) ([]string, error) {
	groups := make(map[string]struct{})
	search := view.search
	groupSuffix, resourcePrefix, qualified := strings.Cut(search, "/")
	for _, rule := range rules {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		resourceMatch, prefixMatch := false, false
		if search != "" && search != rbacCoreGroupLabel {
			for _, resource := range rule.Resources {
				if err := p.attempt(1, len(resource)); err != nil {
					return nil, err
				}
				folded := strings.ToLower(resource)
				if strings.Contains(folded, search) {
					resourceMatch = true
					break
				}
				prefixMatch = prefixMatch || qualified && strings.HasPrefix(folded, resourcePrefix)
			}
		}
		if err := p.attempt(len(rule.APIGroups), rbacTextBytes(rule.APIGroups)); err != nil {
			return nil, err
		}
		for _, group := range rule.APIGroups {
			if _, seen := groups[group]; seen {
				continue
			}
			if search == rbacCoreGroupLabel {
				if group != "" {
					continue
				}
			} else if search != "" && !resourceMatch {
				label := rbacGroupLabel(group)
				groupMatch := strings.Contains(label, search) || prefixMatch && strings.HasSuffix(label, groupSuffix)
				if !groupMatch {
					continue
				}
			}
			if view.scoped && group != rbacv1.APIGroupAll {
				if _, known := slices.BinarySearch(view.catalog.scopes[rbacTargetsAll].groups, group); known {
					matches, err := p.hasScopedDeclaredTarget(ctx, rule.Resources, group, view)
					if err != nil {
						return nil, err
					}
					if !matches {
						continue
					}
				}
			}
			groups[group] = struct{}{}
		}
	}
	return slices.Sorted(maps.Keys(groups)), ctx.Err()
}

func (p *rbacProjection) hasScopedDeclaredTarget(ctx context.Context, resources []string, group string, view rbacProjectionView) (bool, error) {
	for _, resource := range resources {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		key := rbacPermissionTarget{group: group, resource: resource}
		if err := p.attempt(1, key.textBytes()); err != nil {
			return false, err
		}
		if rbacTargetMatchesText(key, view.search) && view.includesDeclaredTarget(key) {
			return true, nil
		}
	}
	return false, nil
}

// Use the cached discovery order without copying its targets. The Declared
// order is a sorted set of rule keys only, not a materialized grants matrix.
type rbacResourceSource struct {
	catalog    *rbacTargetCatalog
	scope      rbacTargetScope
	declared   []rbacPermissionTarget
}

func (s rbacResourceSource) len() int {
	if s.catalog != nil {
		return s.catalog.count(s.scope)
	}
	return len(s.declared)
}

func (s rbacResourceSource) at(i int) rbacPermissionTarget {
	if s.catalog != nil {
		return s.catalog.at(i, s.scope).key
	}
	return s.declared[i]
}

func (s rbacResourceSource) afterGroup(start, end int, group string) int {
	return start + sort.Search(end-start, func(i int) bool { return s.at(start+i).group > group })
}

func (s rbacResourceSource) fromGroup(start, end int, group string) int {
	return start + sort.Search(end-start, func(i int) bool { return s.at(start+i).group >= group })
}

func (s rbacResourceSource) bounds(groups []string) (start, end int) {
	if len(groups) == 0 {
		return 0, s.len()
	}
	start = s.fromGroup(0, s.len(), groups[0])
	end = s.afterGroup(start, s.len(), groups[len(groups)-1])
	return s.nextSelected(start, end, groups), end
}

func (s rbacResourceSource) nextSelected(start, end int, groups []string) int {
	if len(groups) < 2 {
		return start // bounds already restrict a single group.
	}
	for start < end {
		index, found := slices.BinarySearch(groups, s.at(start).group)
		if found {
			return start
		}
		if index == len(groups) {
			return end
		}
		start = s.fromGroup(start+1, end, groups[index])
	}
	return end
}

func (p *rbacProjection) groupDirectory(ctx context.Context, view rbacProjectionView, source rbacResourceSource) ([]string, error) {
	if view.search == "" && source.catalog != nil {
		return source.catalog.scopes[source.scope].groups, nil
	}
	var groups []string
	end := source.len()
	for i := 0; i < end; {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		key := source.at(i)
		if err := p.attempt(1, key.textBytes()); err != nil {
			return nil, err
		}
		if rbacTargetMatchesText(key, view.search) {
			groups = append(groups, key.group)
			i = source.afterGroup(i+1, end, key.group)
		} else {
			i++
		}
	}
	return groups, nil
}

// Scan from a raw position. Once a collapsed group's first match is emitted,
// jump over its children. After filling the window, look ahead only to avoid
// advertising an empty next window, without advancing the saved raw position.
func (p *rbacProjection) resourceWindow(ctx context.Context, view rbacProjectionView, source rbacResourceSource, rules []rbacPreparedRule) ([]rbacPermissionTarget, int, error) {
	start, end := source.bounds(view.groups)
	lower := start
	if view.start != 0 {
		if view.start < start || view.start >= end {
			return nil, 0, expiredRBACWindow()
		}
		start = view.start
	}
	if start > lower && start < end {
		group := source.at(start).group
		if _, collapsed := slices.BinarySearch(view.collapsed, group); collapsed && source.at(start-1).group == group {
			// The previous window already emitted a real row of this group.
			start = source.afterGroup(start, end, group)
		}
	}
	keys := make([]rbacPermissionTarget, 0, min(view.pageSize, end-start))
	resume := start
	var coverage map[string]rbacVerbCoverage
	grantFilters := view.filters &^ rbacFilterAvailable
	if grantFilters&rbacFilterLimited != 0 {
		coverage = make(map[string]rbacVerbCoverage)
	}
	for i := start; i < end; {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		i = source.nextSelected(i, end, view.groups)
		if i == end {
			break
		}
		key := source.at(i)
		if err := p.attempt(1, key.textBytes()); err != nil {
			return nil, 0, err
		}
		i++
		if !rbacTargetMatchesText(key, view.search) {
			continue
		}
		matches := view.filters == rbacFilterAll
		if !matches && view.filters&rbacFilterAvailable != 0 {
			known, found := view.catalog.lookup(key, view.scope)
			matches = found && len(known.Advertised) != 0
		}
		if !matches && grantFilters != 0 {
			var err error
			matches, err = p.matchesGrantFilter(ctx, key, rules, grantFilters, coverage)
			if err != nil {
				return nil, 0, err
			}
		}
		if !matches {
			continue
		}
		if len(keys) == view.pageSize {
			return keys, resume, nil
		}
		keys = append(keys, key)
		if _, collapsed := slices.BinarySearch(view.collapsed, key.group); collapsed {
			i = source.afterGroup(i, end, key.group)
		}
		resume = i
	}
	return keys, 0, nil
}

// Evaluate row predicates with the same covering targets and name applicability
// as the cells, without allocating or unioning name sets for off-window rows.
func (p *rbacProjection) matchesGrantFilter(ctx context.Context, key rbacPermissionTarget, rules []rbacPreparedRule, filters rbacRowFilter, coverage map[string]rbacVerbCoverage) (bool, error) {
	var buffer [6]rbacPermissionTarget
	candidates := rbacResourceCandidates(buffer[:0], key)
	clear(coverage)
	limited := filters&rbacFilterLimited != 0
	hasGrant := false
	for i := range rules {
		rule := &rules[i]
		if err := ctx.Err(); err != nil {
			return false, err
		}
		covers := false
		for _, target := range candidates {
			if err := p.attempt(1, target.textBytes()); err != nil {
				return false, err
			}
			if _, group := slices.BinarySearch(rule.groups, target.group); group {
				if _, resource := slices.BinarySearch(rule.resources, target.resource); resource {
					covers = true
					break
				}
			}
		}
		if !covers {
			continue
		}
		if err := p.attempt(len(rule.terms.verbs), rule.terms.verbBytes); err != nil {
			return false, err
		}
		names := rule.terms.names
		empty := len(names) != 0 && names[0] == ""
		var role *rbacEvidenceRole
		if p.evidence != nil {
			role = &p.evidence.roles[rule.terms.origin-1]
		}
		for _, verb := range rule.terms.verbs {
			grant := rbacNameGrant(verb, key.resource, len(names), empty)
			if grant == rbacNoGrant {
				continue
			}
			if !limited {
				return filters&rbacFilterGranted != 0, nil
			}
			hasGrant = true
			current := coverage[verb]
			current.add(role, grant == rbacFullGrant)
			if verb == rbacv1.VerbAll && current.broadFull {
				return false, nil // A broad wildcard dominates every local grant.
			}
			coverage[verb] = current
		}
	}
	if !hasGrant {
		return filters&rbacFilterUngranted != 0, nil
	}
	namespaceCount := 1
	if p.evidence != nil {
		namespaceCount = p.evidence.namespaceCount
	}
	wildcard := coverage[rbacv1.VerbAll]
	for _, grant := range coverage {
		for i := range grant.full {
			grant.full[i] |= wildcard.full[i]
		}
		if grant.flags(namespaceCount)&rbacCoverageNames != 0 {
			return true, nil
		}
	}
	return false, nil
}

func (p *rbacProjection) urlWindow(ctx context.Context, view rbacProjectionView, rules []*rbacv1.PolicyRule) ([]rbacPermissionTarget, int, int, error) {
	var matches map[string]struct{}
	if view.filters == rbacFilterAll || view.filters&rbacFilterGranted != 0 {
		matches = make(map[string]struct{})
		for _, rule := range rules {
			if err := ctx.Err(); err != nil {
				return nil, 0, 0, err
			}
			for _, url := range rule.NonResourceURLs {
				if err := p.attempt(1, len(url)); err != nil {
					return nil, 0, 0, err
				}
				if url == "" {
					return nil, 0, 0, invalidRBACRoleRead()
				}
				if view.search == "" || strings.Contains(strings.ToLower(url), view.search) {
					matches[url] = struct{}{}
				}
			}
		}
	}
	count := len(matches)
	if !view.urls || view.summary {
		return nil, count, 0, nil
	}
	if view.start != 0 && view.start >= count {
		return nil, 0, 0, expiredRBACWindow()
	}
	sorted := slices.Sorted(maps.Keys(matches))
	end := min(view.start+view.pageSize, count)
	keys := make([]rbacPermissionTarget, 0, end-view.start)
	for _, url := range sorted[view.start:end] {
		keys = append(keys, rbacPermissionTarget{url: url})
	}
	if end == count {
		end = 0
	}
	return keys, count, end, ctx.Err()
}

func (p *rbacProjection) windowURLGrants(ctx context.Context, rules []rbacPreparedRule, keys []rbacPermissionTarget) (map[rbacPermissionTarget]rbacVerbGrants, error) {
	exact := make(map[string]struct{}, len(keys))
	paths := make([]string, 0, len(keys))
	for _, key := range keys {
		exact[key.url] = struct{}{}
		paths = append(paths, strings.TrimRight(key.url, "*"))
	}
	slices.Sort(paths)
	grants := make(map[rbacPermissionTarget]rbacVerbGrants, len(keys))
	for i := range rules {
		rule := &rules[i]
		for _, url := range rule.urls {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if err := p.attempt(1, len(url)); err != nil {
				return nil, err
			}
			_, relevant := exact[url]
			if !relevant && strings.HasSuffix(url, "*") {
				prefix := strings.TrimRight(url, "*")
				index, _ := slices.BinarySearch(paths, prefix)
				relevant = index < len(paths) && strings.HasPrefix(paths[index], prefix)
			}
			if relevant {
				if err := p.addTarget(ctx, grants, rbacPermissionTarget{url: url}, rule.terms); err != nil {
					return nil, err
				}
			}
		}
	}
	return grants, nil
}
