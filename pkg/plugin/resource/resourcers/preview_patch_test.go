package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	apimeta "k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// serveDryRun makes the fake clientset answer a patch that carries DryRun=All the way an
// API server does: it applies the patch to the stored object, answers with the result,
// and stores nothing. The stock fake applies every patch whatever its options, so without
// this a test could not tell a preview from a write. The object it answers carries what a
// server adds to an object it updates (a generation, a resource version, managed fields),
// which a preview must leave out of its changes. A patch that names a resource version is
// refused with a conflict unless the stored object has that version, as the server refuses
// it. Each admission edits the answer once the patch is applied, as a mutating admission
// policy or a default does, and the server stores nothing of that either. A patch that is
// not a dry run falls through to the stock fake, which stores it: that is a write, and
// requireNoWrite fails on it.
func serveDryRun(kube *fake.Clientset, admissions ...func(runtime.Object)) {
	kube.PrependReactor("patch", "*", func(action k8stesting.Action) (bool, runtime.Object, error) {
		patch := action.(k8stesting.PatchActionImpl)
		if !slices.Equal(patch.PatchOptions.DryRun, []string{metav1.DryRunAll}) {
			return false, nil, nil
		}
		stored, err := kube.Tracker().Get(patch.GetResource(), patch.GetNamespace(), patch.GetName())
		if err != nil {
			return true, nil, err
		}
		current, err := apimeta.Accessor(stored)
		if err != nil {
			return true, nil, err
		}
		var pin struct {
			Metadata struct {
				ResourceVersion string `json:"resourceVersion"`
			} `json:"metadata"`
		}
		if err = json.Unmarshal(patch.GetPatch(), &pin); err != nil {
			return true, nil, err
		}
		if pin.Metadata.ResourceVersion != "" && pin.Metadata.ResourceVersion != current.GetResourceVersion() {
			return true, nil, apierrors.NewConflict(patch.GetResource().GroupResource(), patch.GetName(),
				errors.New("the object has been modified; please apply your changes to the latest version and try again"))
		}
		answer, err := strategicPatched(stored, patch.GetPatch())
		if err != nil {
			return true, nil, err
		}
		for _, admit := range admissions {
			admit(answer)
		}
		meta, err := apimeta.Accessor(answer)
		if err != nil {
			return true, nil, err
		}
		stamp := metav1.Unix(1_700_000_000, 0)
		meta.SetGeneration(meta.GetGeneration() + 1)
		meta.SetResourceVersion("dry-run-answer")
		meta.SetManagedFields([]metav1.ManagedFieldsEntry{{Manager: "omniview", Operation: metav1.ManagedFieldsOperationUpdate, Time: &stamp}})
		return true, answer, nil
	})
}

// strategicPatched is the object a strategic merge patch makes of another, as the stock
// fake computes it.
func strategicPatched(object runtime.Object, patch []byte) (runtime.Object, error) {
	old, err := json.Marshal(object)
	if err != nil {
		return nil, err
	}
	merged, err := strategicpatch.StrategicMergePatch(old, patch, object)
	if err != nil {
		return nil, err
	}
	patched := reflect.New(reflect.TypeOf(object).Elem()).Interface().(runtime.Object)
	return patched, json.Unmarshal(merged, patched)
}

// requireNoWrite fails the test when the clientset received anything but a read or a
// dry-run patch, and when the stored object is not the one the preview started from.
// The clientset records every request it receives, so this is the evidence of what the
// preview sent.
func requireNoWrite(t testing.TB, kube *fake.Clientset, gvr schema.GroupVersionResource, namespace, name string, before runtime.Object) {
	t.Helper()
	for _, action := range kube.Actions() {
		switch action.GetVerb() {
		case "get", "list":
		case "patch":
			patch, ok := action.(k8stesting.PatchActionImpl)
			require.True(t, ok)
			require.Equal(t, []string{metav1.DryRunAll}, patch.PatchOptions.DryRun, "a preview sent a patch that is not a dry run")
			require.Empty(t, patch.PatchOptions.FieldManager+patch.PatchOptions.FieldValidation, "a preview sent options besides DryRun")
			require.Nil(t, patch.PatchOptions.Force)
		default:
			t.Fatalf("a preview made a %s", action.GetVerb())
		}
	}
	stored, err := kube.Tracker().Get(gvr, namespace, name)
	require.NoError(t, err)
	require.Equal(t, before, stored, "a preview changed the stored object")
}

// recordedPatches returns the patches the clientset received, in order.
func recordedPatches(kube *fake.Clientset) []k8stesting.PatchActionImpl {
	var patches []k8stesting.PatchActionImpl
	for _, action := range kube.Actions() {
		if patch, ok := action.(k8stesting.PatchActionImpl); ok {
			patches = append(patches, patch)
		}
	}
	return patches
}

// everyValue is the rule of a diff that shows every value and lists an object that is added or
// removed as one change: the diff whose replay gives the object it was made to.
type everyValue struct{}

func (everyValue) shows(string) bool        { return true }
func (everyValue) leadsToShown(string) bool { return false }

func previewDoc(t testing.TB, text string) any {
	t.Helper()
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var value any
	require.NoError(t, decoder.Decode(&value), text)
	return value
}

func TestAppendChanges(t *testing.T) {
	for _, tc := range []struct {
		name          string
		before, after string
		want          []sdkaction.Change
	}{
		{"a scalar is replaced", `{"spec":{"replicas":3}}`, `{"spec":{"replicas":5}}`,
			[]sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}}},
		{"a member that is new is added", `{"a":{}}`, `{"a":{"b":1}}`,
			[]sdkaction.Change{{Path: "/a/b", Op: sdkaction.ChangeAdd, After: "1"}}},
		{"a whole object that is new is one add", `{"a":1}`, `{"a":1,"b":{"c":"d"}}`,
			[]sdkaction.Change{{Path: "/b", Op: sdkaction.ChangeAdd, After: `{"c":"d"}`}}},
		{"a member that is gone is removed", `{"a":1,"b":2}`, `{"a":1}`,
			[]sdkaction.Change{{Path: "/b", Op: sdkaction.ChangeRemove, Before: "2"}}},
		{"names are escaped as tokens of a pointer, in order", `{"x":{}}`, `{"x":{"kubectl.kubernetes.io/restartedAt":"t","a~b":1}}`,
			[]sdkaction.Change{
				{Path: "/x/a~0b", Op: sdkaction.ChangeAdd, After: "1"},
				{Path: "/x/kubectl.kubernetes.io~1restartedAt", Op: sdkaction.ChangeAdd, After: `"t"`},
			}},
		{"values of different kinds are one replace", `{"a":{"b":1}}`, `{"a":"s"}`,
			[]sdkaction.Change{{Path: "/a", Op: sdkaction.ChangeReplace, Before: `{"b":1}`, After: `"s"`}}},
		{"lists of one length are compared by element", `{"l":[1,2,3]}`, `{"l":[1,9,3]}`,
			[]sdkaction.Change{{Path: "/l/1", Op: sdkaction.ChangeReplace, Before: "2", After: "9"}}},
		{"lists of two lengths are one replace", `{"l":[1,2]}`, `{"l":[1,2,3]}`,
			[]sdkaction.Change{{Path: "/l", Op: sdkaction.ChangeReplace, Before: "[1,2]", After: "[1,2,3]"}}},
		{"objects in a list are compared by member", `{"c":[{"n":"a","v":1}]}`, `{"c":[{"n":"a","v":2}]}`,
			[]sdkaction.Change{{Path: "/c/0/v", Op: sdkaction.ChangeReplace, Before: "1", After: "2"}}},
		{"equal values are no change", `{"a":[1,{"b":null}],"c":"d"}`, `{"c":"d","a":[1,{"b":null}]}`, nil},
		{"a null is a value", `{"a":null}`, `{"a":1}`,
			[]sdkaction.Change{{Path: "/a", Op: sdkaction.ChangeReplace, Before: "null", After: "1"}}},
		{"an integer keeps its digits", `{"n":9007199254740993}`, `{"n":9007199254740994}`,
			[]sdkaction.Change{{Path: "/n", Op: sdkaction.ChangeReplace, Before: "9007199254740993", After: "9007199254740994"}}},
		{"a value is not escaped for HTML", `{"a":""}`, `{"a":"<b>&</b>"}`,
			[]sdkaction.Change{{Path: "/a", Op: sdkaction.ChangeReplace, Before: `""`, After: `"<b>&</b>"`}}},
		{"an empty name is a token", `{}`, `{"":1}`,
			[]sdkaction.Change{{Path: "/", Op: sdkaction.ChangeAdd, After: "1"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := appendChanges(nil, "", previewDoc(t, tc.before), previewDoc(t, tc.after), everyValue{})
			assert.Equal(t, tc.want, got)
		})
	}

	t.Run("values are withheld for a kind that must not show them", func(t *testing.T) {
		got := appendChanges(nil, "", previewDoc(t, `{"data":{"a":"x","b":"y","c":"z"}}`), previewDoc(t, `{"data":{"a":"x","b":"Y","d":"w"}}`), patchValues{})
		assert.Equal(t, []sdkaction.Change{
			{Path: "/data/b", Op: sdkaction.ChangeReplace},
			{Path: "/data/c", Op: sdkaction.ChangeRemove},
			{Path: "/data/d", Op: sdkaction.ChangeAdd},
		}, got)
	})
}

func TestAppendChangesShowsValuesOnlyAtThePathsAPatchSets(t *testing.T) {
	for _, tc := range []struct {
		name          string
		before, after string
		sets          []string
		want          []sdkaction.Change
	}{
		{name: "a value the patch sets is shown, and a value it does not set is not",
			before: `{"spec":{"replicas":3,"note":"a"}}`, after: `{"spec":{"replicas":5,"note":"b"}}`, sets: []string{"/spec/replicas"},
			want: []sdkaction.Change{
				{Path: "/spec/note", Op: sdkaction.ChangeReplace},
				{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"},
			}},
		{name: "a member that is added or removed and that the patch does not set is a path",
			before: `{"a":1,"gone":"x"}`, after: `{"a":1,"new":{"k":"v"}}`, sets: []string{"/a"},
			want: []sdkaction.Change{
				{Path: "/gone", Op: sdkaction.ChangeRemove},
				{Path: "/new", Op: sdkaction.ChangeAdd},
			}},
		{name: "an object that is new is listed by its members when the patch sets a path in it",
			before: `{"a":{}}`, after: `{"a":{"b":{"set":"x","other":"y"},"c":"z"}}`, sets: []string{"/a/b/set"},
			want: []sdkaction.Change{
				{Path: "/a/b/other", Op: sdkaction.ChangeAdd},
				{Path: "/a/b/set", Op: sdkaction.ChangeAdd, After: `"x"`},
				{Path: "/a/c", Op: sdkaction.ChangeAdd},
			}},
		{name: "an object that is gone is listed by its members when the patch sets a path in it",
			before: `{"a":{"b":{"set":"x","other":"y"},"c":"z"}}`, after: `{"a":{}}`, sets: []string{"/a/b/set"},
			want: []sdkaction.Change{
				{Path: "/a/b/other", Op: sdkaction.ChangeRemove},
				{Path: "/a/b/set", Op: sdkaction.ChangeRemove, Before: `"x"`},
				{Path: "/a/c", Op: sdkaction.ChangeRemove},
			}},
		{name: "an object that is new and holds no path the patch sets is one change with no values",
			before: `{"a":1}`, after: `{"a":1,"b":{"c":{"d":"e"}}}`, sets: []string{"/a"},
			want: []sdkaction.Change{{Path: "/b", Op: sdkaction.ChangeAdd}}},
		{name: "a list the patch sets is one value",
			before: `{"l":[1,2]}`, after: `{"l":[1,2,3]}`, sets: []string{"/l"},
			want: []sdkaction.Change{{Path: "/l", Op: sdkaction.ChangeReplace, Before: "[1,2]", After: "[1,2,3]"}}},
		{name: "a path that the patch sets and that is the same is no change",
			before: `{"a":1,"b":2}`, after: `{"a":1,"b":3}`, sets: []string{"/a"},
			want: []sdkaction.Change{{Path: "/b", Op: sdkaction.ChangeReplace}}},
		{name: "a path that is only like one the patch sets is not shown",
			before: `{"spec":{"replicas":3,"replicasets":3}}`, after: `{"spec":{"replicas":4,"replicasets":4}}`, sets: []string{"/spec/replicas"},
			want: []sdkaction.Change{
				{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "4"},
				{Path: "/spec/replicasets", Op: sdkaction.ChangeReplace},
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := appendChanges(nil, "", previewDoc(t, tc.before), previewDoc(t, tc.after), valuesAt(tc.sets))
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestPatchedPaths(t *testing.T) {
	for _, tc := range []struct {
		name, patch string
		want        []string
	}{
		{"a scalar", `{"spec":{"replicas":5}}`, []string{"/spec/replicas"}},
		{"a bool that is false", `{"spec":{"paused":false}}`, []string{"/spec/paused"}},
		{"a name with a slash is escaped as a token", `{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"t"}}}}}`,
			[]string{"/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt"}},
		{"a tilde is escaped as a token", `{"a~b":1}`, []string{"/a~0b"}},
		{"a list is one path", `{"spec":{"l":[{"a":1}]}}`, []string{"/spec/l"}},
		{"a null is a path", `{"spec":{"n":null}}`, []string{"/spec/n"}},
		{"an empty object is a path", `{"spec":{}}`, []string{"/spec"}},
		{"paths are sorted", `{"b":1,"a":{"d":1,"c":2}}`, []string{"/a/c", "/a/d", "/b"}},
		{"nothing set", `{}`, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := patchedPaths([]byte(tc.patch))
			require.NoError(t, err)
			require.Equal(t, tc.want, got)
		})
	}
	for name, patch := range map[string]string{"not JSON": `{"spec":`, "not an object": `[1]`, "a scalar": `3`, "nothing": ``} {
		t.Run(name, func(t *testing.T) {
			_, err := patchedPaths([]byte(patch))
			require.Error(t, err)
		})
	}
}

func TestPreviewChangesLeaveOutWhatTheServerAlwaysWrites(t *testing.T) {
	before := testDeployment("web", "default", 3)
	before.ResourceVersion, before.Generation = "10", 4
	before.Status = appsv1.DeploymentStatus{ObservedGeneration: 4, ReadyReplicas: 3}
	before.ManagedFields = []metav1.ManagedFieldsEntry{{Manager: "kubectl"}}
	after := before.DeepCopy()
	after.ResourceVersion, after.Generation = "11", 5
	after.Status = appsv1.DeploymentStatus{ObservedGeneration: 5, ReadyReplicas: 2} // Another writer's.
	stamp := metav1.Unix(1_700_000_000, 0)
	after.ManagedFields = []metav1.ManagedFieldsEntry{{Manager: "kubectl"}, {Manager: "omniview", Time: &stamp}}

	changes, err := objectChanges(before, after, everyValue{})
	require.NoError(t, err)
	require.Empty(t, changes)

	after.Spec.Replicas = new(int32(5))
	after.Labels = map[string]string{"tier": "web"}
	changes, err = objectChanges(before, after, everyValue{})
	require.NoError(t, err)
	require.Equal(t, []sdkaction.Change{
		{Path: "/metadata/labels", Op: sdkaction.ChangeAdd, After: `{"tier":"web"}`},
		{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"},
	}, changes)
}

func TestBoundedPreview(t *testing.T) {
	pad := func(n int) string { return strconv.Quote(strings.Repeat("v", n-2)) }

	t.Run("the most changes a preview lists, and a warning that says how many are not shown", func(t *testing.T) {
		var changes []sdkaction.Change
		for i := range 100 {
			changes = append(changes, sdkaction.Change{Path: "/c/" + strconv.Itoa(i), Op: sdkaction.ChangeAdd, After: "1"})
		}
		preview, err := boundedPreview(changes, "")
		require.NoError(t, err)
		require.Equal(t, changes[:sdkaction.MaxPreviewChanges], preview.Changes)
		require.Equal(t, []string{"36 more changes are not shown."}, preview.Warnings)
		require.Empty(t, preview.Blockers)
	})
	t.Run("a value that does not fit is left out and its change stays", func(t *testing.T) {
		preview, err := boundedPreview([]sdkaction.Change{{Path: "/big", Op: sdkaction.ChangeReplace, Before: pad(600), After: "1"}}, "")
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/big", Op: sdkaction.ChangeReplace}}, preview.Changes)
		require.Empty(t, preview.Warnings, "a change with its place and no values is shown whole")
	})
	t.Run("a value nested deeper than the contract admits is left out", func(t *testing.T) {
		deep := strings.Repeat("[", 20) + strings.Repeat("]", 20)
		preview, err := boundedPreview([]sdkaction.Change{{Path: "/deep", Op: sdkaction.ChangeAdd, After: deep}}, "")
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/deep", Op: sdkaction.ChangeAdd}}, preview.Changes)
	})
	t.Run("a path the contract does not admit is not shown, and a warning says so", func(t *testing.T) {
		long := "/" + strings.Repeat("p", sdkaction.MaxPreviewPathBytes)
		preview, err := boundedPreview([]sdkaction.Change{
			{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"},
			{Path: long, Op: sdkaction.ChangeAdd, After: "1"},
			{Path: "/b\x00", Op: sdkaction.ChangeAdd, After: "1"},
		}, "")
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"}}, preview.Changes)
		require.Equal(t, []string{"2 more changes are not shown."}, preview.Warnings)

		none, err := boundedPreview([]sdkaction.Change{{Path: long, Op: sdkaction.ChangeAdd}}, "")
		require.NoError(t, err)
		require.Empty(t, none.Changes)
		require.Equal(t, []string{"1 change is not shown."}, none.Warnings)
	})
	t.Run("a path that draws other text differently is not shown, and a warning says so", func(t *testing.T) {
		preview, err := boundedPreview([]sdkaction.Change{
			{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"},
			{Path: "/spec/\u202eevil", Op: sdkaction.ChangeAdd, After: "1"}, // A right-to-left override.
			{Path: "/spec/a\u200bb", Op: sdkaction.ChangeAdd, After: "1"},   // A zero-width space.
			{Path: "/spec/\ufeffa", Op: sdkaction.ChangeAdd},                // A byte order mark.
			{Path: "/spec/a\u2066b", Op: sdkaction.ChangeAdd},               // An isolate.
			{Path: "/spec/a\u0085b", Op: sdkaction.ChangeAdd},               // A control character of the C1 block.
			{Path: "/spec/é世😀", Op: sdkaction.ChangeAdd, After: "1"},        // Letters and symbols of other scripts are paths.
		}, "")
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{
			{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"},
			{Path: "/spec/é世😀", Op: sdkaction.ChangeAdd, After: "1"},
		}, preview.Changes)
		require.Equal(t, []string{"5 more changes are not shown."}, preview.Warnings)
	})
	t.Run("the whole fits the bytes a preview takes, by whole changes", func(t *testing.T) {
		var changes []sdkaction.Change
		for i := range sdkaction.MaxPreviewChanges {
			path := "/" + strconv.Itoa(i) + strings.Repeat("p", 200)
			changes = append(changes, sdkaction.Change{Path: path, Op: sdkaction.ChangeReplace, Before: pad(500), After: pad(500)})
		}
		preview, err := boundedPreview(changes, "")
		require.NoError(t, err)
		require.NotEmpty(t, preview.Changes)
		require.Less(t, len(preview.Changes), len(changes))
		require.Equal(t, changes[:len(preview.Changes)], preview.Changes, "the changes shown are the first ones, whole")
		encoded, err := json.Marshal(preview)
		require.NoError(t, err)
		require.LessOrEqual(t, len(encoded), sdkaction.MaxPreviewBytes)
		require.Equal(t, []string{strconv.Itoa(len(changes)-len(preview.Changes)) + " more changes are not shown."}, preview.Warnings)

		// One change fewer would have left room: the last one shown is the last that fits.
		more := preview
		more.Changes = append(slices.Clone(preview.Changes), changes[len(preview.Changes)])
		require.Error(t, more.Validate())
	})
	t.Run("no change is a preview that says nothing would change", func(t *testing.T) {
		preview, err := boundedPreview(nil, "")
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Empty(t, preview.Warnings)
		require.Empty(t, preview.Blockers)
		encoded, err := json.Marshal(preview)
		require.NoError(t, err)
		require.JSONEq(t, `{"changes":[],"warnings":[],"blockers":[]}`, string(encoded))
	})
}

func TestValueTextShowsNothingThatDrawsOtherText(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value any
		want  string
	}{
		{"a string", "abc", `"abc"`},
		{"HTML is not escaped", "<b>&", `"<b>&"`},
		{"a right-to-left override and a zero-width space are dropped", "a\u202eb\u200bc", `"abc"`},
		{"a byte order mark and an isolate are dropped", "\ufeffa\u2066b\u2069", `"ab"`},
		{"a control character that JSON does not escape is dropped", "a\u0085b\u007fc", `"abc"`},
		{"names and values of an object are cleaned alike", map[string]any{"k\u202e": "v\u200b"}, `{"k":"v"}`},
		{"a number", json.Number("5"), "5"},
		{"letters and symbols of other scripts stay", "é世😀", `"é世😀"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, valueText(tc.value))
		})
	}
}

func TestRefusalSentencesAreDistinctAndAdmittedByTheContract(t *testing.T) {
	seen := map[string]bool{}
	for _, sentence := range []string{refusedByAccessRules, refusedByPolicy, refusedAsForbidden, refusedAsInvalid + "."} {
		require.NoError(t, sdkaction.Preview{Blockers: []string{sentence}}.Validate(), sentence)
		require.False(t, seen[sentence], "two refusals share the sentence %q", sentence)
		seen[sentence] = true
	}
}

func TestDryRunRefusal(t *testing.T) {
	gr := schema.GroupResource{Group: "apps", Resource: "deployments"}
	refused := func(reason metav1.StatusReason, code int32, message string, causes ...metav1.StatusCause) error {
		return &apierrors.StatusError{ErrStatus: metav1.Status{
			Status: metav1.StatusFailure, Code: code, Reason: reason, Message: message, Details: &metav1.StatusDetails{Causes: causes},
		}}
	}
	forbid := func(message string) error { return refused(metav1.StatusReasonForbidden, 403, message) }
	invalid := func(causes ...metav1.StatusCause) error {
		return refused(metav1.StatusReasonInvalid, 422, `Deployment.apps "web" is invalid: secret-value`, causes...)
	}

	t.Run("forbidden says who refused, in a sentence of the plugin", func(t *testing.T) {
		for _, tc := range []struct{ name, message, want string }{
			{"the access rules", `deployments.apps "web" is forbidden: User "viewer" cannot patch resource "deployments" in API group "apps" in the namespace "checkout"`, refusedByAccessRules},
			{"the access rules for a node", `nodes "worker" is forbidden: User "system:serviceaccount:ops:bot" cannot patch resource "nodes" in API group "" at the cluster scope`, refusedByAccessRules},
			{"an admission policy", `deployments.apps "web" is forbidden: ValidatingAdmissionPolicy 'max-replicas' with binding 'max-replicas' denied request: replicas must be at most 8`, refusedByPolicy},
			{"a webhook", `admission webhook "guard.example.com" denied the request: no scaling during the freeze`, refusedByPolicy},
			{"neither", `pods "p" is forbidden: exceeded quota: compute-resources`, refusedAsForbidden},
			{"no message", ``, refusedAsForbidden},
		} {
			t.Run(tc.name, func(t *testing.T) {
				text, ok := dryRunRefusal(forbid(tc.message))
				require.True(t, ok)
				require.Equal(t, tc.want, text)
			})
		}
	})
	t.Run("an admission denial is said as one, whatever reason and code the cluster gives it", func(t *testing.T) {
		const vap = `deployments.apps "web" is forbidden: ValidatingAdmissionPolicy 'max-replicas' with binding 'max-replicas' denied request: replicas must be at most 8`
		for _, tc := range []struct {
			name string
			err  error
		}{
			// A policy that gives no reason of its own is answered as invalid, in a message that says forbidden.
			{"a policy, as the API server answers it by default", refused(metav1.StatusReasonInvalid, 422, vap, metav1.StatusCause{Message: vap})},
			{"a policy with a reason of its own", refused(metav1.StatusReasonForbidden, 403, vap)},
			{"a mutating policy", refused(metav1.StatusReasonForbidden, 403, `policy 'add-label' with binding 'add-label' denied request: no`)},
			{"a policy with no binding", refused(metav1.StatusReasonForbidden, 403, `policy "add-label" denied request: no`)},
			{"a webhook that gives no reason", refused(metav1.StatusReasonUnknown, 400, `admission webhook "guard.example.com" denied the request: no scaling during the freeze`)},
			{"a webhook that says bad request", refused(metav1.StatusReasonBadRequest, 400, `admission webhook "guard.example.com" denied the request: no`)},
			{"a webhook that says invalid", refused(metav1.StatusReasonInvalid, 422, `admission webhook "guard.example.com" denied the request: no`)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				text, ok := dryRunRefusal(tc.err)
				require.True(t, ok)
				require.Equal(t, refusedByPolicy, text)
			})
		}
	})
	t.Run("invalid names the fields and the kind of fault, and not the message of the cluster", func(t *testing.T) {
		text, ok := dryRunRefusal(invalid(
			metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "spec.replicas", Message: "Invalid value: -1: secret-value"},
			metav1.StatusCause{Type: metav1.CauseTypeFieldValueRequired, Field: "spec.template.spec.containers[0].image", Message: "Required value"},
		))
		require.True(t, ok)
		require.Equal(t, "The cluster found this change invalid: spec.replicas (invalid value), spec.template.spec.containers[0].image (required).", text)
	})
	t.Run("a kind of fault is said by the plugin's words for the kinds the API server defines", func(t *testing.T) {
		for kind, want := range map[metav1.CauseType]string{
			metav1.CauseTypeFieldValueNotFound:     "not found",
			metav1.CauseTypeFieldValueRequired:     "required",
			metav1.CauseTypeFieldValueDuplicate:    "duplicate",
			metav1.CauseTypeFieldValueInvalid:      "invalid value",
			metav1.CauseTypeFieldValueNotSupported: "not supported",
			metav1.CauseTypeForbidden:              "forbidden",
			metav1.CauseTypeTooLong:                "too long",
			metav1.CauseTypeTooMany:                "too many",
			"Anything a webhook makes up":          "",
			"":                                     "",
		} {
			text, ok := dryRunRefusal(invalid(metav1.StatusCause{Type: kind, Field: "spec.x"}))
			require.True(t, ok)
			if want == "" {
				require.Equal(t, "The cluster found this change invalid: spec.x.", text, "%q", kind)
			} else {
				require.Equal(t, "The cluster found this change invalid: spec.x ("+want+").", text, "%q", kind)
			}
		}
	})
	t.Run("a field is named once, and only a field that is a path is named", func(t *testing.T) {
		text, ok := dryRunRefusal(invalid(
			metav1.StatusCause{Field: "spec.replicas\nsecret-value"},
			metav1.StatusCause{Field: "spec. replicas"},
			metav1.StatusCause{Field: "spec.\u202ereplicas"},
			metav1.StatusCause{Field: "spec.re\u200bplicas"},
			metav1.StatusCause{Field: "password=secret-value"},
			metav1.StatusCause{Field: `x"y`},
			metav1.StatusCause{Field: ""},
			metav1.StatusCause{Field: strings.Repeat("a", 65)},
			metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "metadata.labels[app.kubernetes.io/name]"},
			metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "metadata.labels[app.kubernetes.io/name]"},
		))
		require.True(t, ok)
		require.Equal(t, "The cluster found this change invalid: metadata.labels[app.kubernetes.io/name] (invalid value).", text)
	})
	t.Run("at most three fields are named, and the sentence is one the contract admits", func(t *testing.T) {
		var causes []metav1.StatusCause
		for _, field := range []string{"a", "b", "c", "d", "e"} {
			causes = append(causes, metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: field})
		}
		text, ok := dryRunRefusal(invalid(causes...))
		require.True(t, ok)
		require.Equal(t, "The cluster found this change invalid: a (invalid value), b (invalid value), c (invalid value).", text)

		// Fields as long as one may be: the sentence keeps the fields that fit the bytes of a blocker, in order.
		long := strings.Repeat("f", 63)
		causes = nil
		for _, last := range []string{"a", "b", "c", "d", "e"} {
			causes = append(causes, metav1.StatusCause{Type: metav1.CauseTypeFieldValueNotSupported, Field: long + last})
		}
		text, ok = dryRunRefusal(invalid(causes...))
		require.True(t, ok)
		require.Equal(t, "The cluster found this change invalid: "+long+"a (not supported), "+long+"b (not supported).", text)
		require.NoError(t, sdkaction.Preview{Blockers: []string{text}}.Validate())
		require.LessOrEqual(t, len(text), sdkaction.MaxPreviewTextBytes)
	})
	t.Run("invalid with nothing to name is the plain sentence", func(t *testing.T) {
		for _, err := range []error{
			&apierrors.StatusError{ErrStatus: metav1.Status{Code: 422, Reason: metav1.StatusReasonInvalid, Message: "secret-value"}},
			invalid(),
			invalid(metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Message: "secret-value"}),
			apierrors.NewInvalid(schema.GroupKind{Group: "apps", Kind: "Deployment"}, "web", nil),
		} {
			text, ok := dryRunRefusal(err)
			require.True(t, ok)
			require.Equal(t, "The cluster found this change invalid.", text)
		}
	})
	t.Run("nothing the cluster wrote is in a sentence", func(t *testing.T) {
		const leak = "hunter2-the-secret"
		words := metav1.StatusDetails{Name: leak, Group: leak, Kind: leak, UID: leak}
		for _, err := range []error{
			&apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden, Message: leak, Details: &words}},
			&apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden, Message: `admission webhook "` + leak + `" denied the request: ` + leak}},
			&apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden, Message: `User "` + leak + `" cannot patch resource "` + leak + `"`}},
			&apierrors.StatusError{ErrStatus: metav1.Status{Code: 422, Reason: metav1.StatusReasonInvalid, Message: leak, Details: &metav1.StatusDetails{
				Name: leak, Causes: []metav1.StatusCause{{Type: metav1.CauseTypeFieldValueInvalid, Field: "spec.x", Message: leak}, {Type: metav1.CauseType(leak), Field: "spec.y", Message: leak}},
			}}},
			apierrors.NewForbidden(gr, leak, errors.New(leak)),
			apierrors.NewInvalid(schema.GroupKind{Group: leak, Kind: leak}, leak, field.ErrorList{field.Invalid(field.NewPath("spec", "replicas"), leak, leak)}),
		} {
			text, ok := dryRunRefusal(err)
			require.True(t, ok)
			require.NotContains(t, text, leak, "%v", err)
			require.NotContains(t, text, "the-secret")
			require.NoError(t, sdkaction.Preview{Blockers: []string{text}}.Validate())
		}
	})
	t.Run("a wrapped answer is the answer", func(t *testing.T) {
		text, ok := dryRunRefusal(errors.Join(errors.New("context"), forbid(`User "u" cannot patch resource "r"`)))
		require.True(t, ok)
		require.Equal(t, refusedByAccessRules, text)
	})
	t.Run("every other failure is one the preview cannot say", func(t *testing.T) {
		for _, err := range []error{
			apierrors.NewNotFound(gr, "web"),
			apierrors.NewConflict(gr, "web", errors.New("changed")),
			apierrors.NewBadRequest(`admission webhook "guard.example.com" does not support dry run`),
			apierrors.NewInternalError(errors.New(`failed calling webhook "guard.example.com": timeout`)),
			apierrors.NewUnauthorized("expired"),
			apierrors.NewInternalError(errors.New("boom")),
			apierrors.NewTooManyRequests("slow", 1),
			apierrors.NewServerTimeout(gr, "patch", 1),
			context.Canceled, context.DeadlineExceeded, errors.New("connection refused"),
		} {
			text, ok := dryRunRefusal(err)
			require.False(t, ok, "%v", err)
			require.Empty(t, text)
		}
	})
}

func TestWithholdsValues(t *testing.T) {
	for gvr, want := range map[schema.GroupVersionResource]bool{
		{Version: "v1", Resource: "secrets"}:                          true,
		{Version: "v1", Resource: "configmaps"}:                       true,
		{Group: "apps", Version: "v1", Resource: "deployments"}:       false,
		{Group: "apps", Version: "v1", Resource: "statefulsets"}:      false,
		{Group: "apps", Version: "v1", Resource: "daemonsets"}:        false,
		{Group: "batch", Version: "v1", Resource: "cronjobs"}:         false,
		{Version: "v1", Resource: "nodes"}:                            false,
		{Group: "example.com", Version: "v1", Resource: "secrets"}:    false, // Another kind that is called secrets.
		{Group: "example.com", Version: "v1", Resource: "configmaps"}: false,
	} {
		require.Equal(t, want, withholdsValues(gvr), gvr.String())
	}
}

func newPreviewDeploymentClient(objects ...runtime.Object) (*fake.Clientset, patchClient[*appsv1.Deployment]) {
	kube := fake.NewSimpleClientset(objects...)
	serveDryRun(kube)
	return kube, kube.AppsV1().Deployments("default")
}

var deploymentsGVR = appsv1.SchemeGroupVersion.WithResource("deployments")

func TestPreviewPatchSendsTheGivenPatchAsADryRunAndNothingElse(t *testing.T) {
	deployment := testDeployment("web", "default", 3)
	deployment.ResourceVersion = "10"
	kube, client := newPreviewDeploymentClient(deployment)
	stored, err := kube.Tracker().Get(deploymentsGVR, "default", "web")
	require.NoError(t, err)
	patch := nativePatch{body: `{"spec":{"replicas":5}}`}

	preview, err := previewPatch(t.Context(), client, deploymentsGVR, "web", k8stypes.StrategicMergePatchType, patch)
	require.NoError(t, err)

	require.Equal(t, sdkaction.Preview{
		Changes:  []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}},
		Revision: "10",
	}, preview)
	require.NoError(t, preview.Validate())
	patches := recordedPatches(kube)
	require.Len(t, patches, 1)
	require.Equal(t, `{"metadata":{"resourceVersion":"10"},"spec":{"replicas":5}}`, string(patches[0].Patch),
		"the patch, and the version of the object that was read as its one precondition")
	require.Equal(t, k8stypes.StrategicMergePatchType, patches[0].PatchType)
	require.Equal(t, "web", patches[0].Name)
	requireNoWrite(t, kube, deploymentsGVR, "default", "web", stored)
	require.Equal(t, []string{"get", "patch"}, verbsOf(kube), "a preview is a read and a dry run, in that order")
}

func verbsOf(kube *fake.Clientset) []string {
	var verbs []string
	for _, action := range kube.Actions() {
		verbs = append(verbs, action.GetVerb())
	}
	return verbs
}

// previewRun is one preview of a scale patch of the Deployment "web", against a cluster
// whose answer to one verb is a failure.
type previewRun struct {
	preview sdkaction.Preview
	err     error
	kube    *fake.Clientset
}

func TestPreviewPatchAnswersOfTheCluster(t *testing.T) {
	gr := schema.GroupResource{Group: "apps", Resource: "deployments"}
	patch := nativePatch{body: `{"spec":{"replicas":5}}`}
	run := func(t *testing.T, verb string, answer error) previewRun {
		t.Helper()
		kube, client := newPreviewDeploymentClient(testDeployment("web", "default", 3))
		kube.PrependReactor(verb, "deployments", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, answer })
		preview, err := previewPatch(t.Context(), client, deploymentsGVR, "web", k8stypes.StrategicMergePatchType, patch)
		return previewRun{preview: preview, err: err, kube: kube}
	}

	t.Run("a dry run the cluster forbids is a blocker, not an error", func(t *testing.T) {
		got := run(t, "patch", apierrors.NewForbidden(gr, "web", errors.New(`User "viewer" cannot patch resource "deployments" in API group "apps" in the namespace "default"`)))
		require.NoError(t, got.err)
		require.Equal(t, sdkaction.Preview{Blockers: []string{refusedByAccessRules}}, got.preview, "the sentence of the plugin, and not the words of the cluster")
		require.NoError(t, got.preview.Validate())
		require.Equal(t, []string{"get", "patch"}, verbsOf(got.kube))
	})
	t.Run("a dry run the cluster finds invalid is a blocker, not an error", func(t *testing.T) {
		got := run(t, "patch", apierrors.NewInvalid(schema.GroupKind{Group: "apps", Kind: "Deployment"}, "web",
			field.ErrorList{field.Invalid(field.NewPath("spec", "replicas"), -1, "must be non-negative")}))
		require.NoError(t, got.err)
		require.Equal(t, sdkaction.Preview{Blockers: []string{"The cluster found this change invalid: spec.replicas (invalid value)."}}, got.preview)
	})
	t.Run("every other failure of the dry run is an error, and is not tried again", func(t *testing.T) {
		for _, answer := range []error{
			apierrors.NewNotFound(gr, "web"),
			apierrors.NewInternalError(errors.New("boom")), apierrors.NewUnauthorized("expired"), context.Canceled,
		} {
			got := run(t, "patch", answer)
			require.ErrorIs(t, got.err, answer)
			require.Equal(t, sdkaction.Preview{}, got.preview)
			require.Equal(t, []string{"get", "patch"}, verbsOf(got.kube), "%v", answer)
			var unknown interface{ ActionOutcomeUnknown() bool }
			require.False(t, errors.As(got.err, &unknown), "nothing was changed, so no outcome is unknown: %v", answer)
		}
	})
	t.Run("a read that fails is an error, and nothing is patched", func(t *testing.T) {
		for _, answer := range []error{apierrors.NewNotFound(gr, "web"), apierrors.NewForbidden(gr, "web", errors.New("no get"))} {
			got := run(t, "get", answer)
			require.ErrorIs(t, got.err, answer)
			require.Equal(t, sdkaction.Preview{}, got.preview)
			require.Equal(t, []string{"get"}, verbsOf(got.kube), "without the object there is no dry run")
		}
	})
	t.Run("a kind whose values are withheld shows paths and no message", func(t *testing.T) {
		secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "token", Namespace: "default"}, Data: map[string][]byte{"password": []byte("hunter2")}}
		kube := fake.NewSimpleClientset(secret)
		serveDryRun(kube)
		secrets := kube.CoreV1().Secrets("default")
		gvr := corev1.SchemeGroupVersion.WithResource("secrets")
		stored, err := kube.Tracker().Get(gvr, "default", "token")
		require.NoError(t, err)

		preview, err := previewPatch(t.Context(), secrets, gvr, "token", k8stypes.StrategicMergePatchType,
			nativePatch{body: `{"stringData":{"note":"x"},"data":{"password":"bmV3LXZhbHVl","extra":"ZXh0cmE="}}`})
		require.NoError(t, err)
		require.NoError(t, preview.Validate())
		require.NotEmpty(t, preview.Changes)
		for _, change := range preview.Changes {
			require.Empty(t, change.Before+change.After, "the change of %s shows a value", change.Path)
		}
		encoded, err := json.Marshal(preview)
		require.NoError(t, err)
		for _, value := range []string{"hunter2", "aHVudGVyMg==", "bmV3LXZhbHVl", "ZXh0cmE="} {
			require.NotContains(t, string(encoded), value)
		}
		require.Contains(t, string(encoded), "/data/password")
		requireNoWrite(t, kube, gvr, "default", "token", stored)

		kube.PrependReactor("patch", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, &apierrors.StatusError{ErrStatus: metav1.Status{Code: 422, Reason: metav1.StatusReasonInvalid, Message: "data[password]: Invalid value: hunter2"}}
		})
		refused, err := previewPatch(t.Context(), secrets, gvr, "token", k8stypes.StrategicMergePatchType, nativePatch{body: `{"data":{"password":"x"}}`})
		require.NoError(t, err)
		require.Equal(t, []string{"The cluster found this change invalid."}, refused.Blockers)
	})
}

func TestPreviewPatchShowsValuesOnlyOfWhatThePatchSets(t *testing.T) {
	deployment := testDeployment("web", "default", 3)
	deployment.Annotations = map[string]string{"owner": "alice"}
	kube := fake.NewSimpleClientset(deployment)
	// What the cluster does to the object besides what the patch asks for: a policy that rewrites an annotation,
	// adds a label and sets a field, as a mutating admission does, all with values that must not be shown.
	serveDryRun(kube, func(object runtime.Object) {
		answer := object.(*appsv1.Deployment)
		answer.Annotations["owner"] = "bob-hunter2"
		answer.Labels = map[string]string{"injected-by": "webhook-hunter2"}
		answer.Spec.MinReadySeconds = 30
	})

	preview, err := previewPatch(t.Context(), kube.AppsV1().Deployments("default"), deploymentsGVR, "web",
		k8stypes.StrategicMergePatchType, nativePatch{body: `{"spec":{"replicas":5}}`})
	require.NoError(t, err)
	require.NoError(t, preview.Validate())
	require.Equal(t, []sdkaction.Change{
		{Path: "/metadata/annotations/owner", Op: sdkaction.ChangeReplace},
		{Path: "/metadata/labels", Op: sdkaction.ChangeAdd},
		{Path: "/spec/minReadySeconds", Op: sdkaction.ChangeAdd},
		{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"},
	}, preview.Changes, "the value of what the patch sets, and the path of everything else")
	require.Equal(t, []string{"The cluster's dry run changes more than the action sets, by an admission policy or a default."}, preview.Warnings)
	encoded, err := json.Marshal(preview)
	require.NoError(t, err)
	for _, value := range []string{"hunter2", "alice", "bob", "webhook", "30"} {
		require.NotContains(t, string(encoded), value)
	}
}

func TestPreviewPatchPinsTheObjectItRead(t *testing.T) {
	gr := schema.GroupResource{Group: "apps", Resource: "deployments"}
	patch := nativePatch{body: `{"spec":{"replicas":5}}`}
	deploymentAt := func(replicas int32, version string) *appsv1.Deployment {
		deployment := testDeployment("web", "default", replicas)
		deployment.ResourceVersion = version
		return deployment
	}
	preview := func(client patchClient[*appsv1.Deployment]) (sdkaction.Preview, error) {
		return previewPatch(t.Context(), client, deploymentsGVR, "web", k8stypes.StrategicMergePatchType, patch)
	}
	conflict := func() error {
		return apierrors.NewConflict(gr, "web", errors.New("the object has been modified; secret-detail"))
	}

	t.Run("an object that changed after it was read is read again, and the diff is of the object the cluster patched", func(t *testing.T) {
		kube, client := newPreviewDeploymentClient(deploymentAt(3, "10"))
		reads := 0
		// A controller writes the object once the first read has answered with it.
		kube.PrependReactor("get", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) {
			if reads++; reads > 1 {
				return false, nil, nil
			}
			read, err := kube.Tracker().Get(deploymentsGVR, "default", "web")
			require.NoError(t, err)
			require.NoError(t, kube.Tracker().Update(deploymentsGVR, deploymentAt(20, "11"), "default"))
			return true, read, nil
		})

		got, err := preview(client)
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "20", After: "5"}}, got.Changes,
			"the change is of the object that was patched (20 replicas), and not of the one first read (3)")
		patches := recordedPatches(kube)
		require.Len(t, patches, 2)
		require.JSONEq(t, `{"metadata":{"resourceVersion":"10"},"spec":{"replicas":5}}`, string(patches[0].GetPatch()))
		require.JSONEq(t, `{"metadata":{"resourceVersion":"11"},"spec":{"replicas":5}}`, string(patches[1].GetPatch()))
		require.Equal(t, []string{"get", "patch", "get", "patch"}, verbsOf(kube))
		stored, err := kube.Tracker().Get(deploymentsGVR, "default", "web")
		require.NoError(t, err)
		require.Equal(t, int32(20), *stored.(*appsv1.Deployment).Spec.Replicas, "the preview stored nothing")
	})
	t.Run("the object is read again at most three times, and then the preview is a typed conflict", func(t *testing.T) {
		kube, client := newPreviewDeploymentClient(deploymentAt(3, "10"))
		kube.PrependReactor("patch", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, conflict() })

		got, err := preview(client)
		require.Error(t, err)
		require.Equal(t, "CONFLICT", resource.ErrorCode(err))
		require.Equal(t, sdkaction.Preview{}, got, "a conflict is not a blocker: the change was not found refused, it could not be found at all")
		var typed *resource.ResourceOperationError
		require.ErrorAs(t, err, &typed)
		require.NotContains(t, typed.Message, "secret-detail", "the words of the cluster are not the message")
		require.ErrorIs(t, err, typed.Err)
		require.Equal(t, []string{"get", "patch", "get", "patch", "get", "patch", "get", "patch"}, verbsOf(kube), "one dry run, and three more")
	})
	t.Run("a conflict that clears within the retries is a preview", func(t *testing.T) {
		kube, client := newPreviewDeploymentClient(deploymentAt(3, "10"))
		conflicts := 0
		kube.PrependReactor("patch", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) {
			if conflicts++; conflicts <= 3 {
				return true, nil, conflict()
			}
			return false, nil, nil
		})

		got, err := preview(client)
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}}, got.Changes)
		require.Len(t, recordedPatches(kube), 4)
	})
	t.Run("a read that fails while the object is read again ends the preview with that error", func(t *testing.T) {
		kube, client := newPreviewDeploymentClient(deploymentAt(3, "10"))
		kube.PrependReactor("patch", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, conflict() })
		gone := apierrors.NewNotFound(gr, "web")
		reads := 0
		kube.PrependReactor("get", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) {
			if reads++; reads > 1 {
				return true, nil, gone
			}
			return false, nil, nil
		})

		_, err := preview(client)
		require.ErrorIs(t, err, gone)
		require.NotEqual(t, "CONFLICT", resource.ErrorCode(err))
	})
	t.Run("an object that has no version is patched with no precondition", func(t *testing.T) {
		kube, client := newPreviewDeploymentClient(deploymentAt(3, ""))
		got, err := preview(client)
		require.NoError(t, err)
		require.Len(t, got.Changes, 1)
		patches := recordedPatches(kube)
		require.Len(t, patches, 1)
		require.Equal(t, patch.body, string(patches[0].GetPatch()))
	})
}

// A diff, replayed on the object it was made from, gives the object it was made to: the
// changes of a preview are the change, and not a description of it.
func replayChanges(t testing.TB, document any, changes []sdkaction.Change) any {
	t.Helper()
	for _, change := range changes {
		var value any
		if change.After != "" {
			value = previewDoc(t, change.After)
		}
		if change.Path == "" {
			document = value
			continue
		}
		tokens := strings.Split(change.Path[1:], "/")
		for i, token := range tokens {
			tokens[i] = strings.NewReplacer("~1", "/", "~0", "~").Replace(token)
		}
		parent := document
		for _, token := range tokens[:len(tokens)-1] {
			switch container := parent.(type) {
			case map[string]any:
				parent = container[token]
			case []any:
				index, err := strconv.Atoi(token)
				require.NoError(t, err)
				parent = container[index]
			default:
				t.Fatalf("path %s leaves the document", change.Path)
			}
		}
		last := tokens[len(tokens)-1]
		switch container := parent.(type) {
		case map[string]any:
			if change.Op == sdkaction.ChangeRemove {
				delete(container, last)
			} else {
				container[last] = value
			}
		case []any:
			index, err := strconv.Atoi(last)
			require.NoError(t, err)
			require.Equal(t, sdkaction.ChangeReplace, change.Op, "only a replace reaches into a list")
			container[index] = value
		default:
			t.Fatalf("path %s leaves the document", change.Path)
		}
	}
	return document
}

func randomDocument(r *rand.Rand, depth int) any {
	names := [...]string{"a", "b", "c/d", "e~f", "", "~1", "x y"}
	switch kind := r.IntN(7); {
	case depth <= 0 || kind == 0:
		return json.Number(strconv.Itoa(r.IntN(3)))
	case kind == 1:
		return [...]string{"", "a", "<&>", "\u00e9", "q\"uote"}[r.IntN(5)]
	case kind == 2:
		return r.IntN(2) == 0
	case kind == 3:
		return nil
	case kind == 4:
		list := make([]any, r.IntN(4))
		for i := range list {
			list[i] = randomDocument(r, depth-1)
		}
		return list
	default:
		object := map[string]any{}
		for range r.IntN(4) {
			object[names[r.IntN(len(names))]] = randomDocument(r, depth-1)
		}
		return object
	}
}

func cloneDocument(t testing.TB, document any) any {
	t.Helper()
	encoded, err := json.Marshal(document)
	require.NoError(t, err)
	return previewDoc(t, string(encoded))
}

// checkChangesReplay is the property of the diff: replayed on the document it is taken
// from, it gives the other, and whatever it is taken from, the preview it makes is one
// the contract admits.
func checkChangesReplay(t testing.TB, before, after any) {
	t.Helper()
	changes := appendChanges(nil, "", before, after, everyValue{})
	replayed := replayChanges(t, cloneDocument(t, before), changes)
	if !reflect.DeepEqual(cloneDocument(t, after), replayed) {
		t.Fatalf("replaying %v on %v gave %v, not %v", changes, before, replayed, after)
	}
	preview, err := boundedPreview(changes, "")
	require.NoError(t, err)
	require.NoError(t, preview.Validate())
	_, err = json.Marshal(preview)
	require.NoError(t, err)
}

func TestPreviewChangesReplayToTheTarget(t *testing.T) {
	r := rand.New(rand.NewPCG(11, 29))
	for range 3000 {
		checkChangesReplay(t, randomDocument(r, 4), randomDocument(r, 4))
	}
	for range 3000 { // Objects that share most of their members, which is the case of an update.
		base := randomDocument(r, 4)
		other := cloneDocument(t, base)
		if object, ok := other.(map[string]any); ok {
			for name := range object {
				if r.IntN(3) == 0 {
					object[name] = randomDocument(r, 3)
				}
			}
		}
		checkChangesReplay(t, base, other)
	}
}

func FuzzPreviewChanges(f *testing.F) {
	for _, seed := range [][2]string{
		{`{"spec":{"replicas":3}}`, `{"spec":{"replicas":5}}`},
		{`{"a":[1,2]}`, `{"a":[1,2,3],"b":{"c":null}}`},
		{`{"k/~":{"x":"\u0000"}}`, `{}`},
		{`{}`, `{"":"é"}`},
	} {
		f.Add([]byte(seed[0]), []byte(seed[1]))
	}
	f.Fuzz(func(t *testing.T, a, b []byte) {
		decode := func(data []byte) (any, bool) {
			decoder := json.NewDecoder(bytes.NewReader(data))
			decoder.UseNumber()
			var value any
			return value, decoder.Decode(&value) == nil
		}
		before, okBefore := decode(a)
		after, okAfter := decode(b)
		if !okBefore || !okAfter {
			t.Skip()
		}
		checkChangesReplay(t, before, after)
	})
}
