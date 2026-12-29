package manifests

import (
	"bufio"
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	kubeyaml "sigs.k8s.io/yaml"
)

const (
	// MaxManifest is how much of one manifest is read.
	MaxManifest = 8 << 20
	// MaxDocument bounds the text of one document. YAML with indents and comments is longer than the JSON that is sent.
	MaxDocument = 4 << 20
	// MaxObject is the JSON of one request that an API server takes.
	MaxObject = 3 << 20
	// MaxText bounds a name.
	MaxText = 253
	// What aliases may add to the documents of one read. A few kilobytes of YAML can otherwise name gigabytes.
	maxAliased = 16 << 20
	// Separators in the documents of one manifest. Each value needs one, and costs far more memory than its text.
	maxSeparators = 1 << 20
	// Separators of all the manifests that one Parser reads one after another (NextManifest).
	maxSpent = 4 * maxSeparators
	// The cost of a value beside its text.
	nodeCost = 16
	// Lists inside of lists. Kubernetes has no use for a second one.
	maxLists = 4
)

var errBudget = errors.New("the document is too large when it is read")

// Parser reads documents of a record. Its budget is shared by all of them.
type Parser struct{ aliased, separators, spent, containers int }

func separatorsIn(document []byte) (n int) {
	for _, c := range document {
		switch c {
		case ',', ':', '{', '[', '\n':
			n++
		}
	}
	return n
}

// Dense says that a document has more values than Whole reads, which reads it twice. It is asked before anything parses
// the document: that takes far more memory than its text.
func Dense(document []byte) bool { return separatorsIn(document) > maxSeparators/2 }

// NextManifest gives the next manifest its own separators, while all of them together have a few times as many. What
// aliases add stays shared.
func (p *Parser) NextManifest() {
	p.spent += min(p.separators, maxSeparators)
	p.separators = 0
}

// Renew gives it its whole budget again.
func (p *Parser) Renew() { *p = Parser{} }

// parse answers nil for a document that holds nothing.
func (p *Parser) parse(document []byte) (any, error) {
	if p.separators += separatorsIn(document); p.separators > maxSeparators || p.spent+p.separators > maxSpent {
		return nil, errBudget
	}
	if bytes.IndexByte(document, '&') >= 0 && bytes.IndexByte(document, '*') >= 0 {
		// This tree holds an alias as a pointer, so its true size is known before anything is copied.
		var root yaml.Node
		if err := yaml.Unmarshal(document, &root); err != nil {
			return nil, err
		}
		size := (&measure{sizes: make(map[*yaml.Node]int)}).of(&root)
		if size -= written(&root); size > maxAliased-p.aliased {
			return nil, errBudget
		}
		p.aliased += max(0, size)
	}
	var value any
	err := kubeyaml.Unmarshal(document, &value, func(d *json.Decoder) *json.Decoder { d.UseNumber(); return d })
	return value, err
}

// written is the size of a value as it stands in the document.
func written(node *yaml.Node) int {
	size := len(node.Value) + nodeCost
	for _, child := range node.Content {
		size += written(child)
	}
	return size
}

// A document is at most MaxDocument long, so this is above whatever one may add.
const endless = 1 << 40

type measure struct{ sizes map[*yaml.Node]int }

// of answers the size of a value with its aliases written out. It stops counting above the limit.
func (m *measure) of(node *yaml.Node) int {
	if size, ok := m.sizes[node]; ok {
		return size
	}
	m.sizes[node] = endless // An alias inside of what it names has no end.
	size := len(node.Value) + nodeCost
	if node.Kind == yaml.AliasNode {
		size = m.of(node.Alias)
	}
	for _, child := range node.Content {
		if size += m.of(child); size > endless {
			size = endless
			break
		}
	}
	m.sizes[node] = size
	return size
}

// Entry is one object of a manifest.
type Entry struct {
	Object
	Body   Digest
	Fields map[string]any
	// Said is what a person reads where Fields have another text in some places, which only answers whether two versions are equal.
	// It has the shape of Fields.
	Said map[string]any
	// Main is the images and the number of replicas alone, of what runs Pods. It stays when Fields are dropped.
	Main map[string]any
	// Expires is a Job that Kubernetes removes some time after it finished.
	Expires bool
	// Template is the Pod template of what has one, where Documents was asked for it.
	Template Print
	// Header is the lines of comment above the document, where a tool can say what rendered it.
	Header string
	// Use is of what use a Secret is, by its type and the names of its keys: see useOf.
	Use string
	// Keep says that Helm leaves the object in the cluster when a chart drops it.
	Keep bool
}

// Read answers every object of a document, how many things in it name no object, and whether the budget, and
// not the document, is why nothing was found.
func (p *Parser) Read(document []byte) (found []Entry, skipped int, refused bool) {
	value, err := p.parse(document)
	if err != nil {
		return nil, 1, errors.Is(err, errBudget)
	}
	found, skipped = unlist(value, 0)
	if len(found) == 1 && skipped == 0 {
		found[0].Body = sha256.Sum256(document)
		return found, 0, false
	}
	for i := range found {
		body, err := json.Marshal(found[i].Fields)
		if err != nil {
			return nil, 1, false
		}
		found[i].Body = sha256.Sum256(body)
	}
	return found, skipped, false
}

// Size is how long the JSON is that a client sends of the object.
func (e Entry) Size() (int, error) {
	var n counter
	err := json.NewEncoder(&n).Encode(e.Fields)
	return int(n), err
}

type counter int

func (n *counter) Write(p []byte) (int, error) {
	*n += counter(len(p))
	return len(p), nil
}

// Whole answers every object of a document, and whether that is all that a client can read in it. Kubernetes takes
// anything with a field items for a list, whatever it calls itself, so only a plain object, and a plain list of plain
// objects, are what they look like.
func (p *Parser) Whole(document []byte) (found []Entry, ok bool) {
	found, skipped, refused := p.Read(document)
	if skipped != 0 || refused {
		return nil, false
	}
	value, err := p.parse(document)
	if err != nil {
		return nil, false
	}
	fields, _ := value.(map[string]any)
	if fields == nil {
		return found, true
	}
	items, list := fields["items"]
	if !list {
		return found, true
	}
	all, ok := items.([]any)
	kind := Object{APIVersion: textOf(fields["apiVersion"]), Kind: textOf(fields["kind"])}
	of := strings.TrimSuffix(kind.Kind, "List")
	if !ok || of == kind.Kind || !kind.builtin() || of == "" && kind.APIVersion != "v1" || len(found) != len(all) {
		return nil, false
	}
	for i, e := range found {
		item, _ := all[i].(map[string]any)
		if _, nested := item["items"]; nested || of != "" && (e.Kind != of || e.APIVersion != kind.APIVersion) {
			return nil, false
		}
	}
	return found, true
}

func unlist(value any, depth int) (found []Entry, skipped int) {
	if value == nil {
		return nil, 0 // A comment or an empty template renders to nothing and is no object.
	}
	fields, ok := value.(map[string]any)
	if !ok {
		return nil, 1
	}
	kind := Object{APIVersion: textOf(fields["apiVersion"]), Kind: textOf(fields["kind"])}
	// A custom kind can have such a name and be no list at all.
	if items, ok := fields["items"].([]any); ok && strings.HasSuffix(kind.Kind, "List") && kind.builtin() {
		if depth == maxLists {
			return nil, 1
		}
		for _, item := range items {
			more, missed := unlist(item, depth+1)
			found, skipped = append(found, more...), skipped+missed
		}
		return found, skipped
	}
	if _, hides := fields["items"]; hides { // A client reads it as a list, so it is not what it says.
		return nil, 1
	}
	metadata, _ := fields["metadata"].(map[string]any)
	object := Object{APIVersion: textOf(fields["apiVersion"]), Kind: textOf(fields["kind"]), Name: textOf(metadata["name"]), Namespace: textOf(metadata["namespace"])}
	if !object.Identified() {
		return nil, 1
	}
	spec, _ := fields["spec"].(map[string]any)
	return []Entry{{Object: object, Fields: fields, Expires: object.group() == "batch" && object.Kind == "Job" && spec["ttlSecondsAfterFinished"] != nil}}, 0
}

const (
	// Containers that Main keeps of one object, and of all that one Parser reads. A few characters of a manifest
	// can state one, and it costs a hundred times as much memory. No Pod that runs comes near the first.
	maxMainContainers = 100
	maxAllContainers  = 50_000
	maxMainText       = 2 * maxName
)

// unkept stands in Main for a value that is no image, name or count, however large it was. It is another value
// than any that is kept, and no Masker tells it.
type unkept struct{}

func short(value any) any {
	switch v := value.(type) {
	case string:
		if len(v) <= maxMainText {
			return v
		}
	case json.Number:
		if len(v) <= maxMainText {
			return v
		}
	case nil:
		return nil
	}
	return unkept{}
}

// mainOf answers an object with nothing but its replicas and the names and images of its containers, where the
// object has them. A Masker still decides what of it may be told.
func (p *Parser) mainOf(o Object, fields map[string]any) map[string]any {
	if !o.builtin() {
		return nil
	}
	spec, _ := fields["spec"].(map[string]any)
	out := map[string]any{}
	switch o.Kind {
	case "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job":
		if replicas, ok := spec["replicas"]; ok {
			out["replicas"] = short(replicas)
		}
		p.within(out, spec, "template", "spec")
	case "CronJob":
		p.within(out, spec, "jobTemplate", "spec", "template", "spec")
	case "Pod":
		p.within(out, spec)
	default:
		return nil
	}
	return map[string]any{"spec": out}
}

// within copies the containers at the end of a path to the same place of out.
func (p *Parser) within(out, from map[string]any, path ...string) {
	for _, name := range path {
		from, _ = from[name].(map[string]any)
		next := map[string]any{}
		out[name], out = next, next
	}
	room := maxMainContainers
	for _, list := range []string{"initContainers", "containers"} {
		items, _ := from[list].([]any)
		items = items[:min(len(items), room, maxAllContainers-p.containers)]
		if len(items) == 0 {
			continue
		}
		room -= len(items)
		p.containers += len(items)
		kept := make([]any, len(items))
		for i, item := range items {
			container, _ := item.(map[string]any)
			main := make(map[string]any, 2)
			for _, name := range []string{"name", "image"} {
				if value, ok := container[name]; ok {
					main[name] = short(value)
				}
			}
			kept[i] = main
		}
		out[list] = kept
	}
}

func textOf(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	}
	return ""
}

// Documents remembers what each document is. Versions of a manifest repeat most of theirs.
type Documents struct {
	Parser
	known map[Digest]known
	// Refused says that the budget ended in the last manifest that was read.
	Refused bool
	// Templates has the Pod template of each object kept as its Print.
	Templates bool
}

type known struct {
	entries []Entry // without their Fields
	skipped int
}

func NewDocuments() *Documents { return &Documents{known: make(map[Digest]known)} }

// Each reads what every document of a manifest is, and drops the document.
func (m *Documents) Each(manifest string, visit func(Entry)) (skipped int, cut bool) {
	m.Refused, m.separators = false, 0
	large, cut := Split(manifest, func(document []byte) {
		body := Digest(sha256.Sum256(document))
		seen, ok := m.known[body]
		if !ok {
			var refused bool
			seen.entries, seen.skipped, refused = m.Read(document)
			above := headerOf(document)
			for i := range seen.entries {
				e := &seen.entries[i]
				e.Main, e.Header, e.Use, e.Keep = m.mainOf(e.Object, e.Fields), above, useOf(e), isKept(e.Fields)
				if m.Templates && e.RunsPods() {
					e.Template = printOf(templateOf(e.Fields))
				}
				e.Fields = nil
			}
			if m.Refused = m.Refused || refused; !refused {
				m.known[body] = seen // Another read may have more to spend.
			}
		}
		skipped += seen.skipped
		for _, e := range seen.entries {
			visit(e)
		}
	})
	return skipped + large, cut
}

const maxHeader = 4 << 10

func headerOf(document []byte) string {
	end := 0
	for end < len(document) {
		line, _, _ := bytes.Cut(document[end:], []byte("\n"))
		if text := bytes.TrimSpace(line); len(text) != 0 && text[0] != '#' {
			break
		}
		end = min(len(document), end+len(line)+1)
	}
	return string(document[:min(end, maxHeader)])
}

// Split visits the documents of a manifest and counts the ones too large to be an object.
func Split(manifest string, visit func([]byte)) (large int, cut bool) {
	return Exactly(manifest, func(document []byte) {
		// The reader leaves a separator that opens the manifest in the first document,
		// which would then differ from the same document in another place.
		document = bytes.TrimSpace(document)
		if first, rest, _ := bytes.Cut(document, []byte("\n")); string(bytes.TrimSpace(first)) == "---" {
			document = bytes.TrimSpace(rest)
		}
		visit(document)
	})
}

// Exactly visits the same documents as the client of Kubernetes reads them. A text at the end of one keeps its last line
// break, which is a part of its value.
func Exactly(manifest string, visit func([]byte)) (large int, cut bool) {
	if cut = len(manifest) > MaxManifest; cut {
		manifest = manifest[:MaxManifest]
	}
	documents := utilyaml.NewYAMLReader(bufio.NewReader(strings.NewReader(manifest)))
	for {
		document, err := documents.Read()
		if err != nil {
			return large, cut || !errors.Is(err, io.EOF)
		}
		if len(bytes.TrimSpace(document)) > MaxDocument {
			large++
			continue
		}
		visit(document)
	}
}

// A Digest answers "the same or not" within one read. It never leaves the backend, because a reader who holds
// one can test guesses of a secret against it.
type Digest [sha256.Size]byte

// Object identifies one object of a manifest. Its body can hold Secret data, so nothing else of it is told
// as it is.
type Object struct{ APIVersion, Kind, Name, Namespace string }

func (o Object) Identified() bool {
	return o.Kind != "" && o.Name != "" && max(len(o.APIVersion), len(o.Kind), len(o.Name), len(o.Namespace)) <= MaxText
}

func (o Object) Compare(other Object) int {
	return cmp.Or(cmp.Compare(o.Kind, other.Kind), cmp.Compare(o.APIVersion, other.APIVersion), cmp.Compare(o.Namespace, other.Namespace), cmp.Compare(o.Name, other.Name))
}

// Clip bounds text by bytes without splitting a character.
func Clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	const mark = "…"
	cut := limit - len(mark)
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut] + mark
}

// Plain is a text without characters that a page or a terminal obeys: controls, and those that change the direction or
// that nobody sees. Lines and tabs stay.
func Plain(text string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && (unicode.IsControl(r) || unicode.Is(unicode.Cf, r) && r != '\u200d') { // Some emoji are joined.
			return -1
		}
		return r
	}, text)
}

// List is names as a value of an answer.
func List(names []string) []any {
	out := make([]any, len(names))
	for i, name := range names {
		out[i] = name
	}
	return out
}

func isKept(fields map[string]any) bool {
	metadata, _ := fields["metadata"].(map[string]any)
	marks, _ := metadata["annotations"].(map[string]any)
	policy, _ := marks["helm.sh/resource-policy"].(string)
	return policy == "keep" // In an upgrade Helm wants this very word.
}
