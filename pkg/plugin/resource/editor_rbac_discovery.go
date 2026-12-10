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
	extraVerbs, namespacedExtraVerbs rbacAdvertisedAxis
}

type rbacAdvertisedAxis struct {
	verbs []string // Sorted, distinct, and excludes standard verbs.
	size  rbacSize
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
	for i := range index.targets {
		if err := ctx.Err(); err != nil {
			return rbacTargetCatalog{}, err
		}
		entry := &index.targets[i]
		addRBACDiscoveredExtras(extra, entry.all.Advertised)
		if entry.namespaced {
			index.namespaced = append(index.namespaced, i)
			addRBACDiscoveredExtras(namespacedExtra, entry.ns.Advertised)
		}
		if err := encode.Encode(struct {
			Group, Resource string
			All, Namespaced rbacVerbDiscovery
			HasNamespace    bool
		}{entry.key.group, entry.key.resource, entry.all, entry.ns, entry.namespaced}); err != nil {
			return rbacTargetCatalog{}, err
		}
	}
	index.extraVerbs = newRBACAdvertisedAxis(extra)
	index.namespacedExtraVerbs = newRBACAdvertisedAxis(namespacedExtra)
	index.revision = hex.EncodeToString(hash.Sum(nil))
	return index, nil
}

func addRBACDiscoveredExtras(dst map[string]struct{}, advertised []string) {
	for _, verb := range advertised {
		// A wildcard column represents an explicit RBAC wildcard rule, not
		// an instruction to interpret discovery as an authorization grant.
		if verb != "*" && !slices.Contains(rbacResourceVerbs[:], verb) {
			dst[verb] = struct{}{}
		}
	}
}

func (c *rbacTargetCatalog) advertisedExtras(namespaced bool) rbacAdvertisedAxis {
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

func (c *rbacTargetCatalog) page(start, end int, namespaced bool) []rbacPermissionTarget {
	keys := make([]rbacPermissionTarget, end-start)
	for i := range keys {
		index := start + i
		if namespaced {
			index = c.namespaced[index]
		}
		keys[i] = c.targets[index].key
	}
	return keys
}

type rbacPermissionsParams struct {
	version, cursor string
	all             bool
	pageSize        int
}

func parseRBACPermissionsParams(input resourcev2.Value) (rbacPermissionsParams, error) {
	if input.Kind != "map" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require an input object")
	}
	version := input.Map["resourceVersion"]
	if version.Kind != "string" || version.String == "" {
		return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require the resourceVersion of the Role or ClusterRole record")
	}
	params := rbacPermissionsParams{version: version.String, pageSize: rbacPermissionsDefaultPage}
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
			if !params.all || err != nil || size == 0 || size > rbacPermissionsMaxPage {
				return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Only discovered targets are paged; pageSize must be between 1 and 128")
			}
			params.pageSize = int(size)
		case "cursor":
			if !params.all || value.Kind != "string" {
				return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "A permissions cursor is only valid for discovered targets")
			}
			params.cursor = value.String
		default:
			return rbacPermissionsParams{}, resourcev2.NewError("INVALID_REQUEST", "Unknown permissions input property")
		}
	}
	return params, nil
}

type rbacProjectionView struct {
	catalog    *rbacTargetCatalog
	namespaced bool
	targets    []rbacPermissionTarget // nil selects the Declared projection.
	nextCursor string
}

func rbacView(catalog *rbacTargetCatalog, request resourcev2.ActionRequest, params rbacPermissionsParams, namespace string) (rbacProjectionView, error) {
	view := rbacProjectionView{catalog: catalog, namespaced: namespace != ""}
	if !params.all {
		return view, nil
	}
	ref := request.Reference
	var keyBuffer [512]byte
	key := keyBuffer[:0]
	for _, value := range [...]string{
		request.Action, request.Route.Connection, ref.Address.Provider, ref.Address.Authority, ref.Address.Type,
		namespace, ref.Address.ID, *ref.Incarnation, params.version, catalog.revision,
	} {
		key = append(binary.AppendUvarint(key, uint64(len(value))), value...)
	}
	binding := sha256.Sum256(key)
	count := catalog.count(view.namespaced)
	start := 0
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
		if !slices.Equal(cursor[:sha256.Size], binding[:]) || offset == 0 || offset >= uint64(count) {
			return rbacProjectionView{}, resourcev2.NewError("RESET_REQUIRED", "Permissions cursor no longer matches this record and discovery snapshot")
		}
		start = int(offset)
	}
	end := min(start+params.pageSize, count)
	view.targets = catalog.page(start, end, view.namespaced)
	if end < count {
		copy(cursor[:], binding[:])
		binary.BigEndian.PutUint64(cursor[sha256.Size:], uint64(end))
		view.nextCursor = base64.RawURLEncoding.EncodeToString(cursor[:])
	}
	return view, nil
}
