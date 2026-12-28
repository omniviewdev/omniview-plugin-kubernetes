package manifests

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// What may be told of a manifest.
//
// Nothing marks a value as secret, so the place of a value decides, and the place alone:
//
//  1. A value is told only from a typed field of a built-in kind (rules.go), and only when it has
//     the shape of that field: an image, a count, a port, a quantity, a word of the Kubernetes API.
//     Of a kind that is not listed there only numbers, switches and empty values are told, and which object a reference means. The
//     labels of the object itself are told where Masker.Labels says so.
//  2. Everything else says only that it changed: Secret data, ConfigMap data, environment values,
//     arguments, annotations, and every value without a type.
//  3. The name of a field that a template or a person chose is told where Kubernetes makes names public
//     (keys of data, labels and annotations, variables), and not when it looks random.
//  4. No value is compared with a known secret. A field that is hidden because it equals one would
//     confirm a guess, and a field can hold a password if a template puts one there: images,
//     names, ports, sizes and standard labels are shown as stored, and the page has to say so.
//  5. When a document could not be judged, no value of what it came with is told.
const (
	HiddenText = "<hidden>"
	// ByContent is the end of a name that a tool made of the content of its object, and ByOther that of one that is made of another content.
	// A digest is never told, since a guess can be tried against it. No name of Kubernetes has such an end.
	ByContent, ByOther = "-<digest>", "-<other digest>"
	Withheld           = "Details withheld."

	maxName = 253
)

// ByContentOf is the end of a name where the files have more than one content for it.
func ByContentOf(n int) string { return fmt.Sprintf("-<digest %d>", n) }

var contentMark = regexp.MustCompile(`-<(?:other )?digest(?: [0-9]+)?>`)

// Masker applies the rules. A closed one tells no value.
type Masker struct {
	Closed bool
	// Labels tells the value of every label whose name does not speak of a secret and that does not look random. Without it that is
	// so for the standard ones alone. It is for manifests that a person wrote: a chart puts values into its labels.
	Labels bool
}

// anyLabel is the rule of a label that nobody defined.
var anyLabel = &rule{show: func(value any) (string, bool) {
	text, ok := labelRule.show(value)
	return text, ok && Tellable(text)
}}

// field is the rule of a named place.
func (m Masker) field(r *rule, name string) *rule {
	own := r.field(name)
	if own == nil && r != nil && r.rest != nil {
		if refName.MatchString(name) {
			return refRule
		}
		if SecretName(name) || slices.Contains(closedNames, PlainName(name)) {
			return untold
		}
		if name == "labels" || name == "matchLabels" || name == "nodeSelector" {
			return innerLabels
		}
		return r.rest
	}
	if own != nil || !m.Labels || r != labelsRule && r != ownLabels || SecretName(name) {
		return own
	}
	return anyLabel
}

// inside is the rule of a group, which its own name can narrow: a text beside `name: password` is one.
func (m Masker) inside(r *rule, groups ...map[string]any) *rule {
	if r != openRule {
		return r
	}
	for _, group := range groups {
		for _, by := range []string{"name", "key", "id", "field", "property"} {
			if name, _ := group[by].(string); name != "" && SecretName(name) {
				return besideSecret
			}
		}
	}
	return r
}

var plainName = regexp.MustCompile(`^[/._]{0,2}[A-Za-z0-9]([A-Za-z0-9._/-]*[A-Za-z0-9])?$`)

// Tellable answers whether a name that a template or a person chose may be told. It looks at nothing but the name.
func Tellable(name string) bool {
	return len(name) <= maxName && plainName.MatchString(name) &&
		!slices.ContainsFunc(strings.FieldsFunc(name, func(r rune) bool { return strings.ContainsRune("._/-", r) }), random)
}

// random is a guess about a word that nobody would type as a name, such as an access key or a digest.
func random(word string) bool {
	return len(word) > 32 || len(word) >= 6 && strings.ContainsAny(word, "0123456789") && strings.ContainsFunc(word, unicode.IsLetter)
}

// show answers the text of a value in a place whose rule allows it.
func (m Masker) show(r *rule, value any) (string, bool) {
	if r == given {
		return r.show(value) // The answer names the object anyway.
	}
	if r == nil || m.Closed {
		return "", false
	}
	if text, ok := value.(string); ok && strings.Contains(text, "digest") {
		if name := contentMark.ReplaceAllString(text, ""); name != text {
			_, ok = m.show(r, name)
			return text, ok
		}
	}
	if r.show != nil {
		return r.show(value)
	}
	switch v := value.(type) {
	case nil:
		return "null", r.known()
	case map[string]any:
		return "{}", len(v) == 0 && r.known()
	case []any:
		if len(v) == 0 {
			return "[]", r.known()
		}
		texts := make([]string, len(v))
		for i, item := range v {
			text, ok := m.show(r.items, item)
			if !ok || r.items.show == nil {
				return "", false
			}
			texts[i] = text
		}
		text := strings.Join(texts, ", ")
		return text, len(text) <= 2*maxName
	}
	return "", false
}

// Mask answers the same object with everything that may not be told replaced, and counts that. A place without
// rules is replaced whole, so nothing says what it holds or how much.
func (m Masker) Mask(object Object, fields map[string]any, hidden *int) any {
	return m.mask(ruleFor(object), fields, hidden)
}

func (m Masker) mask(r *rule, value any, hidden *int) any {
	switch v := value.(type) {
	case map[string]any:
		if len(v) != 0 && r != nil && (r.fields != nil || r.free) {
			r = m.inside(r, v)
			out := make(map[string]any, len(v))
			unnamed := 0
			for _, name := range SortedNames(v) {
				label := name
				if !r.names(name) {
					unnamed++
					*hidden++
					label = "<hidden name " + strconv.Itoa(unnamed) + ">"
				}
				out[label] = m.mask(m.field(r, name), v[name], hidden)
			}
			return out
		}
	case []any:
		if len(v) != 0 && r != nil && r.items != nil {
			out := make([]any, len(v))
			for i, item := range v {
				out[i] = m.mask(r.items, item, hidden)
			}
			return out
		}
	}
	if _, ok := m.show(r, value); ok {
		return value
	}
	*hidden++
	return HiddenText
}

func SortedNames(fields map[string]any) []string {
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// Redacted says that a value holds something that an answer here hid. Whoever writes it back would replace
// a secret with the word that stands for it.
func Redacted(value any) bool {
	switch v := value.(type) {
	case string:
		return strings.Contains(v, HiddenText)
	case []any:
		for _, item := range v {
			if Redacted(item) {
				return true
			}
		}
	case map[string]any:
		for name, item := range v {
			if strings.HasPrefix(name, "<hidden name ") || Redacted(item) {
				return true
			}
		}
	}
	return false
}
