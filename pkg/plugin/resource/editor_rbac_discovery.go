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
	rbacMaxCollapsedGroups     = 1024
	rbacMaxCollapsedGroupBytes = 64 << 10
)

var rbacResourceVerbs = [...]string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"}

type rbacVerbDiscovery struct {
	Advertised []string
	Complete   bool
}

type rbacDiscoveredTarget struct {
	key        rbacPermissionTarget
	all, ns    rbacVerbDiscovery
	namespaced bool
}

// Published with the existing immutable native catalog snapshot. Each entry is
// one request target, independent of served versions or returned object kinds.
type rbacTargetCatalog struct {
	revision                         string
	incomplete                       bool
	targets                          []rbacDiscoveredTarget
	namespaced                       []int
	groups, namespacedGroups         []string
	extraVerbs, namespacedExtraVerbs rbacAdvertisedAxis
	groupExtras                      map[string]rbacScopedAxes
}

type rbacAdvertisedAxis struct {
	verbs []string // Sorted, distinct, and excludes standard verbs.
	size  rbacSize
}

type rbacScopedAxes struct{ all, namespaced rbacAdvertisedAxis }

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
		ns := entry.ns.freeze(complete)
		all := ns
		if entry.hasCluster {
			entry.cluster.include(entry.ns)
			all = entry.cluster.freeze(complete)
		}
		index.targets = append(index.targets, rbacDiscoveredTarget{key, all, ns, entry.hasNS})
	}
	slices.SortFunc(index.targets, func(a, b rbacDiscoveredTarget) int { return compareRBACTargets(a.key, b.key) })

	// Fingerprint the actual paging and applicability contract, including
	// subresources omitted from the public resource catalog.
	hash := sha256.New()
	encode := json.NewEncoder(hash)
	if err := encode.Encode(index.incomplete); err != nil {
		return rbacTargetCatalog{}, err
	}
	extra, namespacedExtra := make(map[string]struct{}), make(map[string]struct{})
	groupExtra, groupNSExtra := make(map[string]struct{}), make(map[string]struct{})
	var group string
	storeGroup := func() {
		if len(groupExtra) != 0 || len(groupNSExtra) != 0 {
			if index.groupExtras == nil {
				index.groupExtras = make(map[string]rbacScopedAxes)
			}
			index.groupExtras[group] = rbacScopedAxes{newRBACAdvertisedAxis(groupExtra), newRBACAdvertisedAxis(groupNSExtra)}
			clear(groupExtra)
			clear(groupNSExtra)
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
		index.groups = appendRBACGroup(index.groups, entry.key.group)
		addRBACDiscoveredExtras(entry.all.Advertised, extra, groupExtra)
		if entry.namespaced {
			index.namespaced = append(index.namespaced, i)
			index.namespacedGroups = appendRBACGroup(index.namespacedGroups, entry.key.group)
			addRBACDiscoveredExtras(entry.ns.Advertised, namespacedExtra, groupNSExtra)
		}
		if err := encode.Encode(struct {
			Group, Resource string
			All, Namespaced rbacVerbDiscovery
			HasNamespace    bool
		}{entry.key.group, entry.key.resource, entry.all, entry.ns, entry.namespaced}); err != nil {
			return rbacTargetCatalog{}, err
		}
	}
	storeGroup()
	index.extraVerbs = newRBACAdvertisedAxis(extra)
	index.namespacedExtraVerbs = newRBACAdvertisedAxis(namespacedExtra)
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

func (c *rbacTargetCatalog) advertisedExtras(namespaced bool, group *string) rbacAdvertisedAxis {
	if group != nil {
		axes := c.groupExtras[*group]
		if namespaced {
			return axes.namespaced
		}
		return axes.all
	}
	if namespaced {
		return c.namespacedExtraVerbs
	}
	return c.extraVerbs
}

func (c *rbacTargetCatalog) lookup(key rbacPermissionTarget, namespaced bool) (rbacVerbDiscovery, bool) {
	i, found := slices.BinarySearchFunc(c.targets, key, func(entry rbacDiscoveredTarget, target rbacPermissionTarget) int {
		return compareRBACTargets(entry.key, target)
	})
	if !found {
		return rbacVerbDiscovery{}, false
	}
	entry := &c.targets[i]
	if namespaced {
		return entry.ns, entry.namespaced
	}
	return entry.all, true
}

func (c *rbacTargetCatalog) count(namespaced bool) int {
	if namespaced {
		return len(c.namespaced)
	}
	return len(c.targets)
}

func (c *rbacTargetCatalog) at(index int, namespaced bool) *rbacDiscoveredTarget {
	if namespaced {
		index = c.namespaced[index]
	}
	return &c.targets[index]
}

type rbacRowFilter string

const (
	rbacFilterAll       rbacRowFilter = "all"
	rbacFilterGranted   rbacRowFilter = "granted"
	rbacFilterLimited   rbacRowFilter = "limited"
	rbacFilterUngranted rbacRowFilter = "ungranted"
	rbacFilterAvailable rbacRowFilter = "available"
)

type rbacPermissionsParams struct {
	version, cursor, search string
	all, urls, summary      bool
	group                   *string
	filter                  rbacRowFilter
	collapsed               []string
	pageSize                int
}

func parseRBACPermissionsParams(input resourcev2.Value) (rbacPermissionsParams, error) {
	if input.Kind != "map" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require an input object")
	}
	version := input.Map["resourceVersion"]
	if version.Kind != "string" || version.String == "" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require the resourceVersion of the Role or ClusterRole record")
	}
	params := rbacPermissionsParams{version: version.String, pageSize: rbacPermissionsDefaultPage, filter: rbacFilterAll}
	if mode, ok := input.Map["mode"]; ok {
		if mode.Kind != "string" || mode.String != "declared" && mode.String != "all" {
			return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Permissions mode must be declared or all")
		}
		params.all = mode.String == "all"
	}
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
			params.cursor = value.String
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
			group := value.String
			params.group = &group
		case "filter":
			switch rbacRowFilter(value.String) {
			case rbacFilterAll, rbacFilterGranted, rbacFilterLimited, rbacFilterUngranted, rbacFilterAvailable:
				if value.Kind == "string" {
					params.filter = rbacRowFilter(value.String)
					continue
				}
			}
			return rbacPermissionsParams{}, invalidRBACWindow()
		case "summary":
			if value.Kind != "bool" {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			params.summary = value.Bool
		case "collapsedGroups":
			if value.Kind != "list" || len(value.List) > rbacMaxCollapsedGroups {
				return rbacPermissionsParams{}, invalidRBACWindow()
			}
			names := make([]string, 0, len(value.List))
			size := 0
			for _, item := range value.List {
				size += len(item.String)
				if item.Kind != "string" || size > rbacMaxCollapsedGroupBytes {
					return rbacPermissionsParams{}, invalidRBACWindow()
				}
				names = append(names, item.String)
			}
			params.collapsed = sortedRBACSet(names)
		default:
			return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Unknown permissions input property")
		}
	}
	if params.summary && params.cursor != "" {
		return rbacPermissionsParams{}, invalidRBACWindow()
	}
	return params, nil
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
	namespaced bool
	binding    [sha256.Size]byte
	start      int
}

func rbacView(catalog *rbacTargetCatalog, request resourcev2.ActionRequest, params rbacPermissionsParams, namespace string) (rbacProjectionView, error) {
	view := rbacProjectionView{rbacPermissionsParams: params, catalog: catalog, namespaced: namespace != ""}
	if params.summary {
		return view, nil
	}
	ref := request.Reference
	var keyBuffer [512]byte
	key := keyBuffer[:0]
	for _, value := range [...]string{
		request.Action, request.Route.Connection, ref.Address.Provider, ref.Address.Authority, ref.Address.Type,
		namespace, ref.Address.ID, *ref.Incarnation, params.version, catalog.revision,
		strconv.FormatBool(params.all), strconv.FormatBool(params.urls), params.search, string(params.filter),
	} {
		key = append(binary.AppendUvarint(key, uint64(len(value))), value...)
	}
	if params.group == nil {
		key = append(key, 0)
	} else {
		key = append(key, 1)
		key = append(binary.AppendUvarint(key, uint64(len(*params.group))), *params.group...)
	}
	// Collapse changes what the raw continuation skips, not what it identifies.
	view.binding = sha256.Sum256(key)
	var cursor [sha256.Size + 8]byte
	if params.cursor != "" {
		if len(params.cursor) != base64.RawURLEncoding.EncodedLen(len(cursor)) {
			return rbacProjectionView{}, resourcev2.NewError("INVALID_REQUEST", "Malformed permissions cursor")
		}
		n, err := base64.RawURLEncoding.Decode(cursor[:], []byte(params.cursor))
		if err != nil || n != len(cursor) {
			return rbacProjectionView{}, resourcev2.NewError("INVALID_REQUEST", "Malformed permissions cursor")
		}
		offset := binary.BigEndian.Uint64(cursor[sha256.Size:])
		view.start = int(offset)
		if !slices.Equal(cursor[:sha256.Size], view.binding[:]) || view.start <= 0 || uint64(view.start) != offset {
			return rbacProjectionView{}, expiredRBACWindow()
		}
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
