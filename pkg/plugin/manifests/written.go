package manifests

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

// maxWritten is how many places of one program are told.
const maxWritten = 20

// Written answers the places of an object that a program wrote, by their names and never with a value. What belongs to the
// state of the object is left out. more is how many there are beyond.
func Written(object Object, by Writer) (places []string, more int) {
	seen := make(map[string]bool)
	var walk func(path string, r *rule, fields map[string]any, depth int)
	walk = func(path string, r *rule, fields map[string]any, depth int) {
		inside := false
		for _, key := range slices.Sorted(maps.Keys(fields)) {
			kind, name, _ := strings.Cut(key, ":")
			next, _ := fields[key].(map[string]any)
			switch {
			case path == "" && key == "f:status", key == ".":
			case kind == "f":
				label := name
				if r == nil || !r.names(name) {
					label = hiddenName
				}
				inside = true
				if at := join(path, label); depth < maxDepth && !skipped(path, name) {
					walk(at, Masker{}.field(r, name), next, depth+1)
				}
			case kind == "k": // An item of a list, by what tells it from the others.
				inside = true
				if depth < maxDepth {
					walk(path+"["+itemName(r, name)+"]", r.item(), next, depth+1)
				}
			}
			// What begins with `v:` is a value of a list, and is told as the list.
		}
		if inside || path == "" || seen[path] {
			return
		}
		if seen[path] = true; len(places) < maxWritten {
			places = append(places, path)
		} else {
			more++
		}
	}
	walk("", ruleFor(object), by.Fields, 0)
	return places, more
}

// skipped are the marks that kubectl and the controller of a Deployment keep for themselves.
func skipped(path, name string) bool {
	return path == "metadata.annotations" && (name == "kubectl.kubernetes.io/last-applied-configuration" || name == "deployment.kubernetes.io/revision")
}

// itemName tells an item only of a list that is known: in a custom object its name can say what nobody should read.
func itemName(list *rule, keys string) string {
	var by map[string]any
	if list.item() == nil || json.Unmarshal([]byte(keys), &by) != nil {
		return hiddenName
	}
	name, ok := by["name"].(string)
	if !ok || !Tellable(name) {
		return hiddenName
	}
	return name
}
