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
		if view.scoped && key.group != rbacv1.APIGroupAll && !strings.Contains(key.resource, "*") {
			if _, inScope := view.catalog.lookup(key, view.scope); !inScope {
				if _, known := view.catalog.lookup(key, rbacTargetsAll); known {
					return nil
				}
			}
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
		groups := rule.groups
		if view.group != nil {
			index, found := slices.BinarySearch(groups, *view.group)
			if !found {
				continue
			}
			groups = groups[index : index+1]
		}
		for _, group := range groups {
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

func hasRBACDeclaredGroup(rules []rbacPreparedRule, group *string) bool {
	if group == nil {
		return len(rules) != 0
	}
	for _, rule := range rules {
		if _, found := slices.BinarySearch(rule.groups, *group); found {
			return true
		}
	}
	return false
}

// A rule declares every group/resource pair, but membership in the group
// directory factors into group text and resource text/prefix checks. Never
// expand that product just to show headers or an exact-group picker.
func (p *rbacProjection) declaredGroupDirectory(ctx context.Context, rules []*rbacv1.PolicyRule, search string) ([]string, error) {
	groups := make(map[string]struct{})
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
			groups[group] = struct{}{}
		}
	}
	return slices.Sorted(maps.Keys(groups)), ctx.Err()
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

func (s rbacResourceSource) bounds(group *string) (start, end int) {
	end = s.len()
	if group != nil {
		start = sort.Search(end, func(i int) bool { return s.at(i).group >= *group })
		end = s.afterGroup(start, end, *group)
	}
	return start, end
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
	start, end := source.bounds(view.group)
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
	var flags map[rbacScopedVerb]uint8
	if view.filter == rbacFilterLimited {
		flags = make(map[rbacScopedVerb]uint8)
	}
	for i := start; i < end; {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		key := source.at(i)
		if err := p.attempt(1, key.textBytes()); err != nil {
			return nil, 0, err
		}
		i++
		if !rbacTargetMatchesText(key, view.search) {
			continue
		}
		var matches bool
		switch view.filter {
		case rbacFilterAvailable:
			known, found := view.catalog.lookup(key, view.scope)
			matches = found && len(known.Advertised) != 0
		case rbacFilterGranted, rbacFilterLimited, rbacFilterUngranted:
			var err error
			matches, err = p.matchesGrantFilter(ctx, key, rules, view, flags)
			if err != nil {
				return nil, 0, err
			}
		default:
			matches = true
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

type rbacScopedVerb struct{ namespace, verb string }

// Evaluate row predicates with the same covering targets and name applicability
// as the cells, without allocating or unioning name sets for off-window rows.
func (p *rbacProjection) matchesGrantFilter(ctx context.Context, key rbacPermissionTarget, rules []rbacPreparedRule, view rbacProjectionView, flags map[rbacScopedVerb]uint8) (bool, error) {
	const limited, full = uint8(1), uint8(2)
	var buffer [6]rbacPermissionTarget
	candidates := rbacResourceCandidates(buffer[:0], key)
	clear(flags)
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
		for _, verb := range rule.terms.verbs {
			grant := rbacNameGrant(verb, key.resource, len(names), empty)
			if grant == rbacNoGrant {
				continue
			}
			if view.filter != rbacFilterLimited {
				return view.filter == rbacFilterGranted, nil
			}
			flag := limited
			if grant == rbacFullGrant {
				flag = full
			}
			if !view.across {
				if flag == full && verb == rbacv1.VerbAll {
					return false, nil
				}
				flags[rbacScopedVerb{verb: verb}] |= flag
				continue
			}
			namespaces := p.evidence.roles[rule.terms.origin-1].namespaces
			if err := p.attempt(len(namespaces), 0); err != nil {
				return false, err
			}
			for _, namespace := range namespaces {
				flags[rbacScopedVerb{namespace, verb}] |= flag
			}
		}
	}
	if view.filter != rbacFilterLimited {
		return view.filter == rbacFilterUngranted, nil
	}
	if flags[rbacScopedVerb{verb: rbacv1.VerbAll}]&full != 0 {
		return false, nil // A global wildcard dominates every local grant.
	}
	for scope, flag := range flags {
		if flag == limited && flags[rbacScopedVerb{verb: scope.verb}]&full == 0 &&
			flags[rbacScopedVerb{scope.namespace, rbacv1.VerbAll}]&full == 0 {
			return true, nil
		}
	}
	return false, nil
}

func (p *rbacProjection) urlWindow(ctx context.Context, view rbacProjectionView, rules []*rbacv1.PolicyRule) ([]rbacPermissionTarget, int, int, error) {
	var matches map[string]struct{}
	if view.filter == rbacFilterAll || view.filter == rbacFilterGranted {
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
