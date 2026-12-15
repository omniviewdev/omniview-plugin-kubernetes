package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

// The dry run of an action that is one patch of its object (native_patch.go).
//
// A preview sends the patch of the write with a server-side dry run, which the API
// server takes through its whole write path (validation, admission, defaulting) and
// answers without storing the result, and it describes the difference between the
// object as it was and the object the server answered. It is a statement of the
// backend, not a guess about what the write would do.
//
// Nothing here can write. The one call that changes anything if it is not a dry run
// is the Patch in previewPatch, its options are fixed there, and no caller can pass
// others. A backend that does not honour a dry run must not declare a preview: the
// API server of a cluster does, an emulator may not.

// patchClient is what a preview needs of the typed client of one kind: the client the
// write uses, so that the preview reads and patches through the same transport.
type patchClient[T runtime.Object] interface {
	Get(ctx context.Context, name string, options metav1.GetOptions) (T, error)
	Patch(ctx context.Context, name string, patchType types.PatchType, data []byte, options metav1.PatchOptions, subresources ...string) (T, error)
}

// previewPatch is the dry run of the patch an action sends to the object called name.
// It reads the object, sends the patch with DryRun=All, and lists what differs between
// the two as changes.
//
// An answer that says the patch cannot be applied as asked, the cluster's Forbidden
// (a permission or an admission policy) and Invalid (a validation, or a replaced
// incarnation), is what stops the run, and is a blocker of the preview: data, and not
// an error. Any other failure is an error, because the preview then cannot say. A
// preview takes the read of the object as well as the patch, which the write does not.
//
// A kind whose history declaration is sensitive shows paths and not values, in its
// changes and in what the cluster said.
func previewPatch[T runtime.Object](
	ctx context.Context, objects patchClient[T], gvr schema.GroupVersionResource, name string,
	patchType types.PatchType, patch []byte,
) (sdkaction.Preview, error) {
	withheld := withholdsValues(gvr)
	before, err := objects.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return sdkaction.Preview{}, fmt.Errorf("failed to read %s %s for a dry run: %w", gvr.Resource, name, err)
	}
	after, err := objects.Patch(ctx, name, patchType, patch, metav1.PatchOptions{DryRun: []string{metav1.DryRunAll}})
	if err != nil {
		if blocker, refused := dryRunRefusal(err, withheld); refused {
			return sdkaction.Preview{Blockers: []string{blocker}}, nil
		}
		return sdkaction.Preview{}, fmt.Errorf("failed to dry-run the patch of %s %s: %w", gvr.Resource, name, err)
	}
	changes, err := objectChanges(before, after, withheld)
	if err != nil {
		return sdkaction.Preview{}, err
	}
	return boundedPreview(changes)
}

// withholdsValues reports whether the history declaration of a kind says that what it
// holds is never shown: Secrets and ConfigMaps, as facts.History declares.
func withholdsValues(gvr schema.GroupVersionResource) bool {
	policy := facts.History(gvr.Group, gvr.Resource)
	return policy != nil && policy.Sensitive
}

// dryRunRefusal is the blocker for an answer that says the request cannot be applied
// as asked, and false for any other failure. It is the message of the cluster as one
// line, so that a person reads why: a permission, a policy, a field that is not valid.
// For a kind whose values are withheld it is a fixed sentence, because a validation
// message can quote the value it refuses.
func dryRunRefusal(err error, withheld bool) (string, bool) {
	var reason string
	switch {
	case apierrors.IsForbidden(err):
		reason = "forbidden"
	case apierrors.IsInvalid(err):
		reason = "invalid"
	default:
		return "", false
	}
	if withheld {
		return "The cluster refused the change as " + reason + ". Its message is withheld for this sensitive resource type.", true
	}
	var status apierrors.APIStatus
	if errors.As(err, &status) {
		if line := previewLine(status.Status().Message); line != "" {
			return line, true
		}
	}
	return "The cluster refused the change as " + reason + ".", true
}

// previewLine is text from the cluster as one line of a preview: control characters
// and runs of white space become one space, invalid UTF-8 becomes the replacement
// character, and a line over the bound is cut at a character and ends in an ellipsis.
func previewLine(text string) string {
	fields := strings.FieldsFunc(strings.ToValidUTF8(text, "\uFFFD"), func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r)
	})
	line := strings.Join(fields, " ")
	if len(line) <= sdkaction.MaxPreviewTextBytes {
		return line
	}
	cut := sdkaction.MaxPreviewTextBytes - len("…")
	for !utf8.RuneStart(line[cut]) {
		cut--
	}
	return strings.TrimRight(line[:cut], " ") + "…"
}

// previewNoise names, as paths of members, what a diff leaves out: what a server
// writes into every object it updates, and the status, which an update of the object
// itself never writes, so a difference there is another writer's and not the action's.
var previewNoise = [...][]string{
	{"metadata", "managedFields"},
	{"metadata", "resourceVersion"},
	{"metadata", "generation"},
	{"status"},
}

// objectChanges lists the differences between an object and the object the server
// answered for a dry run of a patch, in the order of their paths.
func objectChanges(before, after runtime.Object, withheld bool) ([]sdkaction.Change, error) {
	was, err := previewDocument(before)
	if err != nil {
		return nil, err
	}
	now, err := previewDocument(after)
	if err != nil {
		return nil, err
	}
	return appendChanges(nil, "", was, now, withheld), nil
}

// previewDocument is the JSON document of an object, without the noise of a diff. Its
// numbers keep their text, so that an integer is not rounded.
func previewDocument(object runtime.Object) (map[string]any, error) {
	data, err := json.Marshal(object)
	if err != nil {
		return nil, fmt.Errorf("failed to encode an object for a preview: %w", err)
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var document map[string]any
	if err = decoder.Decode(&document); err != nil {
		return nil, fmt.Errorf("failed to decode an object for a preview: %w", err)
	}
	for _, path := range previewNoise {
		parent := document
		for _, member := range path[:len(path)-1] {
			if parent = asMap(parent[member]); parent == nil {
				break
			}
		}
		delete(parent, path[len(path)-1])
	}
	return document, nil
}

func asMap(value any) map[string]any {
	object, _ := value.(map[string]any)
	return object
}

// pointerEscaper writes a member name as a token of a JSON Pointer (RFC 6901).
var pointerEscaper = strings.NewReplacer("~", "~0", "/", "~1")

// appendChanges appends the differences between two values at a path. Objects are
// compared member by member, and lists of one length element by element. A member that
// is on one side only is one add or one remove of its whole value, and anything else
// that differs is one replace: a scalar, values of different kinds, lists of different
// lengths.
func appendChanges(changes []sdkaction.Change, path string, before, after any, withheld bool) []sdkaction.Change {
	switch was := before.(type) {
	case map[string]any:
		if now, ok := after.(map[string]any); ok {
			for _, name := range memberNames(was, now) {
				member := path + "/" + pointerEscaper.Replace(name)
				old, inBefore := was[name]
				value, inAfter := now[name]
				switch {
				case !inAfter:
					changes = append(changes, newChange(member, sdkaction.ChangeRemove, old, nil, withheld))
				case !inBefore:
					changes = append(changes, newChange(member, sdkaction.ChangeAdd, nil, value, withheld))
				default:
					changes = appendChanges(changes, member, old, value, withheld)
				}
			}
			return changes
		}
	case []any:
		if now, ok := after.([]any); ok && len(now) == len(was) {
			for i := range was {
				changes = appendChanges(changes, path+"/"+strconv.Itoa(i), was[i], now[i], withheld)
			}
			return changes
		}
	}
	if sameScalar(before, after) {
		return changes
	}
	return append(changes, newChange(path, sdkaction.ChangeReplace, before, after, withheld))
}

// memberNames is the names of the members of two objects, each once, in order.
func memberNames(a, b map[string]any) []string {
	names := make([]string, 0, len(a)+len(b))
	for name := range a {
		names = append(names, name)
	}
	for name := range b {
		if _, shared := a[name]; !shared {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

// sameScalar reports whether two values are equal scalars. An object or a list is
// never one, because appendChanges has compared what it can of those.
func sameScalar(a, b any) bool {
	for _, value := range [...]any{a, b} {
		switch value.(type) {
		case map[string]any, []any:
			return false
		}
	}
	return a == b
}

// newChange is a change with the JSON text of its values, when they may be shown.
func newChange(path string, op sdkaction.ChangeOp, before, after any, withheld bool) sdkaction.Change {
	change := sdkaction.Change{Path: path, Op: op}
	if withheld {
		return change
	}
	if op != sdkaction.ChangeAdd {
		change.Before = valueText(before)
	}
	if op != sdkaction.ChangeRemove {
		change.After = valueText(after)
	}
	return change
}

// valueText is the JSON text of a value, without the HTML escapes that only make a
// value longer, and empty when the value cannot be encoded.
func valueText(value any) string {
	var text bytes.Buffer
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return ""
	}
	return string(bytes.TrimSuffix(text.Bytes(), []byte("\n")))
}

// boundedPreview is the preview of a list of changes within the bounds of the contract.
// A value that does not fit is left out of its change, which then says where and not
// what. A change that does not fit at all, by its path, or past the most changes and
// the most bytes a preview takes, is not shown, and a warning says how many.
func boundedPreview(changes []sdkaction.Change) (sdkaction.Preview, error) {
	preview := sdkaction.Preview{Changes: make([]sdkaction.Change, 0, min(len(changes), sdkaction.MaxPreviewChanges))}
	omitted := 0
	for i, change := range changes {
		if len(preview.Changes) == sdkaction.MaxPreviewChanges {
			omitted += len(changes) - i
			break
		}
		shown, ok := shownChange(change)
		if !ok {
			omitted++
			continue
		}
		preview.Changes = append(preview.Changes, shown)
	}
	// The warning takes room of its own in the byte budget, so the changes that
	// fit are found with it in place.
	for {
		if omitted > 0 {
			preview.Warnings = []string{omittedWarning(omitted, len(preview.Changes) > 0)}
		}
		err := preview.Validate()
		if err == nil {
			return preview, nil
		}
		if !errors.Is(err, sdkaction.ErrLimit) || len(preview.Changes) == 0 {
			return sdkaction.Preview{}, fmt.Errorf("a preview broke the bounds of the contract: %w", err)
		}
		preview.Changes = preview.Changes[:len(preview.Changes)-1]
		omitted++
	}
}

// shownChange is a change as the contract admits it: whole, or without its values, or
// not at all.
func shownChange(change sdkaction.Change) (sdkaction.Change, bool) {
	if admitsChange(change) {
		return change, true
	}
	change.Before, change.After = "", ""
	return change, admitsChange(change)
}

func admitsChange(change sdkaction.Change) bool {
	return sdkaction.Preview{Changes: []sdkaction.Change{change}}.Validate() == nil
}

func omittedWarning(omitted int, shown bool) string {
	switch {
	case omitted == 1 && shown:
		return "1 more change is not shown."
	case omitted == 1:
		return "1 change is not shown."
	case shown:
		return strconv.Itoa(omitted) + " more changes are not shown."
	default:
		return strconv.Itoa(omitted) + " changes are not shown."
	}
}
