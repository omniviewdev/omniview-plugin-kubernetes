package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	apimeta "k8s.io/apimachinery/pkg/api/meta"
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
// The dry run names the version of the object the preview read as the one condition of
// its patch. The cluster refuses it as a conflict when the object has changed since, and
// the preview reads again, so the difference is always the one between the object the
// cluster patched and the result of the patch. The preview states that version as its
// revision, and a write that is given it back has the same condition (native_patch.go).
// The condition holds the object and not the cluster's rules: admission and defaulting
// run again at the write. A preview warns when its dry run changed more than the patch
// sets.
//
// Nothing here can write. The one call that changes anything if it is not a dry run
// is the Patch in previewPatch, its options are fixed there, and no caller can pass
// others. A backend that does not honour a dry run must not declare a preview: the
// API server of a cluster does from 1.13 (the plugin offers a preview from 1.18, see
// native_release.go), an emulator may not.
//
// None of what the cluster writes in free text is shown. A change shows its values at the
// paths the patch sets, and its path alone for anything else the dry run changed, and a
// refusal is a sentence of the plugin's, chosen by the reason the cluster gave. What a
// policy, a webhook or a default writes can quote an object, a value or a secret, and a
// preview is shown to people, logs and agents.

// patchClient is what a preview needs of the typed client of one kind: the client the
// write uses, so that the preview reads and patches through the same transport.
type patchClient[T runtime.Object] interface {
	Get(ctx context.Context, name string, options metav1.GetOptions) (T, error)
	Patch(ctx context.Context, name string, patchType types.PatchType, data []byte, options metav1.PatchOptions, subresources ...string) (T, error)
}

// previewConflictRetries is how many times a preview reads the object again and sends its
// dry run again, when the cluster says the object has changed since the read: the dry run
// is sent once, and at most this many times more.
const previewConflictRetries = 3

// otherVersionMessage is what a preview that is asked for a revision says when the object
// it reads is at another.
const otherVersionMessage = "The object has changed since the version this preview was asked for."

// beyondPatchWarning is what a preview says when its dry run changed something outside the
// paths the patch sets.
const beyondPatchWarning = "The cluster's dry run changes more than the action sets, by an admission policy or a default."

// previewPatch is the dry run of the patch an action sends to the object called name.
// It reads the object, sends the patch with DryRun=All, and lists what differs between
// the two as changes.
//
// The dry run names the version of the object that was read. When the cluster answers
// that the object has changed since (a conflict), the object is read again and the dry
// run is sent again, at most previewConflictRetries times, and then the preview is a
// CONFLICT error. A conflict is not a blocker: it does not say the change cannot be
// made, only that it could not be seen. A preview that is asked for a revision is a
// CONFLICT error too when the object it reads is at another.
//
// An answer that says the patch cannot be applied as asked, the cluster's Forbidden
// (access rules or an admission policy) and Invalid (a validation, or a replaced
// incarnation), is what stops the run, and is a blocker of the preview: data, and not
// an error. Any other failure is an error, because the preview then cannot say. A
// preview takes the read of the object as well as the patch, which the write does not.
//
// A change shows values at the paths the patch sets (previewValues) and nowhere else.
func previewPatch[T runtime.Object](
	ctx context.Context, objects patchClient[T], gvr schema.GroupVersionResource, name string,
	patchType types.PatchType, patch nativePatch, beyond ...func(before T) []string,
) (sdkaction.Preview, error) {
	rule, err := previewValues(gvr, patch)
	if err != nil {
		return sdkaction.Preview{}, err
	}
	for retries := 0; ; retries++ {
		before, err := objects.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return sdkaction.Preview{}, fmt.Errorf("failed to read %s %s for a dry run: %w", gvr.Resource, name, err)
		}
		version, err := resourceVersionOf(before)
		if err != nil {
			return sdkaction.Preview{}, err
		}
		if patch.revision != nil && *patch.revision != version {
			return sdkaction.Preview{}, &resource.ResourceOperationError{Code: "CONFLICT", Message: otherVersionMessage}
		}
		after, err := objects.Patch(ctx, name, patchType, patch.dryRun(version), metav1.PatchOptions{DryRun: []string{metav1.DryRunAll}})
		if err == nil {
			changes, err := objectChanges(before, after, rule)
			if err != nil {
				return sdkaction.Preview{}, err
			}
			paths, err := patch.paths()
			if err != nil {
				return sdkaction.Preview{}, err
			}
			var warnings []string
			if changesBeyond(changes, paths) {
				warnings = []string{beyondPatchWarning}
			}
			for _, say := range beyond {
				warnings = append(warnings, say(before)...)
			}
			return boundedPreview(changes, version, warnings...)
		}
		if apierrors.IsConflict(err) {
			if retries < previewConflictRetries {
				continue
			}
			return sdkaction.Preview{}, &resource.ResourceOperationError{Code: "CONFLICT", Message: refusedAsConflict, Err: err}
		}
		if blocker, refused := dryRunRefusal(err); refused {
			return sdkaction.Preview{Blockers: []string{blocker}}, nil
		}
		return sdkaction.Preview{}, fmt.Errorf("failed to dry-run the patch of %s %s: %w", gvr.Resource, name, err)
	}
}

// changesBeyond reports whether a change is at none of the paths a patch sets, nor below one.
func changesBeyond(changes []sdkaction.Change, paths []string) bool {
	return slices.ContainsFunc(changes, func(change sdkaction.Change) bool {
		return !slices.ContainsFunc(paths, func(path string) bool {
			rest, under := strings.CutPrefix(change.Path, path)
			return under && (rest == "" || rest[0] == '/')
		})
	})
}

func resourceVersionOf(object runtime.Object) (string, error) {
	meta, err := apimeta.Accessor(object)
	if err != nil {
		return "", fmt.Errorf("failed to read the version of an object for a dry run: %w", err)
	}
	return meta.GetResourceVersion(), nil
}

// valueRule says where a diff shows values.
type valueRule interface {
	// shows reports whether the change at a path carries the values it changes from and to.
	shows(path string) bool
	// leadsToShown reports whether a path has a path below it that shows values, so that an
	// object that is added or removed whole there is listed by its members, and the change
	// that shows values is a change of its own.
	leadsToShown(path string) bool
}

// patchValues is the rule of a preview: values at the paths the patch sets, and at no other.
// The zero value shows none, and is the rule of a kind whose values are never shown.
type patchValues struct {
	set     map[string]struct{}
	leading map[string]struct{}
}

// valuesAt is the rule that shows values at the given paths, which are JSON Pointers.
func valuesAt(paths []string) patchValues {
	rule := patchValues{set: make(map[string]struct{}, len(paths)), leading: map[string]struct{}{}}
	for _, path := range paths {
		rule.set[path] = struct{}{}
		for i := 1; i < len(path); i++ {
			if path[i] == '/' {
				rule.leading[path[:i]] = struct{}{}
			}
		}
	}
	return rule
}

func (r patchValues) shows(path string) bool {
	_, set := r.set[path]
	return set
}

func (r patchValues) leadsToShown(path string) bool {
	_, leading := r.leading[path]
	return leading
}

// previewValues is the rule of the values of a preview of a patch: the values of the paths the
// patch sets, because they are what the action asks for, and no value for anything else the
// dry run changes (a default the server fills in, what a policy adds, a counter a controller
// keeps), because the action did not ask for it and what it holds is not the action's to show.
// A kind whose history declaration is sensitive shows no value at all.
func previewValues(gvr schema.GroupVersionResource, patch nativePatch) (valueRule, error) {
	if withholdsValues(gvr) {
		return patchValues{}, nil
	}
	paths, err := patch.paths()
	if err != nil {
		return nil, err
	}
	return valuesAt(paths), nil
}

// withholdsValues reports whether the history declaration of a kind says that what it
// holds is never shown: Secrets and ConfigMaps, as facts.History declares.
func withholdsValues(gvr schema.GroupVersionResource) bool {
	policy := facts.History(gvr.Group, gvr.Resource)
	return policy != nil && policy.Sensitive
}

// The sentences of a refusal. Each is the plugin's own, chosen by what the cluster says it
// refused as, and the words of the cluster are in none: a policy or a webhook writes its
// message as it likes, and it can quote the object, a value of it or a secret, which a
// preview must not carry to a person, a log or an agent.
const (
	refusedByAccessRules = "The cluster's access rules forbid this change."
	refusedByPolicy      = "An admission policy of the cluster denied this change."
	refusedAsForbidden   = "The cluster forbids this change."
	// refusedAsInvalid starts the sentence of a change that is not valid, which goes on with
	// the fields the cluster names (invalidSentence).
	refusedAsInvalid = "The cluster found this change invalid"
)

// refusedFieldsListed is the most fields the sentence of an invalid change names.
const refusedFieldsListed = 3

// safeFieldPath is a field the cluster names, as a path of the fields of an object, in the
// characters a path has: names, indexes, and the keys of maps such as a label.
var safeFieldPath = regexp.MustCompile(`^[A-Za-z0-9_./\[\]-]{1,64}$`)

// causeKinds is the plugin's word for each kind of fault the API server defines
// (metav1.CauseType). A kind that is not one of them, which a webhook can make up, has none.
var causeKinds = map[metav1.CauseType]string{
	metav1.CauseTypeFieldValueNotFound:     "not found",
	metav1.CauseTypeFieldValueRequired:     "required",
	metav1.CauseTypeFieldValueDuplicate:    "duplicate",
	metav1.CauseTypeFieldValueInvalid:      "invalid value",
	metav1.CauseTypeFieldValueNotSupported: "not supported",
	metav1.CauseTypeForbidden:              "forbidden",
	metav1.CauseTypeTooLong:                "too long",
	metav1.CauseTypeTooMany:                "too many",
}

// dryRunRefusal is the blocker for an answer that says the request cannot be applied as
// asked, and false for any other failure. The blocker is a sentence of the plugin's, chosen
// by what the answer says it is: an admission denial, which the API server words in a way
// that says so (deniedByAdmission); otherwise by its reason, where Forbidden says who
// refused when the API server says it in its own words (forbiddenSentence), and Invalid
// names the fields the cluster lists, with the kind of fault it gave them (invalidSentence).
// The message of the cluster, and anything else it wrote in free text, is in no blocker.
func dryRunRefusal(err error) (string, bool) {
	var status metav1.Status
	var carrier apierrors.APIStatus
	if errors.As(err, &carrier) {
		status = carrier.Status()
	}
	switch {
	case deniedByAdmission(status.Message):
		return refusedByPolicy, true
	case apierrors.IsForbidden(err):
		return forbiddenSentence(status.Message), true
	case apierrors.IsInvalid(err):
		return invalidSentence(status.Details), true
	}
	return "", false
}

// deniedByAdmission reports whether the message of an answer says that an admission policy
// or a webhook denied the request. The message is only read, never shown. The API server
// words its own denials in one way: a policy, validating or mutating, "denied request: ",
// and a webhook "denied the request", after the name of the webhook it puts in front.
// The reason and the code of such an answer are the policy's or the webhook's to choose, and
// are not the same from one to another (a policy that gives none is answered as invalid, a
// webhook that gives none as a bad request), so that they say nothing of who refused.
func deniedByAdmission(message string) bool {
	return strings.Contains(message, " denied request: ") ||
		(strings.Contains(message, `admission webhook "`) && strings.Contains(message, `" denied the request`))
}

// forbiddenSentence is the sentence for a change the cluster forbids, once an admission denial
// has been told apart. The message is only read, never shown, and for one thing: the API server
// words a refusal of the access rules in a way that says so, that a user cannot patch a
// resource. Anything else (a quota, a server that words its refusals otherwise) is the plain
// sentence.
func forbiddenSentence(message string) string {
	if strings.Contains(message, " cannot patch resource ") {
		return refusedByAccessRules
	}
	return refusedAsForbidden
}

// invalidSentence is the sentence for a change the cluster finds invalid: the fields it
// names, at most refusedFieldsListed of them and as many as fit the bytes of a blocker, each
// once and with the plugin's word for the kind of fault it gave it. The fields are read from
// the causes of the answer, and never their messages. A field that is not a path is left out.
func invalidSentence(details *metav1.StatusDetails) string {
	if details == nil {
		return refusedAsInvalid + "."
	}
	var named []string
	size := len(refusedAsInvalid) + len(": ") + len(".")
	for _, cause := range details.Causes {
		entry, ok := causeEntry(cause)
		if !ok || slices.Contains(named, entry) {
			continue
		}
		added := len(entry)
		if len(named) != 0 {
			added += len(", ")
		}
		if len(named) == refusedFieldsListed || size+added > sdkaction.MaxPreviewTextBytes {
			break
		}
		named = append(named, entry)
		size += added
	}
	if len(named) == 0 {
		return refusedAsInvalid + "."
	}
	return refusedAsInvalid + ": " + strings.Join(named, ", ") + "."
}

// causeEntry is a field a cause names, with the plugin's word for its kind of fault when it
// has one, and false for a cause that names no field the plugin can say.
func causeEntry(cause metav1.StatusCause) (string, bool) {
	if !safeFieldPath.MatchString(cause.Field) {
		return "", false
	}
	if kind, known := causeKinds[cause.Type]; known {
		return cause.Field + " (" + kind + ")", true
	}
	return cause.Field, true
}

// hiddenRune reports whether a character draws nothing, or draws other characters
// differently: a control character, or a format character (Unicode category Cf), which
// are the bidirectional overrides, embeddings and isolates, the zero-width spaces and
// joiners, and the byte order mark. Nothing a preview shows holds one, so that a path or a
// value cannot say more than it reads.
func hiddenRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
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
func objectChanges(before, after runtime.Object, rule valueRule) ([]sdkaction.Change, error) {
	was, err := previewDocument(before)
	if err != nil {
		return nil, err
	}
	now, err := previewDocument(after)
	if err != nil {
		return nil, err
	}
	return appendChanges(nil, "", was, now, rule), nil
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
// lengths. A change carries its values only where the rule shows them, and an object that
// is added or removed whole is listed by its members when the rule shows a path below it
// (appendOneSided).
func appendChanges(changes []sdkaction.Change, path string, before, after any, rule valueRule) []sdkaction.Change {
	switch was := before.(type) {
	case map[string]any:
		if now, ok := after.(map[string]any); ok {
			for _, name := range memberNames(was, now) {
				member := path + "/" + pointerEscaper.Replace(name)
				old, inBefore := was[name]
				value, inAfter := now[name]
				switch {
				case !inAfter:
					changes = appendOneSided(changes, member, sdkaction.ChangeRemove, old, rule)
				case !inBefore:
					changes = appendOneSided(changes, member, sdkaction.ChangeAdd, value, rule)
				default:
					changes = appendChanges(changes, member, old, value, rule)
				}
			}
			return changes
		}
	case []any:
		if now, ok := after.([]any); ok && len(now) == len(was) {
			for i := range was {
				changes = appendChanges(changes, path+"/"+strconv.Itoa(i), was[i], now[i], rule)
			}
			return changes
		}
	}
	if sameScalar(before, after) {
		return changes
	}
	return append(changes, newChange(path, sdkaction.ChangeReplace, before, after, rule.shows(path)))
}

// appendOneSided appends the change of a member that only one side has: the add of what
// the answer has and the object had not, or the remove of what it had and the answer has
// not. It is one change of the whole value, unless the value is an object with a path
// below it that the rule shows: the patch sets that path, and its change must be one of
// its own, with the path of what came with it listed beside it and not as part of it.
func appendOneSided(changes []sdkaction.Change, path string, op sdkaction.ChangeOp, value any, rule valueRule) []sdkaction.Change {
	if object, isObject := value.(map[string]any); isObject && len(object) != 0 && rule.leadsToShown(path) {
		if op == sdkaction.ChangeAdd {
			return appendChanges(changes, path, map[string]any{}, object, rule)
		}
		return appendChanges(changes, path, object, map[string]any{}, rule)
	}
	if op == sdkaction.ChangeAdd {
		return append(changes, newChange(path, op, nil, value, rule.shows(path)))
	}
	return append(changes, newChange(path, op, value, nil, rule.shows(path)))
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

// newChange is a change with the JSON text of its values, when they are shown.
func newChange(path string, op sdkaction.ChangeOp, before, after any, shown bool) sdkaction.Change {
	change := sdkaction.Change{Path: path, Op: op}
	if !shown {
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
// value longer, and without the characters that draw nothing or draw other text
// differently (hiddenRune): a string of the object can hold them, and JSON does not
// escape them all. The newline that ends the encoding is one of them. The text is empty
// when the value cannot be encoded.
func valueText(value any) string {
	var text bytes.Buffer
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return ""
	}
	return strings.Map(func(r rune) rune {
		if hiddenRune(r) {
			return -1
		}
		return r
	}, text.String())
}

// boundedPreview is the preview of a list of changes within the bounds of the contract.
// A value that does not fit is left out of its change, which then says where and not
// what. A change that does not fit at all, by its path, or past the most changes and
// the most bytes a preview takes, is not shown, and a warning says how many, after the
// warnings given.
func boundedPreview(changes []sdkaction.Change, revision string, warnings ...string) (sdkaction.Preview, error) {
	preview := sdkaction.Preview{Changes: make([]sdkaction.Change, 0, min(len(changes), sdkaction.MaxPreviewChanges)), Warnings: warnings, Revision: revision}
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
			preview.Warnings = append(slices.Clip(warnings), omittedWarning(omitted, len(preview.Changes) > 0))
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
	// A path that draws other text differently is not shown, and is not cleaned: the path
	// without the character names another member of the object.
	if strings.ContainsFunc(change.Path, hiddenRune) {
		return change, false
	}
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
