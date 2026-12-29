package manifests

import (
	"crypto/sha256"
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

// Hook is what tells a hook of a chart from the others of its revision. Many charts give a hook another name each time
// they are rendered. Then only its template still says which one it is.
type Hook struct {
	// Object is its kind and its name, with the group and the namespace that its own text says.
	Object
	// From is its kind, template and events. It is empty where nobody knows the template.
	From Digest
	// Body is its object without its own name. A name that it uses elsewhere is part of what it does.
	Body Digest
}

func NewHook(kind, name, template string, events []string, text string) Hook {
	out := Hook{Object: Object{Kind: kind, Name: name}}
	if template != "" {
		out.From = sha256.Sum256([]byte(strings.Join(append([]string{kind, template}, slices.Sorted(slices.Values(events))...), "\x00")))
	}
	body, object := nameless(strings.TrimSpace(text))
	if out.Body = sha256.Sum256(body); object.Kind == kind && object.Name == name {
		out.Object = object
	}
	return out
}

// nameless answers the object of a text without its name, and which one it is. Where it holds no single object it answers the text itself.
func nameless(text string) ([]byte, Object) {
	found, skipped, _ := new(Parser).Read([]byte(text))
	if len(found) != 1 || skipped != 0 {
		return []byte(text), Object{}
	}
	fields := maps.Clone(found[0].Fields)
	if metadata, ok := fields["metadata"].(map[string]any); ok {
		metadata = maps.Clone(metadata)
		delete(metadata, "name")
		fields["metadata"] = metadata
	}
	body, err := json.Marshal(fields)
	if err != nil {
		return []byte(text), found[0].Object
	}
	return body, found[0].Object
}

// Renamed answers which older hook each newer one is, by their places, for those that have another name now. One
// template can make several hooks. They are told apart by their order, and only where it made as many before.
func Renamed(older, newer []Hook) map[int]int {
	left := func(of, others []Hook) map[Digest][]int {
		names := make(map[string]bool, len(others))
		for _, h := range others {
			names[h.Kind+"/"+h.Name] = true
		}
		out := make(map[Digest][]int)
		for i, h := range of {
			if h.From != (Digest{}) && !names[h.Kind+"/"+h.Name] {
				out[h.From] = append(out[h.From], i)
			}
		}
		return out
	}
	before, out := left(older, newer), make(map[int]int)
	for from, places := range left(newer, older) {
		if former := before[from]; len(former) == len(places) {
			for i, place := range places {
				out[place] = former[i]
			}
		}
	}
	return out
}
