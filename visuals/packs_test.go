// Package visuals_test checks the visual packs the plugin ships the way the host
// loads them (schema omniview.visuals/v1): a pack the host rejects, a glyph its
// rasterizer cannot draw, a rule that tests a fact the plugin never derives or a
// kind the UI lists without a type default would all fail silently at run time.
package visuals_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"image/png"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.yaml.in/yaml/v3"
)

// Host bounds for one pack (backend/pkg/derived in the host).
const (
	maxRules           = 8192
	maxTypes           = 4096
	maxAssets          = 1024
	maxAssetBytes      = 256 << 10
	maxAssetIDBytes    = 64
	maxRuleIDBytes     = 128
	maxSelectors       = 8
	maxSelectorValues  = 32
	maxBucketRules     = 1024
	maxUnanchoredRules = 16
	maxBrandPixels     = 64
	maxGraphTier       = 15
	minGraphFold       = 2
	maxGraphFold       = 50
	maxGraphChips      = 4
	maxGraphFacts      = 14
)

const (
	packSchema  = "omniview.visuals/v1"
	glyphBox    = "0 0 24 24"
	kindsPack   = "kubernetes-kinds.json"
	releaseType = "helm:releases"
	anyType     = "*"
)

var (
	idText   = regexp.MustCompile(`^[A-Za-z0-9._:/-]+$`)
	iconText = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	tones    = []string{"neutral", "orange", "green", "blue", "purple", "pink", "red", "teal"}
	// The facts the host derives for every observation.
	hostDerived = []string{"name", "type", "labels", "namespace"}
	partKinds   = []string{facts.CategoryContainer, facts.CategoryInitContainer, facts.CategoryEphemeralContainer}
	// The facts a part carries: what a rule of a part may test.
	partFacts = []string{facts.Image}
	// kindIdentity is how a UI kind definition names its group and resource.
	kindIdentity = regexp.MustCompile(`const identity = \{\s*group: '([^']*)',\s*version: '[^']*',\s*resource: '([^']*)'`)
)

type manifest struct {
	ID           string   `yaml:"id"`
	Capabilities []string `yaml:"capabilities"`
	Visuals      struct {
		Packs []string `yaml:"packs"`
	} `yaml:"visuals"`
}

type pack struct {
	Schema      string            `json:"schema"`
	ID          string            `json:"id"`
	Assets      []asset           `json:"assets"`
	Types       []typeStyle       `json:"types"`
	Connections []json.RawMessage `json:"connections"`
	Rules       []rule            `json:"rules"`
	Graph       *graphHints       `json:"graph,omitempty"`
	Provenance  json.RawMessage   `json:"provenance"`
}

type asset struct {
	ID   string `json:"id"`
	File string `json:"file"`
	Mode string `json:"mode"`
}

type target struct {
	Provider string `json:"provider"`
	Type     string `json:"type"`
}

type style struct {
	Icon     string `json:"icon,omitempty"`
	Asset    string `json:"asset,omitempty"`
	Tone     string `json:"tone,omitempty"`
	Identity string `json:"identity,omitempty"`
}

type typeStyle struct {
	Target target `json:"target"`
	Style  style  `json:"style"`
}

type graphHints struct {
	Types []graphTypeHint `json:"types"`
}

type graphTypeHint struct {
	Target target `json:"target"`
	Tier   *int   `json:"tier,omitempty"`
	Fold   *struct {
		AtLeast int `json:"atLeast"`
	} `json:"fold,omitempty"`
	Chips []struct {
		Fact           string   `json:"fact"`
		AttentionAbove *float64 `json:"attentionAbove,omitempty"`
	} `json:"chips,omitempty"`
}

type selector struct {
	Field  string            `json:"field"`
	Key    string            `json:"key,omitempty"`
	Op     string            `json:"op"`
	Value  json.RawMessage   `json:"value,omitempty"`
	Values []json.RawMessage `json:"values,omitempty"`
}

type rule struct {
	ID        string     `json:"id"`
	Target    target     `json:"target"`
	Part      string     `json:"part,omitempty"`
	When      []selector `json:"when,omitempty"`
	Style     style      `json:"style"`
	Propagate *bool      `json:"propagate,omitempty"`
	Order     int64      `json:"order,omitempty"`
}

type loaded struct {
	file string
	pack pack
}

func readManifest(t *testing.T) manifest {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "plugin.yaml"))
	require.NoError(t, err)
	var m manifest
	require.NoError(t, yaml.Unmarshal(data, &m))
	return m
}

// loadPacks decodes every pack plugin.yaml declares, rejecting unknown members as the host does.
func loadPacks(t *testing.T) []loaded {
	t.Helper()
	m := readManifest(t)
	var packs []loaded
	for _, declared := range m.Visuals.Packs {
		file, found := strings.CutPrefix(declared, "visuals/")
		require.True(t, found, "pack %s lives in visuals/", declared)
		data, err := os.ReadFile(file)
		require.NoError(t, err)
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.DisallowUnknownFields()
		var p pack
		require.NoError(t, decoder.Decode(&p), "pack %s", file)
		_, err = decoder.Token()
		require.ErrorIs(t, err, io.EOF, "pack %s has trailing data", file)
		packs = append(packs, loaded{file: file, pack: p})
	}
	return packs
}

func TestManifestDeclaresEveryPack(t *testing.T) {
	m := readManifest(t)
	require.Contains(t, m.Capabilities, "visuals")
	files, err := filepath.Glob("*.json")
	require.NoError(t, err)
	var declared []string
	for _, pack := range m.Visuals.Packs {
		declared = append(declared, strings.TrimPrefix(pack, "visuals/"))
	}
	sort.Strings(files)
	sort.Strings(declared)
	require.Equal(t, files, declared, "plugin.yaml visuals.packs lists exactly the pack files in visuals/")
}

func TestPacksLoad(t *testing.T) {
	plugin := readManifest(t).ID
	// Graph declarations and chips per type share a budget across the plugin's packs.
	graphTypes := 0
	chipsByType := map[string]int{}
	for _, l := range loadPacks(t) {
		p := l.pack
		t.Run(l.file, func(t *testing.T) {
			require.Equal(t, packSchema, p.Schema)
			require.True(t, strings.HasPrefix(p.ID, plugin+"/") && idText.MatchString(p.ID) && len(p.ID) <= 128,
				"pack id %q is %q followed by a name", p.ID, plugin+"/")
			require.LessOrEqual(t, len(p.Assets), maxAssets)
			require.LessOrEqual(t, len(p.Types), maxTypes)
			require.LessOrEqual(t, len(p.Rules), maxRules)
			require.Empty(t, p.Connections)

			assets := checkAssets(t, p.Assets)
			used := map[string]bool{}
			seenTypes := map[string]bool{}
			for _, entry := range p.Types {
				require.True(t, validTypePattern(entry.Target.Type), "type target %q", entry.Target.Type)
				require.Equal(t, pluginid.ResourceProvider, entry.Target.Provider, "type target %q", entry.Target.Type)
				require.False(t, seenTypes[entry.Target.Type], "type %q has two defaults", entry.Target.Type)
				seenTypes[entry.Target.Type] = true
				checkStyle(t, entry.Target.Type, entry.Style, assets, used)
			}
			checkRules(t, p, assets, used)
			if p.Graph != nil {
				graphTypes += len(p.Graph.Types)
				require.LessOrEqual(t, graphTypes, maxTypes)
				checkGraph(t, p.Graph, seenTypes, chipsByType)
			}
			for id := range assets {
				require.True(t, used[id], "asset %q is declared but no style uses it", id)
			}
		})
	}
}

func checkAssets(t *testing.T, assets []asset) map[string]string {
	t.Helper()
	modes := map[string]string{}
	for _, a := range assets {
		require.True(t, a.ID != "" && len(a.ID) <= maxAssetIDBytes && idText.MatchString(a.ID), "asset id %q", a.ID)
		_, duplicate := modes[a.ID]
		require.False(t, duplicate, "asset %q is declared twice", a.ID)
		modes[a.ID] = a.Mode
		require.True(t, fs.ValidPath(a.File) && path.Clean(a.File) == a.File, "asset %q file %q stays inside visuals/", a.ID, a.File)
		data, err := os.ReadFile(filepath.FromSlash(a.File))
		require.NoError(t, err, "asset %q", a.ID)
		require.LessOrEqual(t, len(data), maxAssetBytes, "asset %q", a.ID)
		switch path.Ext(a.File) {
		case ".svg":
			require.Equal(t, "mask", a.Mode, "glyph %q is a monochrome mask", a.ID)
			checkGlyph(t, a.File, data)
		case ".png":
			require.Equal(t, "image", a.Mode, "brand image %q is full color", a.ID)
			config, err := png.DecodeConfig(bytes.NewReader(data))
			require.NoError(t, err, "asset %q", a.ID)
			require.True(t, config.Width <= maxBrandPixels && config.Height <= maxBrandPixels,
				"brand image %q is %dx%d; the host keeps images up to %d px unscaled", a.ID, config.Width, config.Height, maxBrandPixels)
		default:
			t.Fatalf("asset %q file %q is not .svg or .png", a.ID, a.File)
		}
	}
	return modes
}

// checkGlyph holds a glyph to what the host rasterizer draws: one 24-unit box and
// filled black paths, nothing it would drop (dashes, styles, transforms, references).
func checkGlyph(t *testing.T, file string, data []byte) {
	t.Helper()
	var root struct {
		XMLName xml.Name
		Attrs   []xml.Attr `xml:",any,attr"`
		Paths   []struct {
			XMLName xml.Name
			Attrs   []xml.Attr `xml:",any,attr"`
			Inner   string     `xml:",innerxml"`
		} `xml:",any"`
		Text string `xml:",chardata"`
	}
	require.NoError(t, xml.Unmarshal(data, &root), file)
	require.Equal(t, "svg", root.XMLName.Local, file)
	require.Equal(t, "http://www.w3.org/2000/svg", root.XMLName.Space, file)
	attrs := map[string]string{}
	for _, a := range root.Attrs {
		attrs[a.Name.Local] = a.Value
	}
	require.Equal(t, map[string]string{"xmlns": "http://www.w3.org/2000/svg", "width": "24", "height": "24", "viewBox": glyphBox}, attrs, file)
	require.Empty(t, strings.TrimSpace(root.Text), file)
	require.NotEmpty(t, root.Paths, file)
	for _, p := range root.Paths {
		require.Equal(t, "path", p.XMLName.Local, "%s holds only paths", file)
		require.Empty(t, p.Inner, file)
		pathAttrs := map[string]string{}
		for _, a := range p.Attrs {
			pathAttrs[a.Name.Local] = a.Value
		}
		require.NotEmpty(t, pathAttrs["d"], file)
		require.Equal(t, "#000", pathAttrs["fill"], file)
		delete(pathAttrs, "d")
		delete(pathAttrs, "fill")
		if rule, ok := pathAttrs["fill-rule"]; ok {
			require.Contains(t, []string{"evenodd", "nonzero"}, rule, file)
			delete(pathAttrs, "fill-rule")
		}
		require.Empty(t, pathAttrs, "%s: a glyph path has d, fill and fill-rule only", file)
	}
}

func checkStyle(t *testing.T, where string, s style, assets map[string]string, used map[string]bool) {
	t.Helper()
	require.True(t, s.Icon != "" || s.Asset != "" || s.Tone != "" || s.Identity != "", "%s: the style sets nothing", where)
	if s.Icon != "" {
		require.True(t, iconText.MatchString(s.Icon), "%s: icon %q", where, s.Icon)
	}
	if s.Asset != "" {
		_, declared := assets[s.Asset]
		require.True(t, declared, "%s: asset %q is not declared by the pack", where, s.Asset)
		used[s.Asset] = true
	}
	if s.Tone != "" {
		require.Contains(t, tones, s.Tone, where)
	}
	require.LessOrEqual(t, len(s.Identity), 256, where)
}

// A chip reads a recorded fact of the object, not a live-only fact or one of
// its container parts. A threshold needs a number even when the threshold is zero.
func checkGraph(t *testing.T, graph *graphHints, defaults map[string]bool, chipsByType map[string]int) {
	t.Helper()
	chipFacts := map[string]bool{}
	for _, hint := range graph.Types {
		typ := hint.Target.Type
		require.Equal(t, pluginid.ResourceProvider, hint.Target.Provider, typ)
		require.True(t, defaults[typ], "%s: graph target has no type default", typ)
		require.True(t, hint.Tier != nil || hint.Fold != nil || len(hint.Chips) > 0, "%s: empty graph hint", typ)
		if hint.Tier != nil {
			require.GreaterOrEqual(t, *hint.Tier, 0, typ)
			require.LessOrEqual(t, *hint.Tier, maxGraphTier, typ)
		}
		if hint.Fold != nil {
			require.GreaterOrEqual(t, hint.Fold.AtLeast, minGraphFold, typ)
			require.LessOrEqual(t, hint.Fold.AtLeast, maxGraphFold, typ)
		}
		if len(hint.Chips) == 0 {
			continue
		}
		chipsByType[typ] += len(hint.Chips)
		require.LessOrEqual(t, chipsByType[typ], maxGraphChips, typ)
		group, name := splitType(t, typ)
		descriptor := resource.ResourceType{Facts: facts.Fields(group, name), History: facts.History(group, name)}
		for _, chip := range hint.Chips {
			chipFacts[chip.Fact] = true
			require.NotContains(t, partFacts, chip.Fact, "%s: %s belongs to a part", typ, chip.Fact)
			require.NotEqual(t, resource.FactTrackNone, descriptor.FactTracking(chip.Fact), "%s: %s is not recorded", typ, chip.Fact)
			if chip.AttentionAbove != nil {
				require.True(t, slices.ContainsFunc(descriptor.Facts, func(field resource.FactField) bool {
					return field.Name == chip.Fact && field.Kind == resource.FactKindNumber
				}), "%s: %s is not a number", typ, chip.Fact)
			}
		}
	}
	require.LessOrEqual(t, len(chipFacts), maxGraphFacts)
}

func checkRules(t *testing.T, p pack, assets map[string]string, used map[string]bool) {
	t.Helper()
	ids := map[string]bool{}
	bucketRules := map[string]int{}
	bucketUnanchored := map[string]int{}
	for _, r := range p.Rules {
		full := p.ID + "/" + r.ID
		require.True(t, r.ID != "" && idText.MatchString(r.ID) && len(full) <= maxRuleIDBytes, "rule id %q", r.ID)
		require.False(t, ids[r.ID], "rule id %q is declared twice", r.ID)
		ids[r.ID] = true
		require.Equal(t, pluginid.ResourceProvider, r.Target.Provider, r.ID)
		require.True(t, validTypePattern(r.Target.Type), "%s: type target %q", r.ID, r.Target.Type)
		if r.Part != "" {
			require.Contains(t, partKinds, r.Part, r.ID)
			require.Equal(t, anyType, r.Target.Type, "%s: the containers of a Pod and of the workloads that make Pods are parts, so a rule of a part is for every type", r.ID)
			require.Nil(t, r.Propagate, "%s: parts do not propagate", r.ID)
			for _, s := range r.When {
				require.Contains(t, partFacts, s.Field, "%s: a part carries %v and not %s: the rule would never match", r.ID, partFacts, s.Field)
			}
		}
		require.LessOrEqual(t, len(r.When), maxSelectors, r.ID)
		declared := factsOf(t, r.Target.Type)
		anchored := false
		for _, s := range r.When {
			require.Contains(t, declared, s.Field, "%s: %s tests a fact the plugin does not derive for %s", r.ID, s.Field, r.Target.Type)
			switch s.Op {
			case "present":
				require.True(t, s.Value == nil && s.Values == nil, "%s: present takes no value", r.ID)
			case "eq":
				require.True(t, s.Value != nil && s.Values == nil, "%s: eq takes one value", r.ID)
				scalarKind(t, s.Value)
				anchored = true
			case "in":
				require.True(t, s.Value == nil && len(s.Values) > 0 && len(s.Values) <= maxSelectorValues, "%s: in takes 1 to %d values", r.ID, maxSelectorValues)
				seen := map[string]bool{}
				for _, v := range s.Values {
					require.False(t, seen[string(v)], "%s: %s repeats a value", r.ID, v)
					seen[string(v)] = true
					require.Equal(t, scalarKind(t, s.Values[0]), scalarKind(t, v), "%s: the values of in have one type", r.ID)
				}
				anchored = true
			default:
				t.Fatalf("%s: operation %q is not eq, in or present", r.ID, s.Op)
			}
		}
		bucket := r.Target.Type + "#" + r.Part
		bucketRules[bucket]++
		require.LessOrEqual(t, bucketRules[bucket], maxBucketRules, "too many rules for %s", bucket)
		if !anchored {
			bucketUnanchored[bucket]++
			require.LessOrEqual(t, bucketUnanchored[bucket], maxUnanchoredRules, "too many rules without eq or in for %s", bucket)
		}
		checkStyle(t, r.ID, r.Style, assets, used)
	}
}

// scalarKind is the JSON type of a selector value: string, number or boolean.
func scalarKind(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var value any
	require.NoError(t, json.Unmarshal(raw, &value))
	switch value.(type) {
	case string:
		return "string"
	case float64:
		return "number"
	case bool:
		return "boolean"
	}
	t.Fatalf("selector value %s is not a string, number or boolean", raw)
	return ""
}

// factsOf lists the facts a rule may test on a target: what the host derives for
// every observation and what the plugin's extractor declares for the type.
func factsOf(t *testing.T, pattern string) []string {
	t.Helper()
	names := slices.Clone(hostDerived)
	add := func(fields []resource.FactField) {
		for _, f := range fields {
			names = append(names, f.Name)
		}
	}
	switch pattern {
	case releaseType:
		add(facts.ReleaseFields())
	case anyType:
		for _, kind := range uiKinds(t) {
			add(facts.Fields(splitType(t, kind)))
		}
	default:
		group, resourceName := splitType(t, pattern)
		add(facts.Fields(group, strings.TrimSuffix(resourceName, "*")))
	}
	slices.Sort(names)
	return slices.Compact(names)
}

func splitType(t *testing.T, kind string) (string, string) {
	t.Helper()
	rest, ok := strings.CutPrefix(kind, "k8s:")
	require.True(t, ok, "%q is a Kubernetes type", kind)
	group, resource, ok := strings.Cut(rest, "/")
	require.True(t, ok, "%q is k8s:<group>/<resource>", kind)
	return group, resource
}

// uiKinds lists the types of the kinds the UI ships a definition for.
func uiKinds(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("..", "ui", "src", "kinds", "*", "definition.ts"))
	require.NoError(t, err)
	require.NotEmpty(t, files)
	var kinds []string
	for _, file := range files {
		source, err := os.ReadFile(file)
		require.NoError(t, err)
		match := kindIdentity.FindSubmatch(source)
		require.NotNil(t, match, "%s declares its identity as the others do", file)
		kinds = append(kinds, fmt.Sprintf("k8s:%s/%s", match[1], match[2]))
	}
	return kinds
}

// validTypePattern admits an exact type, a "<prefix>/*" glob or "*", as plugin.yaml exports do.
func validTypePattern(pattern string) bool {
	if pattern == anyType {
		return true
	}
	if prefix, glob := strings.CutSuffix(pattern, "/*"); glob {
		return prefix != "" && !strings.Contains(prefix, "*")
	}
	return pattern != "" && !strings.Contains(pattern, "*")
}

func TestKindsPackStylesEveryKind(t *testing.T) {
	var kinds *pack
	for _, l := range loadPacks(t) {
		if l.file == kindsPack {
			kinds = &l.pack
		}
	}
	require.NotNil(t, kinds)
	defaults := map[string]bool{}
	for _, entry := range kinds.Types {
		defaults[entry.Target.Type] = true
	}
	for _, kind := range uiKinds(t) {
		require.True(t, defaults[kind], "the UI lists %s; the kinds pack gives it no type default", kind)
	}
	for _, kind := range []string{releaseType, "helm:charts", "helm:repositories", anyType} {
		require.True(t, defaults[kind], "the kinds pack gives %s no type default", kind)
	}
}

func TestEveryArtworkFileIsShipped(t *testing.T) {
	referenced := map[string]bool{}
	for _, l := range loadPacks(t) {
		for _, a := range l.pack.Assets {
			referenced[a.File] = true
		}
	}
	for _, dir := range []string{"glyphs", "brands"} {
		entries, err := os.ReadDir(dir)
		require.NoError(t, err)
		for _, entry := range entries {
			file := dir + "/" + entry.Name()
			require.True(t, referenced[file], "%s is in visuals/ but no pack declares it", file)
		}
	}
}

// The recorded digests are the attribution trail of the brand images: a replaced
// image must come with its new source.
func TestBrandImagesMatchTheirProvenance(t *testing.T) {
	for _, l := range loadPacks(t) {
		var provenance struct {
			Assets map[string]struct {
				PNGSha256 string `json:"pngSha256"`
			} `json:"assets"`
		}
		if len(l.pack.Provenance) == 0 {
			continue
		}
		require.NoError(t, json.Unmarshal(l.pack.Provenance, &provenance), l.file)
		for _, a := range l.pack.Assets {
			if a.Mode != "image" || l.file == kindsPack {
				continue
			}
			recorded, ok := provenance.Assets[a.ID]
			require.True(t, ok, "%s: brand image %q has no provenance", l.file, a.ID)
			data, err := os.ReadFile(filepath.FromSlash(a.File))
			require.NoError(t, err)
			digest := sha256.Sum256(data)
			require.Equal(t, recorded.PNGSha256, hex.EncodeToString(digest[:]), "%s: %s", l.file, a.File)
		}
	}
}
