package operate

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v4/pkg/kube"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/resource"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// A person reviews what our parser reads of a manifest, and the cluster gets what the client of Kubernetes reads of it.
// The client takes anything with a field items for a list. So a plan says for each object which content was shown, and
// nothing else leaves: the plan compares both readings, a run does so again before its first write, and the transport
// looks at each request.

type digest = [sha256.Size]byte

// contents are what may be sent, by its place. The former and the next revision can state one object in two ways.
type contents map[string][]digest

func (c contents) add(place string, sum digest) {
	if !slices.Contains(c[place], sum) {
		c[place] = append(c[place], sum)
	}
}

var errHidden = errors.New("an object would be sent that the plan does not name")

// shown is what a plan shows of a manifest.
type shown struct {
	entries []manifests.Entry
	// odd says that a document is no plain object and no plain list of them.
	odd bool
}

func show(manifest string) shown {
	var out shown
	large, cut := manifests.Exactly(manifest, func(document []byte) {
		var parser manifests.Parser
		found, ok := parser.Whole(document)
		out.entries, out.odd = append(out.entries, found...), out.odd || !ok
	})
	out.odd = out.odd || large != 0 || cut
	return out
}

// covers adds the objects that the client read to those that may be sent, and names the first one that was not shown as
// it is.
func (s shown) covers(infos kube.ResourceList, key Key, sends contents) (hidden string) {
	left := make(map[string][]digest)
	for _, e := range s.entries {
		at := place(schema.FromAPIVersionAndKind(e.APIVersion, e.Kind).GroupKind(), e.Namespace, e.Name)
		left[at] = append(left[at], digestOfFields(e.Fields, key))
	}
	for _, info := range infos {
		sum := digestOf(info, key)
		kind := info.Mapping.GroupVersionKind.GroupKind()
		// A manifest can leave out the namespace, and the client never does.
		where := []string{place(kind, info.Namespace, info.Name)}
		if info.Namespace == key.Namespace {
			where = append(where, place(kind, "", info.Name))
		}
		found := false
		for _, at := range where {
			if i := slices.Index(left[at], sum); i >= 0 && !found {
				left[at], found = slices.Delete(left[at], i, i+1), true
			}
		}
		if !found {
			return objectName(info)
		}
		sends.add(placeOf(info), sum)
	}
	for _, e := range s.entries { // Something was shown that would not be sent.
		if at := place(schema.FromAPIVersionAndKind(e.APIVersion, e.Kind).GroupKind(), e.Namespace, e.Name); len(left[at]) != 0 {
			return e.Kind + "/" + e.Name
		}
	}
	return ""
}

func digestOf(info *resource.Info, key Key) digest {
	fields, err := plain(info.Object)
	if err != nil {
		return digest{}
	}
	return digestOfFields(fields, key)
}

// digestOfFields is the content of an object without what Helm and its client add to each: where it is, and whose.
func digestOfFields(fields map[string]any, key Key) digest {
	out := maps.Clone(fields)
	if metadata, ok := out["metadata"].(map[string]any); ok {
		metadata = maps.Clone(metadata)
		delete(metadata, "namespace") // Its place has it.
		for group, marks := range map[string]map[string]string{"labels": {managedBy: "Helm"}, "annotations": {releaseName: key.Name, releaseNamespace: key.Namespace}} {
			texts, ok := metadata[group].(map[string]any)
			if !ok {
				if metadata[group] == nil {
					delete(metadata, group)
				}
				continue
			}
			texts = maps.Clone(texts)
			for name, text := range marks {
				if texts[name] == text {
					delete(texts, name)
				}
			}
			if metadata[group] = texts; len(texts) == 0 {
				delete(metadata, group)
			}
		}
		out["metadata"] = metadata
	}
	body, err := json.Marshal(sameNumbers(out))
	if err != nil {
		return digest{}
	}
	return sha256.Sum256(body)
}

// sameNumbers writes each number in one way: a manifest keeps its digits, and the client reads them.
func sameNumbers(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, inner := range v {
			out[name] = sameNumbers(inner)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, inner := range v {
			out[i] = sameNumbers(inner)
		}
		return out
	case json.Number:
		if n, err := strconv.ParseInt(v.String(), 10, 64); err == nil {
			return n
		}
		if n, err := strconv.ParseFloat(v.String(), 64); err == nil {
			if whole := int64(n); float64(whole) == n && n < 1<<53 && n > -1<<53 {
				return whole
			}
			return n
		}
		return v.String()
	}
	return value
}

// coverage is the check that everything is shown, for each manifest and each hook that Helm will read.
type coverage struct {
	odd    bool
	hidden string
}

func (s coverage) check() check {
	out := check{id: "shape", state: pass, blocks: true, text: "Every object is shown."}
	if s.odd {
		out.state, out.text = fail, "A document is a list in disguise, or is no object. It can hide others."
	} else if s.hidden != "" {
		out.state, out.text = fail, s.hidden+" is not what the document shows."
	}
	return out
}

// unplanned names an object that a run would send and that its plan does not have, with this content.
func (p *plan) unplanned(infos ...*resource.Info) string {
	for _, info := range infos {
		if !slices.Contains(p.sends[placeOf(info)], digestOf(info, p.key)) {
			return objectName(info)
		}
	}
	return ""
}

// sending is the one object that requests are for.
type sending struct {
	path, name string
	// contents are those that a creation can have.
	contents []digest
	key      Key
	// ours says that it is an object of a manifest: a deletion needs the marks of the release.
	ours bool
}

func sentAs(info *resource.Info, key Key, contents ...digest) *sending {
	at := info.Mapping.Resource
	path := "/api/" + at.Version + "/"
	if at.Group != "" {
		path = "/apis/" + at.Group + "/" + at.Version + "/"
	}
	if info.Mapping.Scope.Name() == meta.RESTScopeNameNamespace {
		path += "namespaces/" + info.Namespace + "/"
	}
	return &sending{path: path + at.Resource, name: info.Name, contents: contents, key: key}
}

// allows says whether a write is for the object that was announced. The address of a cluster can have a path of its own.
func (s *sending) allows(req *http.Request, body []byte) bool {
	path := strings.TrimSuffix(req.URL.Path, "/")
	whole := req.Method == http.MethodPost || req.Method == http.MethodPatch && strings.Contains(req.Header.Get("Content-Type"), "apply-patch")
	if req.Method != http.MethodPost {
		return strings.HasSuffix(path, s.path+"/"+s.name) && (!whole || s.holds(body))
	}
	return strings.HasSuffix(path, s.path) && s.holds(body)
}

func (s *sending) holds(body []byte) bool {
	fields, err := numbers(body)
	if err != nil {
		return false
	}
	metadata, _ := fields["metadata"].(map[string]any)
	return metadata["name"] == s.name && slices.Contains(s.contents, digestOfFields(fields, s.key))
}
