package kustomize

import (
	"encoding/json"
	"errors"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"sigs.k8s.io/kustomize/api/konfig"
	"sigs.k8s.io/kustomize/api/types"
	kubeyaml "sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// More of why something is not rendered.
const (
	remote      refusal = "remote"
	helmChart   refusal = "helm"
	function    refusal = "function"
	restricted  refusal = "restricted" // A file above the folder of its kustomization.
	cycle       refusal = "cycle"
	malformed   refusal = "malformed"
	unknown     refusal = "field"
	version     refusal = "version"
	several     refusal = "several"
	none        refusal = "none"
	wrongKind   refusal = "kind"
	deep        refusal = "deep"
	noTarget    refusal = "target"
	duplicate   refusal = "duplicate"
	failedBuild refusal = "build"
	manyObjects refusal = "objects"
	largeOutput refusal = "output"
)

const (
	maxDeep     = 64
	maxProblems = 200
)

// Problem is why a kustomization is not rendered, and where. It never has a text of a file or of Kustomize, which quotes
// what it read.
type Problem struct {
	Code refusal `json:"code"`
	// File is the kustomization file, or its folder when there is none.
	File  string `json:"file"`
	Field string `json:"field,omitempty"`
	Index int    `json:"index"`
	Line  int    `json:"line,omitempty"`
	// Name is what was refused: a path, an address without its login, a chart, a kind or a field.
	Name string `json:"name,omitempty"`
	// Runs is how a function would run: container, exec, starlark or plugin.
	Runs string `json:"runs,omitempty"`
}

// Use is a kustomization that an entry of another one names.
type Use struct {
	Path  string `json:"path"`
	Field string `json:"field"`
	Index int    `json:"index"`
}

type kustomization struct {
	// dir and file are places in the folder, after every link.
	dir, file string
	kind      string
	spec      types.Kustomization
	uses      []Use
	problems  []Problem
}

// work is all that one task reads.
type work struct {
	files *files
	known map[string]*kustomization
	// whole says that the digests of names are wanted too.
	whole bool
}

func (k *kustomization) refuse(code refusal, field string, index int, name string) *Problem {
	k.problems = append(k.problems, Problem{Code: code, File: k.file, Field: field, Index: index, Name: name})
	return &k.problems[len(k.problems)-1]
}

var lineOf = regexp.MustCompile(`line (\d+)`)

// open reads the kustomization of a folder and checks each entry, before Kustomize sees any.
func (w *work) open(dir string) *kustomization {
	if k := w.known[dir]; k != nil {
		return k
	}
	k := &kustomization{dir: dir, file: dir, kind: types.KustomizationKind}
	w.known[dir] = k
	var body []byte
	found := 0
	for _, name := range konfig.RecognizedKustomizationFileNames() {
		at, err := w.files.look(path.Join(dir, name))
		if err == nil && at.Dir || errors.Is(err, missing) {
			continue
		}
		found++
		k.file = path.Join(dir, name)
		if err == nil {
			body, err = w.files.read(at.Path)
		}
		if err == nil && path.Dir(at.Path) != dir && !strings.HasPrefix(at.Path, dir+"/") && dir != "." {
			err = restricted
		}
		if err != nil {
			k.refuse(whyNot(err), "", 0, "")
			return k
		}
	}
	switch {
	case found == 0:
		k.refuse(none, "", 0, "")
		return k
	case found > 1:
		k.refuse(several, "", 0, "")
		return k
	}
	if err := k.spec.Unmarshal(body); err != nil {
		p := k.refuse(malformed, "", 0, "")
		if _, field, ok := strings.Cut(err.Error(), "unknown field "); ok {
			p.Code = unknown
			if name, err := strconv.Unquote(strings.TrimSpace(field)); err == nil && manifests.Tellable(name) {
				p.Name = name
			}
		} else if line := lineOf.FindStringSubmatch(err.Error()); line != nil {
			p.Line, _ = strconv.Atoi(line[1])
		}
		return k
	}
	if k.spec.Kind == types.ComponentKind {
		k.kind = types.ComponentKind
	}
	if len(k.spec.EnforceFields()) != 0 {
		k.refuse(version, "", 0, "")
		return k
	}
	w.checkEntries(k)
	return k
}

// What an entry may name.
const (
	aFile = 1 << iota
	aDir
)

// checkEntries checks every entry that names something.
//
//nolint:staticcheck // Folders have the fields that Kustomize calls deprecated, and it still renders them.
func (w *work) checkEntries(k *kustomization) {
	s := &k.spec
	for _, group := range []struct {
		field string
		names []string
		may   int
	}{
		{"resources", s.Resources, aFile | aDir}, {"bases", s.Bases, aFile | aDir}, {"components", s.Components, aDir},
		{"crds", s.Crds, aFile}, {"configurations", s.Configurations, aFile},
	} {
		for i, name := range group.names {
			w.refer(k, group.field, i, name, group.may)
		}
	}
	for i, patch := range s.PatchesStrategicMerge {
		if text := string(patch); !inline(text) {
			w.refer(k, "patchesStrategicMerge", i, text, aFile)
		}
	}
	for i, patch := range slices.Concat(s.Patches, s.PatchesJson6902) {
		field, at := "patches", i
		if i >= len(s.Patches) {
			field, at = "patchesJson6902", i-len(s.Patches)
		}
		if patch.Path != "" {
			w.refer(k, field, at, patch.Path, aFile)
		}
	}
	for i, r := range s.Replacements {
		if r.Path != "" {
			w.refer(k, "replacements", i, r.Path, aFile)
		}
	}
	if name := s.OpenAPI["path"]; name != "" {
		w.refer(k, "openapi", 0, name, aFile)
	}
	for i, g := range s.ConfigMapGenerator {
		w.checkSources(k, "configMapGenerator", i, g.GeneratorArgs)
	}
	for i, g := range s.SecretGenerator {
		w.checkSources(k, "secretGenerator", i, g.GeneratorArgs)
	}
	for i, chart := range s.HelmCharts {
		k.refuse(helmChart, "helmCharts", i, named(chart.Name))
	}
	for i, chart := range s.HelmChartInflationGenerator {
		k.refuse(helmChart, "helmChartInflationGenerator", i, named(chart.ChartName))
	}
	for _, group := range []struct {
		field   string
		plugins []string
	}{{"generators", s.Generators}, {"transformers", s.Transformers}, {"validators", s.Validators}} {
		for i, text := range group.plugins {
			if inline(text) {
				k.checkPlugins(group.field, i, []byte(text))
			} else if at, ok := w.refer(k, group.field, i, text, aFile|aDir); ok {
				w.checkPluginsAt(k, group.field, i, at, 0)
			}
		}
	}
}

// checkSources checks the files of a generator. An input can be a value that stands in the wrong list, and nothing proves
// that it is none, so a problem has the name of the generator and never what the input says.
func (w *work) checkSources(k *kustomization, field string, index int, args types.GeneratorArgs) {
	files := slices.Clone(args.EnvSources)
	for _, source := range args.FileSources {
		if _, file, ok := strings.Cut(source, "="); ok {
			source = file
		}
		files = append(files, source)
	}
	if args.EnvSource != "" {
		files = append(files, args.EnvSource)
	}
	for _, file := range files {
		if _, ok := w.refer(k, field, index, file, aFile); !ok {
			k.problems[len(k.problems)-1].Name = named(args.Name)
		}
	}
}

// inline says that a text is what a file could hold, and names none.
func inline(text string) bool {
	var value any
	if kubeyaml.Unmarshal([]byte(text), &value) != nil {
		return strings.Contains(text, "\n")
	}
	_, name := value.(string)
	return !name
}

var (
	schemed = regexp.MustCompile(`(?i)^(git::)?[a-z][a-z0-9+.-]*://`)
	hosted  = regexp.MustCompile(`(?i)^(git::)?([a-z][a-z0-9-]*@)?github\.com[/:]`)
	logged  = regexp.MustCompile(`(?i)^(git::)?[a-z][a-z0-9-]*@[^/:]+[/:]`)
	plain   = regexp.MustCompile(`^[\p{L}\p{N}._@+~ /\\=,()\[\]-]{1,253}$`)
)

// named is a name for the page. What does not look like one can be a text that stands in the wrong place.
func named(text string) string {
	if !plain.MatchString(text) {
		return ""
	}
	return text
}

// address is where a remote entry leads, without a login and without what is asked there, which can hold a token.
func address(text string) string {
	scheme, rest, ok := strings.Cut(text, "://")
	if !ok {
		scheme, rest = "", text
	}
	if end := strings.IndexAny(rest, "/?#"); end >= 0 && strings.Contains(rest[end:], "@") {
		return "" // A login can have such a character, and then this is no end of it.
	}
	rest, _, _ = strings.Cut(rest, "?")
	rest, _, _ = strings.Cut(rest, "#")
	host, below, slash := strings.Cut(rest, "/")
	host = host[strings.LastIndexByte(host, '@')+1:]
	if ok {
		host = scheme + "://" + host
	}
	if slash {
		host += "/" + below
	}
	if name := strings.NewReplacer(":", "").Replace(host); !plain.MatchString(name) {
		return ""
	}
	return host
}

// refer checks one entry that names a file or a folder. Kustomize would clone or fetch what is not here.
func (w *work) refer(k *kustomization, field string, index int, text string, may int) (answer, bool) {
	refuse := func(code refusal, name string) (answer, bool) {
		k.refuse(code, field, index, name)
		return answer{}, false
	}
	if schemed.MatchString(text) || may&aDir != 0 && hosted.MatchString(text) {
		return refuse(remote, address(text))
	}
	slashed := filepath.ToSlash(text)
	if path.IsAbs(slashed) || filepath.IsAbs(text) {
		return refuse(outside, named(text))
	}
	place := path.Join(k.dir, slashed)
	at, err := answer{}, error(outside)
	if place != ".." && !strings.HasPrefix(place, "../") {
		at, err = w.files.look(place)
	}
	switch {
	case (err != nil || at.Dir) && may&aDir != 0 && logged.MatchString(text):
		return refuse(remote, address(text))
	case err != nil:
		return refuse(whyNot(err), named(text))
	case at.Dir && may&aDir == 0 || !at.Dir && may&aFile == 0:
		return refuse(missing, named(text))
	case at.Dir:
		k.uses = append(k.uses, Use{Path: at.Path, Field: field, Index: index})
	case k.dir != "." && !strings.HasPrefix(at.Path, k.dir+"/"):
		return refuse(restricted, named(text))
	}
	return at, true
}

// checkPluginsAt checks the configurations of generators and transformers in a file, or in all files of a kustomization.
//
//nolint:staticcheck // Folders have the fields that Kustomize calls deprecated, and it still renders them.
func (w *work) checkPluginsAt(k *kustomization, field string, index int, at answer, depth int) {
	if !at.Dir {
		if body, err := w.files.read(at.Path); err != nil {
			k.refuse(whyNot(err), field, index, named(at.Path))
		} else {
			k.checkPlugins(field, index, body)
		}
		return
	}
	if depth == maxDeep {
		return // Its cycle or its depth is found in the uses.
	}
	for _, name := range slices.Concat(w.open(at.Path).spec.Resources, w.open(at.Path).spec.Bases) {
		if below, err := w.files.look(path.Join(at.Path, filepath.ToSlash(name))); err == nil {
			w.checkPluginsAt(k, field, index, below, depth+1)
		}
	}
}

// checkPlugins refuses every configuration that is not one of the transformers which Kustomize has itself.
func (k *kustomization) checkPlugins(field string, index int, body []byte) {
	manifests.Split(string(body), func(document []byte) {
		var config struct {
			APIVersion string `json:"apiVersion"`
			Kind       string `json:"kind"`
			Metadata   struct {
				Annotations map[string]string `json:"annotations"`
			} `json:"metadata"`
		}
		if kubeyaml.Unmarshal(document, &config) != nil || config.Kind == "" {
			return // Kustomize says what is wrong with it.
		}
		if config.APIVersion == konfig.BuiltinPluginApiVersion {
			if config.Kind == "HelmChartInflationGenerator" {
				k.refuse(helmChart, field, index, named(config.Kind))
			}
			return
		}
		p := k.refuse(function, field, index, named(config.Kind))
		p.Runs = "plugin"
		for _, name := range []string{"config.kubernetes.io/function", "config.k8s.io/function"} {
			var spec map[string]json.RawMessage
			if kubeyaml.Unmarshal([]byte(config.Metadata.Annotations[name]), &spec) != nil {
				continue
			}
			for _, way := range []string{"container", "exec", "starlark"} {
				if _, ok := spec[way]; ok {
					p.Runs = way
				}
			}
		}
	})
}

// check reads a kustomization with all that it uses, and answers every problem.
func (w *work) check(dir string) []Problem {
	var out []Problem
	w.descend(dir, nil, map[string]bool{})
	w.each(dir, map[string]bool{}, func(k *kustomization) { out = append(out, k.problems...) })
	return out[:min(len(out), maxProblems)]
}

func (w *work) each(dir string, seen map[string]bool, visit func(*kustomization)) {
	if seen[dir] {
		return
	}
	seen[dir] = true
	k := w.open(dir)
	visit(k)
	for _, use := range k.uses {
		w.each(use.Path, seen, visit)
	}
}

// descend finds what only a chain of kustomizations shows. Kustomize allows no base that is or contains one above it.
func (w *work) descend(dir string, above []string, done map[string]bool) {
	if done[dir] {
		return
	}
	k := w.open(dir)
	above = append(slices.Clip(above), dir)
	for _, use := range k.uses {
		switch {
		case slices.ContainsFunc(above, func(a string) bool { return use.Path == "." || a == use.Path || strings.HasPrefix(a, use.Path+"/") }):
			k.once(cycle, use)
		case len(above) == maxDeep:
			k.once(deep, use)
		default:
			if below := w.open(use.Path); (below.kind == types.ComponentKind) != (use.Field == "components") && len(below.problems) == 0 {
				k.once(wrongKind, use)
			}
			w.descend(use.Path, above, done)
		}
	}
	done[dir] = true
}

// once refuses an entry that can be reached in more than one way.
func (k *kustomization) once(code refusal, use Use) {
	if !slices.ContainsFunc(k.problems, func(p Problem) bool { return p.Code == code && p.Field == use.Field && p.Index == use.Index }) {
		k.refuse(code, use.Field, use.Index, use.Path)
	}
}
