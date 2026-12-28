package kustomize

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"maps"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
	"sigs.k8s.io/kustomize/api/types"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Kustomize does not say which object of the files a rendered one is: it removes that at the end of a build. So a render
// of its own has a mark at each object in the files, and says where each mark came out. What it renders is not used for
// anything else, because a patch can see the marks.

// mark is what an object is in the files.
type mark struct {
	Group, Kind, Namespace, Name string
	File                         string
	// Route are the kustomizations between the file and the rendered one. A base can be used by two of them.
	Route []string
}

// marked is a rendered object, by the name that it has at the end.
type marked struct {
	Object Object
	Mark   mark
}

type marker struct {
	// prefix is of the annotations. No folder can know it.
	prefix string
	routes []string
}

// marks renders a kustomization with marks.
func (w *work) marks(k *kustomization, spec types.Kustomization) ([]marked, error) {
	m := &marker{prefix: "m" + strings.ToLower(rand.Text()) + ".omniview.dev/"}
	files, patches := map[string]bool{}, map[string]bool{}
	var failed error
	w.each(k.dir, map[string]bool{}, func(one *kustomization) {
		s := one.spec
		if one == k {
			s = spec
		}
		w.gather(one, &s, files, patches)
		m.generators(w.realFile(one), &s)
		if one != k && one.kind != types.ComponentKind {
			s.CommonAnnotations = maps.Clone(s.CommonAnnotations)
			if s.CommonAnnotations == nil {
				s.CommonAnnotations = map[string]string{}
			}
			s.CommonAnnotations[m.prefix+"route"+strconv.Itoa(len(m.routes))] = "1"
			m.routes = append(m.routes, one.dir)
		}
		if err := w.replace(one, s); err != nil {
			failed = err
		}
	})
	if failed != nil {
		return nil, failed
	}
	for file := range files {
		if patches[file] {
			continue // Its mark would go to what it patches.
		}
		body, err := w.files.read(file)
		if err != nil {
			return nil, err
		}
		if body = m.documents(file, body); body != nil {
			w.files.instead[file] = body
		}
	}
	rendered, err := w.render(k.dir)
	if err != nil {
		return nil, err
	}
	var out []marked
	for _, r := range rendered.Resources() {
		notes := r.GetAnnotations()
		var one marked
		if json.Unmarshal([]byte(notes[m.prefix+"mark"]), &one.Mark) != nil {
			continue
		}
		for i, dir := range m.routes {
			if notes[m.prefix+"route"+strconv.Itoa(i)] != "" {
				one.Mark.Route = append(one.Mark.Route, dir)
			}
		}
		slices.Sort(one.Mark.Route)
		one.Object = Object{APIVersion: r.GetApiVersion(), Kind: r.GetKind(), Namespace: r.GetNamespace(), Name: r.GetName()}
		out = append(out, one)
	}
	return out, nil
}

func (w *work) realFile(k *kustomization) string {
	at, err := w.files.look(k.file)
	if err != nil {
		return k.file
	}
	return at.Path
}

// gather finds the files with objects, and those with patches.
//
//nolint:staticcheck // Folders have the fields that Kustomize calls deprecated, and it still renders them.
func (w *work) gather(k *kustomization, s *types.Kustomization, files, patches map[string]bool) {
	add := func(to map[string]bool, name string) {
		if at, err := w.files.look(path.Join(k.dir, filepath.ToSlash(name))); err == nil && !at.Dir {
			to[at.Path] = true
		}
	}
	for _, name := range slices.Concat(s.Resources, s.Bases) {
		add(files, name)
	}
	for _, p := range slices.Concat(s.Patches, s.PatchesJson6902) {
		if p.Path != "" {
			add(patches, p.Path)
		}
	}
	for _, p := range s.PatchesStrategicMerge {
		if !inline(string(p)) {
			add(patches, string(p))
		}
	}
	for _, name := range slices.Concat(s.Transformers, s.Validators, s.Generators) {
		if !inline(name) {
			add(patches, name)
		}
	}
}

func (m *marker) of(apiVersion, kind, namespace, name, file string) string {
	if namespace == "default" {
		namespace = "" // Kustomize takes them for the same.
	}
	body, err := json.Marshal(mark{Group: groupOf(apiVersion), Kind: kind, Namespace: namespace, Name: name, File: file})
	if err != nil {
		return ""
	}
	return string(body)
}

// generators marks what generators make. One that changes an object which is there leaves the mark of that.
func (m *marker) generators(file string, s *types.Kustomization) {
	note := func(args *types.GeneratorArgs, kind string) {
		options := types.GeneratorOptions{}
		if args.Options != nil {
			options = *args.Options
		}
		options.DisableNameSuffixHash = true // So the names differ where Kustomize put a digest.
		args.Options = &options
		if args.Behavior == "merge" || args.Behavior == "replace" {
			return
		}
		options.Annotations = maps.Clone(options.Annotations)
		if options.Annotations == nil {
			options.Annotations = map[string]string{}
		}
		options.Annotations[m.prefix+"mark"] = m.of("v1", kind, args.Namespace, args.Name, file)
	}
	s.ConfigMapGenerator, s.SecretGenerator = slices.Clone(s.ConfigMapGenerator), slices.Clone(s.SecretGenerator)
	for i := range s.ConfigMapGenerator {
		note(&s.ConfigMapGenerator[i].GeneratorArgs, "ConfigMap")
	}
	for i := range s.SecretGenerator {
		note(&s.SecretGenerator[i].GeneratorArgs, "Secret")
	}
}

// documents marks each object of a file. It answers nothing for a file that it cannot read as Kustomize does.
func (m *marker) documents(file string, body []byte) []byte {
	var out bytes.Buffer
	ok := true
	large, cut := manifests.Exactly(string(body), func(document []byte) {
		var value any
		if err := yaml.Unmarshal(document, &value); err != nil {
			ok = false
			return
		}
		if value == nil {
			return
		}
		m.object(file, value, 0)
		text, err := json.Marshal(value) // Which is YAML too, and has one way to write a text.
		ok = ok && err == nil
		out.WriteString("---\n")
		out.Write(text)
		out.WriteByte('\n')
	})
	if !ok || large != 0 || cut {
		return nil
	}
	return out.Bytes()
}

func (m *marker) object(file string, value any, depth int) {
	fields, _ := value.(map[string]any)
	kind, _ := fields["kind"].(string)
	if items, ok := fields["items"].([]any); ok && strings.HasSuffix(kind, "List") {
		for _, item := range items {
			if depth < maxDeep {
				m.object(file, item, depth+1)
			}
		}
		return
	}
	metadata, _ := fields["metadata"].(map[string]any)
	name, _ := metadata["name"].(string)
	if kind == "" || name == "" {
		return
	}
	notes, ok := metadata["annotations"].(map[string]any)
	if !ok {
		if metadata["annotations"] != nil {
			return
		}
		notes = map[string]any{}
		metadata["annotations"] = notes
	}
	delete(notes, "kustomize.config.k8s.io/needs-hash")
	apiVersion, _ := fields["apiVersion"].(string)
	namespace, _ := metadata["namespace"].(string)
	notes[m.prefix+"mark"] = m.of(apiVersion, kind, namespace, name, file)
}

// assign gives each object its mark, by the name that it has at the end in both renders. Two of one name have none.
func assign(objects []built, marks []marked) {
	exact, short := map[Object][]mark{}, map[Object][]mark{}
	for _, m := range marks {
		exact[m.Object] = append(exact[m.Object], m.Mark)
		if o, ok := withoutDigest(m.Object); ok {
			short[o] = append(short[o], m.Mark)
		}
	}
	// key is the name under which the marks have an object. With the marks there is no digest behind a name, or another one
	// where it is of the whole object.
	key := func(o Object) (Object, map[Object][]mark) {
		cut, ok := withoutDigest(o)
		switch {
		case !ok || len(exact[o]) != 0:
			return o, exact
		case len(exact[cut]) != 0:
			return cut, exact
		}
		return cut, short
	}
	times := map[Object]int{}
	for _, b := range objects {
		if o, in := key(b.Object); len(in[o]) != 0 {
			times[o]++
		}
	}
	for i := range objects {
		b := &objects[i]
		if o, in := key(b.Object); len(in[o]) == 1 && times[o] == 1 {
			b.Mark = &in[o][0]
			b.File, b.Hashed = b.Mark.File, o != b.Object
		}
	}
}

func withoutDigest(o Object) (Object, bool) {
	parts := digested.FindStringSubmatch(o.Name)
	if parts == nil {
		return o, false
	}
	o.Name = parts[1]
	return o, true
}
