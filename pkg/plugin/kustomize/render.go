package kustomize

import (
	"errors"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"sigs.k8s.io/kustomize/api/krusty"
	"sigs.k8s.io/kustomize/api/resmap"
	"sigs.k8s.io/kustomize/api/types"
	kubeyaml "sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What one render may give. Kustomize compares each object with all others, so a few thousand of them already take most of
// the time of a task.
var (
	maxObjects  = 5000
	maxRendered = 32 << 20
)

// Object is one rendered object. A name that Kustomize made of its content is without that part: it is a digest, and
// one of a Secret can be tried against guesses.
type Object struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Namespace  string `json:"namespace"`
	Name       string `json:"name"`
	Generated  bool   `json:"generated,omitempty"`
	// File is where the object comes from: its own file, or the kustomization with its generator.
	File string `json:"file,omitempty"`
}

// built is one object with its content, which stays in the process.
type built struct {
	Object
	entry manifests.Entry
	raw   manifests.Digest
}

// render is one build. The options are fixed: files below their kustomization alone, no plugin and no Helm.
func (w *work) render(dir string) (resmap.ResMap, error) {
	return krusty.MakeKustomizer(&krusty.Options{
		Reorder:          krusty.ReorderOptionNone,
		LoadRestrictions: types.LoadRestrictionsRootOnly,
		PluginConfig:     &types.PluginConfig{PluginRestrictions: types.PluginRestrictionsBuiltinsOnly, BpLoadingOptions: types.BploUseStaticallyLinked},
	}).Run(w.files, mounted(dir))
}

// build renders a kustomization and reads what came out.
func (w *work) build(dir string) ([]built, error) {
	rendered, err := w.render(dir)
	if err != nil && w.files.failed != "" {
		return nil, w.files.failed
	}
	if err != nil {
		return nil, whyFailed(err)
	}
	resources := rendered.Resources()
	if len(resources) > maxObjects {
		return nil, manyObjects
	}
	out := make([]built, 0, len(resources))
	var made []string
	size := 0
	for _, r := range resources {
		body, err := r.MarshalJSON()
		if err != nil {
			return nil, failedBuild
		}
		if size += len(body); size > maxRendered {
			return nil, largeOutput
		}
		var parser manifests.Parser
		entries, skipped, refused := parser.Read(body)
		if refused {
			return nil, largeOutput
		}
		if skipped != 0 || len(entries) != 1 {
			return nil, failedBuild // Kustomize lets no object without a kind and a name through.
		}
		b := built{entry: entries[0], raw: entries[0].Body}
		b.APIVersion, b.Kind, b.Namespace, b.Name = b.entry.APIVersion, b.entry.Kind, b.entry.Namespace, b.entry.Name
		if name, ok := withoutDigest(b.Kind, b.Name); ok {
			made = append(made, b.Name, name)
			b.Name, b.Generated = name, true
		}
		out = append(out, b)
	}
	if len(made) != 0 {
		names := strings.NewReplacer(longestFirst(made)...)
		for i := range out {
			out[i].entry.Fields, _ = renamed(names, out[i].entry.Fields).(map[string]any)
			out[i].entry.Name = out[i].Name
		}
	}
	return out, nil
}

// digested is a name with the digest that Kustomize puts at its end.
var digested = regexp.MustCompile(`^(.+)-([2456789bcdfghkmt]{10})$`)

func withoutDigest(kind, name string) (string, bool) {
	parts := digested.FindStringSubmatch(name)
	if parts == nil {
		return "", false
	}
	if kind != "Secret" && kind != "ConfigMap" && (!strings.ContainsAny(parts[2], "2456789") || strings.Trim(parts[2], "2456789") == "") {
		return "", false // Any kind can ask for a digest, and few do. A number is no digest.
	}
	return parts[1], true
}

// longestFirst orders pairs of an old and a new name, so that none is replaced inside of a longer one.
func longestFirst(pairs []string) []string {
	chunks := slices.Collect(slices.Chunk(pairs, 2))
	slices.SortFunc(chunks, func(a, b []string) int { return len(b[0]) - len(a[0]) })
	return slices.Concat(chunks...)
}

func renamed(names *strings.Replacer, value any) any {
	switch v := value.(type) {
	case string:
		return names.Replace(v)
	case []any:
		for i := range v {
			v[i] = renamed(names, v[i])
		}
	case map[string]any:
		for name := range v {
			v[name] = renamed(names, v[name])
		}
	}
	return value
}

// origins puts to each object the file that it comes from. Only a second build tells it, because the mark of Kustomize
// is an annotation that a patch can see. Without an answer there is no file.
func (w *work) origins(k *kustomization, objects []built) {
	spec := k.spec
	if !slices.Contains(spec.BuildMetadata, types.OriginAnnotations) {
		spec.BuildMetadata = append(slices.Clip(spec.BuildMetadata), types.OriginAnnotations)
	}
	rendered, err := w.renderInstead(k, spec)
	if err != nil || rendered.Size() != len(objects) {
		return
	}
	files := make([]string, len(objects))
	for i, r := range rendered.Resources() {
		if r.GetKind() != objects[i].Kind || r.GetApiVersion() != objects[i].APIVersion {
			return
		}
		from, err := r.GetOrigin()
		if err != nil || from == nil {
			continue
		}
		name := from.Path
		if name == "" {
			name = from.ConfiguredIn
		}
		if name = path.Join(k.dir, filepath.ToSlash(name)); name != ".." && !strings.HasPrefix(name, "../") {
			files[i] = name
		}
	}
	for i := range objects {
		objects[i].File = files[i]
	}
}

// renderInstead renders a kustomization with another content of its file.
func (w *work) renderInstead(k *kustomization, spec any) (resmap.ResMap, error) {
	undo, err := w.replace(k, spec)
	if err != nil {
		return nil, err
	}
	defer undo()
	return w.render(k.dir)
}

func (w *work) replace(k *kustomization, spec any) (undo func(), err error) {
	body, err := kubeyaml.Marshal(spec)
	if err != nil {
		return nil, err
	}
	at, err := w.files.look(k.file)
	if err != nil {
		return nil, err
	}
	w.files.instead[at.Path] = body
	return func() { delete(w.files.instead, at.Path) }, nil
}

// errNoNetwork is what every request in the process gets.
var errNoNetwork = errors.New("a render has no network")

type noNetwork struct{}

func (noNetwork) RoundTrip(*http.Request) (*http.Response, error) { return nil, errNoNetwork }

// whyFailed says what an error of Kustomize is about. Its text quotes files and values, so none of it goes on.
func whyFailed(err error) refusal {
	var known refusal
	if errors.As(err, &known) {
		return known
	}
	text := err.Error()
	for _, reason := range []struct {
		says string
		why  refusal
	}{
		{errNoNetwork.Error(), remote}, {"no 'git' program", remote}, {"external plugins disabled", function}, {"--enable-helm", helmChart},
		{"cycle detected", cycle}, {"is not in or below", restricted},
		{"no matches for Id", noTarget}, {"no resource matches", noTarget}, {"unable to find patch target", noTarget}, {"nothing selected by", noTarget}, {"unable to find target for", noTarget},
		{"already registered id", duplicate}, {"multiple matches for", duplicate},
		{"malformed YAML", malformed}, {"MalformedYAMLError", malformed}, {"yaml: ", malformed},
	} {
		if strings.Contains(text, reason.says) {
			return reason.why
		}
	}
	return failedBuild
}
