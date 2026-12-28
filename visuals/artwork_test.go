package visuals_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"image/png"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/visuals"
	"github.com/stretchr/testify/require"
)

const (
	// The host keeps brand images up to this size unscaled.
	maxBrandPixels = 64
	glyphBox       = "0 0 24 24"
	kindsPack      = "visuals/kubernetes-kinds.json"
	releaseType    = "helm:releases"
	anyType        = "*"
)

var (
	// The facts the host derives for every observation.
	hostDerived = []string{"name", "type", "labels", "namespace"}
	partKinds   = []string{facts.CategoryContainer, facts.CategoryInitContainer, facts.CategoryEphemeralContainer}
	// The facts a part carries: what a rule of a part may test.
	partFacts = []string{facts.Image}
	// kindIdentity is how a UI kind definition names its group and resource.
	kindIdentity = regexp.MustCompile(`const identity = \{\s*group: '([^']*)',\s*version: '[^']*',\s*resource: '([^']*)'`)
)

type loaded struct {
	file string
	pack visuals.Pack
}

// loadPacks reads every pack plugin.yaml declares, as the host does.
func loadPacks(t *testing.T) []loaded {
	t.Helper()
	meta := readManifest(t)
	var packs []loaded
	for _, file := range meta.Visuals.Packs {
		pack, err := visuals.ParsePack(meta.ID, bundle, file)
		require.NoError(t, err)
		packs = append(packs, loaded{file: file, pack: pack})
	}
	return packs
}

func TestPacksFitThePlugin(t *testing.T) {
	for _, l := range loadPacks(t) {
		p := l.pack
		t.Run(l.file, func(t *testing.T) {
			require.Empty(t, p.Connections)
			checkAssets(t, p.Assets)
			used := map[string]bool{}
			seenTypes := map[string]bool{}
			for _, entry := range p.Types {
				require.Equal(t, pluginid.ResourceProvider, entry.Target.Provider, "type target %q", entry.Target.Type)
				require.False(t, seenTypes[entry.Target.Type], "type %q has two defaults", entry.Target.Type)
				seenTypes[entry.Target.Type] = true
				used[entry.Style.Asset] = true
			}
			checkRules(t, p.Rules, used)
			if p.Graph != nil {
				checkGraph(t, p.Graph, seenTypes)
			}
			for _, a := range p.Assets {
				require.True(t, used[a.ID], "asset %q is declared but no style uses it", a.ID)
			}
		})
	}
}

func checkAssets(t *testing.T, assets []visuals.PackAsset) {
	t.Helper()
	for _, a := range assets {
		switch path.Ext(a.File) {
		case ".svg":
			require.Equal(t, visuals.ModeMask, a.Mode, "glyph %q is a monochrome mask", a.ID)
			checkGlyph(t, a.File, a.Data)
		case ".png":
			require.Equal(t, visuals.ModeImage, a.Mode, "brand image %q is full color", a.ID)
			config, err := png.DecodeConfig(bytes.NewReader(a.Data))
			require.NoError(t, err, "asset %q", a.ID)
			require.True(t, config.Width <= maxBrandPixels && config.Height <= maxBrandPixels,
				"brand image %q is %dx%d; the host keeps images up to %d px unscaled", a.ID, config.Width, config.Height, maxBrandPixels)
		}
	}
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

// A chip reads a recorded fact of the object, not a live-only fact or one of
// its container parts. A threshold needs a number even when the threshold is zero.
func checkGraph(t *testing.T, graph *visuals.GraphHints, defaults map[string]bool) {
	t.Helper()
	for _, hint := range graph.Types {
		typ := hint.Target.Type
		require.Equal(t, pluginid.ResourceProvider, hint.Target.Provider, typ)
		require.True(t, defaults[typ], "%s: graph target has no type default", typ)
		if len(hint.Chips) == 0 {
			continue
		}
		group, name := splitType(t, typ)
		descriptor := resource.ResourceType{Facts: facts.Fields(group, name), History: facts.History(group, name)}
		for _, chip := range hint.Chips {
			require.NotContains(t, partFacts, chip.Fact, "%s: %s belongs to a part", typ, chip.Fact)
			require.NotEqual(t, resource.FactTrackNone, descriptor.FactTracking(chip.Fact), "%s: %s is not recorded", typ, chip.Fact)
			if chip.AttentionAbove != nil {
				require.True(t, slices.ContainsFunc(descriptor.Facts, func(field resource.FactField) bool {
					return field.Name == chip.Fact && field.Kind == resource.FactKindNumber
				}), "%s: %s is not a number", typ, chip.Fact)
			}
		}
	}
}

func checkRules(t *testing.T, rules []visuals.Rule, used map[string]bool) {
	t.Helper()
	for _, r := range rules {
		require.Equal(t, pluginid.ResourceProvider, r.Target.Provider, r.ID)
		if r.Part != "" {
			require.Contains(t, partKinds, r.Part, r.ID)
			require.Equal(t, anyType, r.Target.Type, "%s: the containers of a Pod and of the workloads that make Pods are parts, so a rule of a part is for every type", r.ID)
			for _, s := range r.When {
				require.Contains(t, partFacts, s.Field, "%s: a part carries %v and not %s: the rule would never match", r.ID, partFacts, s.Field)
			}
		}
		declared := factsOf(t, r.Target.Type)
		for _, s := range r.When {
			require.Contains(t, declared, s.Field, "%s: %s tests a fact the plugin does not derive for %s", r.ID, s.Field, r.Target.Type)
		}
		used[r.Style.Asset] = true
	}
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

func TestKindsPackStylesEveryKind(t *testing.T) {
	var kinds *visuals.Pack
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
			file := "visuals/" + dir + "/" + entry.Name()
			require.True(t, referenced[file], "%s is in visuals/ but no pack declares it", file)
		}
	}
}

// The recorded digests are the attribution trail of the brand images: a replaced
// image must come with its new source.
func TestBrandImagesMatchTheirProvenance(t *testing.T) {
	for _, l := range loadPacks(t) {
		data, err := fs.ReadFile(bundle, l.file)
		require.NoError(t, err)
		var record struct {
			Provenance *struct {
				Assets map[string]struct {
					PNGSha256 string `json:"pngSha256"`
				} `json:"assets"`
			} `json:"provenance"`
		}
		require.NoError(t, json.Unmarshal(data, &record), l.file)
		if record.Provenance == nil {
			continue
		}
		for _, a := range l.pack.Assets {
			if a.Mode != visuals.ModeImage || l.file == kindsPack {
				continue
			}
			recorded, ok := record.Provenance.Assets[a.ID]
			require.True(t, ok, "%s: brand image %q has no provenance", l.file, a.ID)
			digest := sha256.Sum256(a.Data)
			require.Equal(t, recorded.PNGSha256, hex.EncodeToString(digest[:]), "%s: %s", l.file, a.File)
		}
	}
}
