package kustomize

import (
	"errors"
	"net/http"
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
	// At is which one it is, from 1, of those that one file has under this name. A name that is hidden can be the one of more.
	At int `json:"at,omitempty"`
}

// masker says what the page is told. The files are of a person, who writes labels to find objects by.
var masker = manifests.Masker{Labels: true}

// built is one object with its content. It goes from one process of a task to the next, and to nobody else.
type built struct {
	Object
	// Mark says which object it is in the files. Without one nobody knows.
	Mark *mark
	// Raw is a digest of the object as it was rendered.
	Raw []byte
	// Hashed says that Kustomize put a digest behind the name.
	Hashed bool
	Fields map[string]any
	// Full is the name with the digest that was cut from it. A cluster is asked for this one, and no page gets it.
	Full string
	// Whole are the fields with the digests, where a task asked for them and there are any. Only they are compared with a cluster.
	Whole map[string]any `json:",omitempty"`
}

// is says whether the page means this object.
func (b built) is(wanted Object) bool {
	return b.id() == wanted.id() && (wanted.File == "" || b.File == wanted.File) && (wanted.At == 0 || b.At == wanted.At)
}

func (b built) entry() manifests.Entry { return manifests.Entry{Object: b.id(), Fields: b.Fields} }

// render is one build. A process does one and no more: Kustomize keeps its schemas for as long as the program runs, and
// would use those of one kustomization for the next. The order is that of kubectl apply -k. The options are fixed: files below their kustomization alone, no plugin and no Helm.
func (w *work) render(dir string) (resmap.ResMap, error) {
	return krusty.MakeKustomizer(&krusty.Options{
		Reorder:          krusty.ReorderOptionLegacy,
		LoadRestrictions: types.LoadRestrictionsRootOnly,
		PluginConfig:     &types.PluginConfig{PluginRestrictions: types.PluginRestrictionsBuiltinsOnly, BpLoadingOptions: types.BploUseStaticallyLinked},
	}).Run(w.files, mounted(dir))
}

// build renders a kustomization and reads what came out.
func (w *work) build(dir string, marks []marked) ([]built, error) {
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
		e := entries[0]
		out = append(out, built{Object: Object{APIVersion: e.APIVersion, Kind: e.Kind, Namespace: e.Namespace, Name: e.Name}, Raw: e.Body[:], Fields: e.Fields})
	}
	assign(out, marks)
	hideDigests(out, w.whole)
	number(out)
	return out, nil
}

// number tells the objects apart that have one name for the page and come from one file.
func number(objects []built) {
	type said struct {
		manifests.Object
		file string
	}
	of := map[said][]int{}
	for i, b := range objects {
		key := said{b.id(), b.File}
		of[key] = append(of[key], i)
	}
	for _, those := range of {
		for n, i := range those {
			if len(those) > 1 {
				objects[i].At = n + 1
			}
		}
	}
}

// digested is a name with a digest at its end as Kustomize makes them.
var digested = regexp.MustCompile(`^(.+)-([2456789bcdfghkmt]{10})$`)

// hideDigests takes the digests out of the names, and out of whatever names those objects. With whole the fields are kept as they were too.
func hideDigests(objects []built, whole bool) {
	var pairs []string
	for i := range objects {
		b := &objects[i]
		parts := digested.FindStringSubmatch(b.Name)
		if parts == nil {
			continue
		}
		holdsData := b.Kind == "Secret" || b.Kind == "ConfigMap"
		name := parts[1]
		switch {
		case b.Hashed:
			b.Generated = true
		case b.Kind == "Secret" || b.Mark == nil && holdsData: // Somebody wrote the name, or nobody knows who.
			name += "-" + manifests.HiddenText
		default:
			continue
		}
		pairs = append(pairs, b.Name, name)
		b.Full, b.Name = b.Name, name
	}
	if len(pairs) == 0 {
		return
	}
	names := strings.NewReplacer(longestFirst(pairs)...)
	for i := range objects {
		if whole {
			objects[i].Whole = objects[i].Fields
		}
		objects[i].Fields, _ = renamed(names, objects[i].Fields).(map[string]any)
	}
}

// longestFirst orders pairs of an old and a new name, so that none is replaced inside of a longer one.
func longestFirst(pairs []string) []string {
	chunks := slices.Collect(slices.Chunk(pairs, 2))
	slices.SortFunc(chunks, func(a, b []string) int { return len(b[0]) - len(a[0]) })
	return slices.Concat(chunks...)
}

// renamed answers a copy with other names.
func renamed(names *strings.Replacer, value any) any {
	switch v := value.(type) {
	case string:
		return names.Replace(v)
	case []any:
		out := make([]any, len(v))
		for i := range v {
			out[i] = renamed(names, v[i])
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for name := range v {
			out[name] = renamed(names, v[name])
		}
		return out
	}
	return value
}

// replace has a kustomization rendered with another content of its file.
func (w *work) replace(k *kustomization, spec any) error {
	body, err := kubeyaml.Marshal(spec)
	if err != nil {
		return err
	}
	at, err := w.files.look(k.file)
	if err == nil {
		w.files.instead[at.Path] = body
	}
	return err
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
