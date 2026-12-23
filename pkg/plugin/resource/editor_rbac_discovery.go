package resource

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

const (
	rbacPermissionsDefaultPage = 64
	rbacPermissionsMaxPage     = 128
	rbacPermissionsMaxVerbs    = 128
	rbacMaxSearchBytes         = 512
	rbacMaxGroupSelections     = 1024
	rbacMaxGroupSelectionBytes = 64 << 10
)

var rbacResourceVerbs = [...]string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"}

type rbacVerbDiscovery struct {
	Advertised []string
	Complete   bool
}

type rbacTargetScope uint8

const (
	rbacTargetsAll rbacTargetScope = iota
	rbacTargetsNamespace
	rbacTargetsCluster
)

type rbacDiscoveredTarget struct {
	key        rbacPermissionTarget
	verbs      [3]rbacVerbDiscovery
	namespaced bool
	clustered  bool
}

// Published with the existing immutable native catalog snapshot. Each entry is
// one request target, independent of served versions or returned object kinds.
type rbacTargetCatalog struct {
	revision    string
	incomplete  bool
	targets     []rbacDiscoveredTarget
	scopes      [3]rbacScopeIndex
	groupExtras map[string][3]rbacAdvertisedAxis
}

type rbacAdvertisedAxis struct {
	verbs []string // Sorted, distinct, and excludes standard verbs.
	size  rbacSize
}

type rbacScopeIndex struct {
	indices []int // All uses the target slice directly.
	groups  []string
	extras  rbacAdvertisedAxis
}

func newRBACAdvertisedAxis(extras map[string]struct{}) rbacAdvertisedAxis {
	verbs := slices.Sorted(maps.Keys(extras))
	return rbacAdvertisedAxis{verbs: verbs, size: rbacSize{nodes: len(verbs), bytes: rbacTextBytes(verbs)}}
}

type rbacDiscoveryVerbs struct {
	verbs   map[string]struct{}
	unknown bool
}

type rbacDiscoveryScopes struct {
	cluster, ns       rbacDiscoveryVerbs
	hasCluster, hasNS bool
}

func (s *rbacDiscoveryVerbs) observe(verbs metav1.Verbs, fresh bool) {
	if !fresh || verbs == nil {
		s.unknown = true
		return
	}
	if s.verbs == nil && len(verbs) != 0 {
		s.verbs = make(map[string]struct{}, len(verbs))
	}
	for _, verb := range verbs {
		if verb != "" {
			s.verbs[verb] = struct{}{}
		}
	}
}

func (s *rbacDiscoveryVerbs) include(other rbacDiscoveryVerbs) {
	if s.verbs == nil {
		s.verbs = other.verbs
	} else {
		maps.Copy(s.verbs, other.verbs)
	}
	s.unknown = s.unknown || other.unknown
}

func (s rbacDiscoveryVerbs) freeze(groupComplete bool) rbacVerbDiscovery {
	return rbacVerbDiscovery{Advertised: slices.Sorted(maps.Keys(s.verbs)), Complete: groupComplete && !s.unknown}
}

func buildRBACTargetCatalog(ctx context.Context, discovery nativeDiscovery, answered []*metav1.APIResourceList, unavailable []nativeUnavailable) (rbacTargetCatalog, error) {
	index := rbacTargetCatalog{incomplete: len(unavailable) != 0}
	stale := make(map[string]struct{}, len(unavailable))
	incompleteGroup := make(map[string]struct{}, len(unavailable))
	allGroupsKnown := true
	for _, entry := range unavailable {
		stale[entry.GroupVersion] = struct{}{}
		gv, err := schema.ParseGroupVersion(entry.GroupVersion)
		if err != nil {
			allGroupsKnown = false
		} else {
			incompleteGroup[gv.Group] = struct{}{}
		}
	}
	freshLists := make(map[string]*metav1.APIResourceList, len(answered))
	for _, list := range answered {
		if list != nil {
			freshLists[list.GroupVersion] = list
		}
	}
	union := make(map[rbacPermissionTarget]*rbacDiscoveryScopes)
	for _, list := range discovery.lists {
		if list == nil {
			continue
		}
		gv, err := schema.ParseGroupVersion(list.GroupVersion)
		if err != nil {
			return rbacTargetCatalog{}, err
		}
		fresh := list
		if answered != nil {
			fresh = freshLists[list.GroupVersion]
		}
		if _, down := stale[list.GroupVersion]; down {
			fresh = nil
		}
		// A merged built-in document can contain previously known resources
		// beyond those in the response; retain them without fresh verb claims.
		var freshNames map[string]struct{}
		if fresh != nil && fresh != list {
			freshNames = make(map[string]struct{}, len(fresh.APIResources))
			for _, api := range fresh.APIResources {
				freshNames[api.Name] = struct{}{}
			}
		}
		for i := range list.APIResources {
			if err := ctx.Err(); err != nil {
				return rbacTargetCatalog{}, err
			}
			api := &list.APIResources[i]
			if api.Name == "" || strings.Contains(api.Name, "*") || gv.Group == "*" {
				index.incomplete = true
				incompleteGroup[gv.Group] = struct{}{}
				continue
			}
			_, freshName := freshNames[api.Name]
			observed := fresh == list || freshName
			index.incomplete = index.incomplete || !observed || api.Verbs == nil
			key := rbacPermissionTarget{group: gv.Group, resource: api.Name}
			entry := union[key]
			if entry == nil {
				entry = &rbacDiscoveryScopes{}
				union[key] = entry
			}
			if api.Namespaced {
				entry.hasNS = true
				entry.ns.observe(api.Verbs, observed)
			} else {
				entry.hasCluster = true
				entry.cluster.observe(api.Verbs, observed)
			}
		}
	}
	index.targets = make([]rbacDiscoveredTarget, 0, len(union))
	for key, entry := range union {
		if err := ctx.Err(); err != nil {
			return rbacTargetCatalog{}, err
		}
		_, groupIncomplete := incompleteGroup[key.group]
		complete := allGroupsKnown && !groupIncomplete
		var ns, cluster, all rbacVerbDiscovery
		if entry.hasNS {
			ns = entry.ns.freeze(complete)
			all = ns
		}
		if entry.hasCluster {
			cluster = entry.cluster.freeze(complete)
			all = cluster
			if entry.hasNS {
				entry.cluster.include(entry.ns)
				all = entry.cluster.freeze(complete)
			}
		}
		index.targets = append(index.targets, rbacDiscoveredTarget{
			key: key, verbs: [3]rbacVerbDiscovery{all, ns, cluster}, namespaced: entry.hasNS, clustered: entry.hasCluster,
		})
	}
	slices.SortFunc(index.targets, func(a, b rbacDiscoveredTarget) int { return compareRBACTargets(a.key, b.key) })

	// Fingerprint the actual paging and applicability contract, including
	// subresources omitted from the public resource catalog.
	hash := sha256.New()
	encode := json.NewEncoder(hash)
	if err := encode.Encode(index.incomplete); err != nil {
		return rbacTargetCatalog{}, err
	}
	var extra, groupExtra [3]map[string]struct{}
	for scope := range extra {
		extra[scope], groupExtra[scope] = make(map[string]struct{}), make(map[string]struct{})
	}
	var group string
	storeGroup := func() {
		var axes [3]rbacAdvertisedAxis
		for scope := range axes {
			axes[scope] = newRBACAdvertisedAxis(groupExtra[scope])
			clear(groupExtra[scope])
		}
		if len(axes[rbacTargetsAll].verbs) != 0 {
			if index.groupExtras == nil {
				index.groupExtras = make(map[string][3]rbacAdvertisedAxis)
			}
			index.groupExtras[group] = axes
		}
	}
	for i := range index.targets {
		if err := ctx.Err(); err != nil {
			return rbacTargetCatalog{}, err
		}
		entry := &index.targets[i]
		if group != entry.key.group {
			storeGroup()
			group = entry.key.group
		}
		for scope, present := range [...]bool{true, entry.namespaced, entry.clustered} {
			if !present {
				continue
			}
			scoped := &index.scopes[scope]
			scoped.groups = appendRBACGroup(scoped.groups, entry.key.group)
			if scope != int(rbacTargetsAll) {
				scoped.indices = append(scoped.indices, i)
			}
			addRBACDiscoveredExtras(entry.verbs[scope].Advertised, extra[scope], groupExtra[scope])
		}
		if err := encode.Encode(struct {
			Group, Resource       string
			Verbs                 [3]rbacVerbDiscovery
			Namespaced, Clustered bool
		}{entry.key.group, entry.key.resource, entry.verbs, entry.namespaced, entry.clustered}); err != nil {
		}
	}
	storeGroup()
	for scope := range extra {
		index.scopes[scope].extras = newRBACAdvertisedAxis(extra[scope])
	}
	index.revision = hex.EncodeToString(hash.Sum(nil))
	return index, nil
}

func addRBACDiscoveredExtras(advertised []string, dst, group map[string]struct{}) {
	for _, verb := range advertised {
		// A wildcard column represents an explicit RBAC wildcard rule, not
		// an instruction to interpret discovery as an authorization grant.
		if verb != "*" && !slices.Contains(rbacResourceVerbs[:], verb) {
			dst[verb] = struct{}{}
			group[verb] = struct{}{}
		}
	}
}

func (c *rbacTargetCatalog) advertisedExtras(scope rbacTargetScope, groups []string, verbs map[string]struct{}) (rbacAdvertisedAxis, error) {
	switch len(groups) {
	case 0:
		return c.scopes[scope].extras, nil
	case 1:
		return c.groupExtras[groups[0]][scope], nil
	}
	// Merge selected discovery axes into the policy set without copying a cached axis.
	for _, group := range groups {
		axis := c.groupExtras[group][scope]
		if len(rbacResourceVerbs)+axis.size.nodes > rbacPermissionsMaxVerbs {
			return rbacAdvertisedAxis{}, oversizedRBACAxis()
		}
		for _, verb := range axis.verbs {
			verbs[verb] = struct{}{}
			if len(verbs) > rbacPermissionsMaxVerbs {
				return rbacAdvertisedAxis{}, oversizedRBACAxis()
			}
		}
	}
	return rbacAdvertisedAxis{}, nil
}

func (c *rbacTargetCatalog) lookup(key rbacPermissionTarget, scope rbacTargetScope) (rbacVerbDiscovery, bool) {
	i, found := slices.BinarySearchFunc(c.targets, key, func(entry rbacDiscoveredTarget, target rbacPermissionTarget) int {
		return compareRBACTargets(entry.key, target)
	})
	if !found {
		return rbacVerbDiscovery{}, false
	}
	entry := &c.targets[i]
	return entry.verbs[scope], scope == rbacTargetsAll || scope == rbacTargetsNamespace && entry.namespaced ||
		scope == rbacTargetsCluster && entry.clustered
}

func (c *rbacTargetCatalog) count(scope rbacTargetScope) int {
	if scope != rbacTargetsAll {
		return len(c.scopes[scope].indices)
	}
	return len(c.targets)
}

func (c *rbacTargetCatalog) at(index int, scope rbacTargetScope) *rbacDiscoveredTarget {
	if scope != rbacTargetsAll {
		index = c.scopes[scope].indices[index]
	}
	return &c.targets[index]
}

type rbacRowFilter uint8

const rbacFilterAll rbacRowFilter = 0

const (
	rbacFilterGranted rbacRowFilter = 1 << iota
	rbacFilterLimited
	rbacFilterUngranted
	rbacFilterAvailable
)

func parseRBACRowFilter(value resourcev2.Value) (rbacRowFilter, bool) {
	if value.Kind == "string" {
		switch value.String {
		case "all":
			return rbacFilterAll, true
		case "granted":
			return rbacFilterGranted, true
		case "limited":
			return rbacFilterLimited, true
		case "ungranted":
			return rbacFilterUngranted, true
		case "available":
			return rbacFilterAvailable, true
		}
	}
	return 0, false
}

type rbacPermissionsParams struct {
	version, search         string
	cursor                  [sha256.Size + 8]byte
	start                   int
	all, urls, summary      bool
	filters                 rbacRowFilter
	groups, collapsed       []string
	pageSize                int
}

func parseRBACPermissionsParams(input resourcev2.Value, subject string, extra func(string, resourcev2.Value) bool) (rbacPermissionsParams, error) {
	if input.Kind != "map" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Permissions require an input object")
	}
	version := input.Map["resourceVersion"]
	if version.Kind != "string" || version.String == "" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Permissions require the resourceVersion of the "+subject+" record")
	}
	params := rbacPermissionsParams{version: version.String, pageSize: rbacPermissionsDefaultPage}
	if mode, ok := input.Map["mode"]; ok {
		if mode.Kind != "string" || mode.String != "declared" && mode.String != "all" {
			return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Permissions mode must be declared or all")
		}
		params.all = mode.String == "all"
	}
	var group string
	var hasGroup, allStates bool
	for key, value := range input.Map {
		switch key {
		case "resourceVersion", "mode":
		case "pageSize":
			var size uint64
			var err error
			switch value.Kind {
			case "int64":
				size, err = strconv.ParseUint(value.Int, 10, 8)
			case "uint64":
				size, err = strconv.ParseUint(value.Uint, 10, 8)
			case "double":
				// Wails/JSON clients can send an integral number as a double.
				if n := value.Double; n >= 1 && n <= rbacPermissionsMaxPage && float64(uint64(n)) == n {
					size = uint64(n)
				}
			}
			if err != nil || size == 0 || size > rbacPermissionsMaxPage {
				return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Permissions pageSize must be between 1 and 128")
			}
			params.pageSize = int(size)
		case "cursor":
			if value.Kind != "string" {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			if value.String != "" {
				if len(value.String) != base64.RawURLEncoding.EncodedLen(len(params.cursor)) {
					return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Malformed permissions cursor")
				}
				n, err := base64.RawURLEncoding.Strict().Decode(params.cursor[:], []byte(value.String))
				if err != nil || n != len(params.cursor) {
					return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Malformed permissions cursor")
				}
				offset := binary.BigEndian.Uint64(params.cursor[sha256.Size:])
				params.start = int(offset)
				if params.start <= 0 || uint64(params.start) != offset {
					return rbacPermissionsParams{}, expiredRBACWindow()
				}
			}
		case "domain":
			if value.Kind != "string" || value.String != "resources" && value.String != "urls" {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			params.urls = value.String == "urls"
		case "search":
			if value.Kind != "string" || len(value.String) > rbacMaxSearchBytes {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			params.search = strings.ToLower(strings.TrimSpace(value.String))
		case "group":
			if value.Kind != "string" || len(value.String) > rbacMaxSearchBytes {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			group, hasGroup = value.String, true
		case "groups":
			var ok bool
			params.groups, ok = parseRBACStringList(value, rbacMaxGroupSelections, rbacMaxSearchBytes, rbacMaxGroupSelectionBytes)
			if !ok {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
		case "filter", "filters":
			values := value.List
			if key == "filter" {
				values = []resourcev2.Value{value}
			} else if value.Kind != "list" || len(values) > 5 {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			for _, item := range values {
				filter, ok := parseRBACRowFilter(item)
				if !ok {
					return rbacPermissionsParams{}, invalidRBACWindow()
				}
				allStates = allStates || filter == rbacFilterAll
				params.filters |= filter
			}
		case "summary":
			if value.Kind != "bool" {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			params.summary = value.Bool
		case "collapsedGroups":
			names, ok := parseRBACStringList(value, rbacMaxGroupSelections, rbacMaxGroupSelectionBytes, rbacMaxGroupSelectionBytes)
			if !ok {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			slices.Sort(names)
			params.collapsed = slices.Compact(names)
		default:
			if extra != nil && extra(key, value) {
				continue
			}
			return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Unknown permissions input property")
		}
	}
	if hasGroup {
		params.groups = append(params.groups, group)
	}
	slices.Sort(params.groups)
	params.groups = slices.Compact(params.groups)
	if allStates || params.filters&(rbacFilterGranted|rbacFilterUngranted) == rbacFilterGranted|rbacFilterUngranted {
		params.filters = rbacFilterAll
	} else if params.filters&rbacFilterGranted != 0 {
		params.filters &^= rbacFilterLimited
	}
	if params.summary && params.start != 0 {
		return rbacPermissionsParams{}, invalidRBACWindow()
	}
	return params, nil
}

func parseRBACStringList(value resourcev2.Value, maxItems, maxItemBytes, maxBytes int) ([]string, bool) {
	if value.Kind != "list" || len(value.List) > maxItems {
		return nil, false
	}
	if len(value.List) == 0 {
		return nil, true
	}
	items := make([]string, len(value.List))
	bytes := 0
	for i, item := range value.List {
		size := len(item.String)
		bytes += size
		if item.Kind != "string" || size > maxItemBytes || bytes > maxBytes {
			return nil, false
		}
		items[i] = item.String
	}
	return items, true
}

func invalidRBACWindow() error {
	return resourcev2.NewError("INVALID_REQUEST", "Invalid permissions window, domain, or filters")
}

func expiredRBACWindow() error {
	return resourcev2.NewError("RESET_REQUIRED", "Permissions cursor no longer matches this record, window, or discovery snapshot")
}

type rbacProjectionView struct {
	rbacPermissionsParams
	catalog    *rbacTargetCatalog
	scope      rbacTargetScope
	scoped     bool // Workload views separate request scopes, not just discovery evidence.
	binding    [sha256.Size]byte
}

func rbacView(catalog *rbacTargetCatalog, request resourcev2.ActionRequest, params rbacPermissionsParams, scope rbacTargetScope, namespace string, sources []string, evidence ...string) (rbacProjectionView, error) {
	view := rbacProjectionView{rbacPermissionsParams: params, catalog: catalog, scope: scope}
	if params.summary {
		return view, nil
	}
	ref := request.Reference
	var keyBuffer [512]byte
	key := keyBuffer[:0]
	for _, value := range [...]string{
		request.Action, request.Route.Connection, ref.Address.Provider, ref.Address.Authority, ref.Address.Type,
		namespace, ref.Address.ID, *ref.Incarnation, params.version, catalog.revision,
		strconv.FormatBool(params.all), strconv.FormatBool(params.urls), params.search,
	} {
		key = append(binary.AppendUvarint(key, uint64(len(value))), value...)
	}
	for _, value := range evidence {
		key = append(binary.AppendUvarint(key, uint64(len(value))), value...)
	}
	key = append(key, byte(params.filters))
	for _, values := range [...][]string{params.groups, sources} {
		key = binary.AppendUvarint(key, uint64(len(values)))
		for _, value := range values {
			key = append(binary.AppendUvarint(key, uint64(len(value))), value...)
		}
	}
	// Collapse changes what the raw continuation skips, not what it identifies.
	view.binding = sha256.Sum256(key)
	if params.start != 0 && !slices.Equal(params.cursor[:sha256.Size], view.binding[:]) {
		return rbacProjectionView{}, expiredRBACWindow()
	}
	return view, nil
}

func (v rbacProjectionView) cursorFor(offset int) string {
	if offset == 0 {
		return ""
	}
	var cursor [sha256.Size + 8]byte
	copy(cursor[:], v.binding[:])
	binary.BigEndian.PutUint64(cursor[sha256.Size:], uint64(offset))
	return base64.RawURLEncoding.EncodeToString(cursor[:])
}
