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
	"unicode"
	"unicode/utf8"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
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
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// serveDryRun makes the fake clientset answer a patch that carries DryRun=All the way an
// API server does: it applies the patch to the stored object, answers with the result,
// and stores nothing. The stock fake applies every patch whatever its options, so without
// this a test could not tell a preview from a write. The object it answers carries what a
// server adds to an object it updates (a generation, a resource version, managed fields),
// which a preview must leave out of its changes. A patch that is not a dry run falls
// through to the stock fake, which stores it: that is a write, and requireNoWrite fails
// on it.
func serveDryRun(kube *fake.Clientset) {
	kube.PrependReactor("patch", "*", func(action k8stesting.Action) (bool, runtime.Object, error) {
		patch := action.(k8stesting.PatchActionImpl)
		if !slices.Equal(patch.PatchOptions.DryRun, []string{metav1.DryRunAll}) {
			return false, nil, nil
		}
		stored, err := kube.Tracker().Get(patch.GetResource(), patch.GetNamespace(), patch.GetName())
		if err != nil {
			return true, nil, err
		}
		answer, err := strategicPatched(stored, patch.GetPatch())
		if err != nil {
			return true, nil, err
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
		case "get":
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
			got := appendChanges(nil, "", previewDoc(t, tc.before), previewDoc(t, tc.after), false)
			assert.Equal(t, tc.want, got)
		})
	}

	t.Run("values are withheld for a kind that must not show them", func(t *testing.T) {
		got := appendChanges(nil, "", previewDoc(t, `{"data":{"a":"x","b":"y","c":"z"}}`), previewDoc(t, `{"data":{"a":"x","b":"Y","d":"w"}}`), true)
		assert.Equal(t, []sdkaction.Change{
			{Path: "/data/b", Op: sdkaction.ChangeReplace},
			{Path: "/data/c", Op: sdkaction.ChangeRemove},
			{Path: "/data/d", Op: sdkaction.ChangeAdd},
		}, got)
	})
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

	changes, err := objectChanges(before, after, false)
	require.NoError(t, err)
	require.Empty(t, changes)

	after.Spec.Replicas = new(int32(5))
	after.Labels = map[string]string{"tier": "web"}
	changes, err = objectChanges(before, after, false)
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
		preview, err := boundedPreview(changes)
		require.NoError(t, err)
		require.Equal(t, changes[:sdkaction.MaxPreviewChanges], preview.Changes)
		require.Equal(t, []string{"36 more changes are not shown."}, preview.Warnings)
		require.Empty(t, preview.Blockers)
	})
	t.Run("a value that does not fit is left out and its change stays", func(t *testing.T) {
		preview, err := boundedPreview([]sdkaction.Change{{Path: "/big", Op: sdkaction.ChangeReplace, Before: pad(600), After: "1"}})
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/big", Op: sdkaction.ChangeReplace}}, preview.Changes)
		require.Empty(t, preview.Warnings, "a change with its place and no values is shown whole")
	})
	t.Run("a value nested deeper than the contract admits is left out", func(t *testing.T) {
		deep := strings.Repeat("[", 20) + strings.Repeat("]", 20)
		preview, err := boundedPreview([]sdkaction.Change{{Path: "/deep", Op: sdkaction.ChangeAdd, After: deep}})
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/deep", Op: sdkaction.ChangeAdd}}, preview.Changes)
	})
	t.Run("a path the contract does not admit is not shown, and a warning says so", func(t *testing.T) {
		long := "/" + strings.Repeat("p", sdkaction.MaxPreviewPathBytes)
		preview, err := boundedPreview([]sdkaction.Change{
			{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"},
			{Path: long, Op: sdkaction.ChangeAdd, After: "1"},
			{Path: "/b\x00", Op: sdkaction.ChangeAdd, After: "1"},
		})
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/a", Op: sdkaction.ChangeAdd, After: "1"}}, preview.Changes)
		require.Equal(t, []string{"2 more changes are not shown."}, preview.Warnings)

		none, err := boundedPreview([]sdkaction.Change{{Path: long, Op: sdkaction.ChangeAdd}})
		require.NoError(t, err)
		require.Empty(t, none.Changes)
		require.Equal(t, []string{"1 change is not shown."}, none.Warnings)
	})
	t.Run("the whole fits the bytes a preview takes, by whole changes", func(t *testing.T) {
		var changes []sdkaction.Change
		for i := range sdkaction.MaxPreviewChanges {
			path := "/" + strconv.Itoa(i) + strings.Repeat("p", 200)
			changes = append(changes, sdkaction.Change{Path: path, Op: sdkaction.ChangeReplace, Before: pad(500), After: pad(500)})
		}
		preview, err := boundedPreview(changes)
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
		preview, err := boundedPreview(nil)
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Empty(t, preview.Warnings)
		require.Empty(t, preview.Blockers)
		encoded, err := json.Marshal(preview)
		require.NoError(t, err)
		require.JSONEq(t, `{"changes":[],"warnings":[],"blockers":[]}`, string(encoded))
	})
}

func TestPreviewLine(t *testing.T) {
	for _, tc := range []struct{ name, in, want string }{
		{"a plain line is kept", "deployments.apps \"web\" is forbidden", "deployments.apps \"web\" is forbidden"},
		{"control characters and runs of white space are one space", "a\nb\t\tc\x00d  e\u0085f\u2028g\u00a0h", "a b c d e f g h"},
		{"invalid UTF-8 is replaced", "a\xffb", "a\uFFFDb"},
		{"nothing is nothing", " \n\t ", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, previewLine(tc.in))
		})
	}

	t.Run("a line over the bound is cut at a character and ends in an ellipsis", func(t *testing.T) {
		for _, filler := range []string{"x", "é", "世", "😀"} {
			line := previewLine(strings.Repeat(filler, 400))
			require.LessOrEqual(t, len(line), sdkaction.MaxPreviewTextBytes, filler)
			require.True(t, utf8.ValidString(line), filler)
			require.True(t, strings.HasSuffix(line, "…"), filler)
			require.Greater(t, len(line), sdkaction.MaxPreviewTextBytes-8, "the line keeps the room the bound gives it: %q", filler)
		}
		require.Len(t, previewLine(strings.Repeat("x", sdkaction.MaxPreviewTextBytes)), sdkaction.MaxPreviewTextBytes, "a line at the bound is whole")
	})
}

func TestDryRunRefusal(t *testing.T) {
	gr := schema.GroupResource{Group: "apps", Resource: "deployments"}
	forbidden := apierrors.NewForbidden(gr, "web", errors.New("User \"viewer\" cannot patch resource \"deployments\"\nin API group \"apps\""))
	invalid := &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: 422, Reason: metav1.StatusReasonInvalid,
		Message: "Deployment.apps \"web\" is invalid: spec.replicas: Invalid value: -1: secret-value"}}

	t.Run("forbidden and invalid are what stops the run", func(t *testing.T) {
		text, ok := dryRunRefusal(forbidden, false)
		require.True(t, ok)
		require.Equal(t, `deployments.apps "web" is forbidden: User "viewer" cannot patch resource "deployments" in API group "apps"`, text)
		text, ok = dryRunRefusal(invalid, false)
		require.True(t, ok)
		require.Equal(t, `Deployment.apps "web" is invalid: spec.replicas: Invalid value: -1: secret-value`, text)
		wrapped := errors.Join(errors.New("context"), forbidden)
		_, ok = dryRunRefusal(wrapped, false)
		require.True(t, ok, "a wrapped answer is the answer")
	})
	t.Run("every other failure is one the preview cannot say", func(t *testing.T) {
		for _, err := range []error{
			apierrors.NewNotFound(gr, "web"),
			apierrors.NewConflict(gr, "web", errors.New("changed")),
			apierrors.NewUnauthorized("expired"),
			apierrors.NewInternalError(errors.New("boom")),
			apierrors.NewTooManyRequests("slow", 1),
			apierrors.NewServerTimeout(gr, "patch", 1),
			context.Canceled, context.DeadlineExceeded, errors.New("connection refused"),
		} {
			text, ok := dryRunRefusal(err, false)
			require.False(t, ok, "%v", err)
			require.Empty(t, text)
		}
	})
	t.Run("what the cluster says is a line the contract admits", func(t *testing.T) {
		hostile := &apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden,
			Message: "denied\n\x00by\ta\u202epolicy\xff " + strings.Repeat("世", 200)}}
		text, ok := dryRunRefusal(hostile, false)
		require.True(t, ok)
		require.NoError(t, sdkaction.Preview{Blockers: []string{text}}.Validate())
		require.LessOrEqual(t, len(text), sdkaction.MaxPreviewTextBytes)
		require.Equal(t, -1, strings.IndexFunc(text, unicode.IsControl))
	})
	t.Run("an answer with no message is a fixed sentence", func(t *testing.T) {
		text, ok := dryRunRefusal(&apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden}}, false)
		require.True(t, ok)
		require.Equal(t, "The cluster refused the change as forbidden.", text)
		text, ok = dryRunRefusal(&apierrors.StatusError{ErrStatus: metav1.Status{Code: 422, Reason: metav1.StatusReasonInvalid, Message: " \n "}}, false)
		require.True(t, ok)
		require.Equal(t, "The cluster refused the change as invalid.", text)
	})
	t.Run("a kind whose values are withheld gets a sentence that quotes nothing", func(t *testing.T) {
		for _, err := range []error{forbidden, invalid} {
			text, ok := dryRunRefusal(err, true)
			require.True(t, ok)
			require.NotContains(t, text, "secret-value")
			require.NotContains(t, text, "viewer")
			require.Contains(t, text, "withheld")
			require.NoError(t, sdkaction.Preview{Blockers: []string{text}}.Validate())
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
	kube, client := newPreviewDeploymentClient(deployment)
	stored, err := kube.Tracker().Get(deploymentsGVR, "default", "web")
	require.NoError(t, err)
	patch := []byte(`{"spec":{"replicas":5}}`)

	preview, err := previewPatch(t.Context(), client, deploymentsGVR, "web", k8stypes.StrategicMergePatchType, patch)
	require.NoError(t, err)

	require.Equal(t, sdkaction.Preview{
		Changes: []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}},
	}, preview)
	require.NoError(t, preview.Validate())
	patches := recordedPatches(kube)
	require.Len(t, patches, 1)
	require.Equal(t, patch, patches[0].Patch)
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
	patch := []byte(`{"spec":{"replicas":5}}`)
	run := func(t *testing.T, verb string, answer error) previewRun {
		t.Helper()
		kube, client := newPreviewDeploymentClient(testDeployment("web", "default", 3))
		kube.PrependReactor(verb, "deployments", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, answer })
		preview, err := previewPatch(t.Context(), client, deploymentsGVR, "web", k8stypes.StrategicMergePatchType, patch)
		return previewRun{preview: preview, err: err, kube: kube}
	}

	t.Run("a dry run the cluster forbids is a blocker, not an error", func(t *testing.T) {
		got := run(t, "patch", apierrors.NewForbidden(gr, "web", errors.New(`User "viewer" cannot patch`)))
		require.NoError(t, got.err)
		require.Equal(t, sdkaction.Preview{Blockers: []string{`deployments.apps "web" is forbidden: User "viewer" cannot patch`}}, got.preview)
		require.NoError(t, got.preview.Validate())
		require.Equal(t, []string{"get", "patch"}, verbsOf(got.kube))
	})
	t.Run("a dry run the cluster finds invalid is a blocker, not an error", func(t *testing.T) {
		got := run(t, "patch", apierrors.NewInvalid(schema.GroupKind{Group: "apps", Kind: "Deployment"}, "web", nil))
		require.NoError(t, got.err)
		require.Len(t, got.preview.Blockers, 1)
		require.Empty(t, got.preview.Changes)
		require.Contains(t, got.preview.Blockers[0], `"web" is invalid`)
	})
	t.Run("every other failure of the dry run is an error", func(t *testing.T) {
		for _, answer := range []error{
			apierrors.NewNotFound(gr, "web"), apierrors.NewConflict(gr, "web", errors.New("changed")),
			apierrors.NewInternalError(errors.New("boom")), apierrors.NewUnauthorized("expired"), context.Canceled,
		} {
			got := run(t, "patch", answer)
			require.ErrorIs(t, got.err, answer)
			require.Equal(t, sdkaction.Preview{}, got.preview)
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
			[]byte(`{"stringData":{"note":"x"},"data":{"password":"bmV3LXZhbHVl","extra":"ZXh0cmE="}}`))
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
		refused, err := previewPatch(t.Context(), secrets, gvr, "token", k8stypes.StrategicMergePatchType, []byte(`{"data":{"password":"x"}}`))
		require.NoError(t, err)
		require.Len(t, refused.Blockers, 1)
		require.NotContains(t, refused.Blockers[0], "hunter2")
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
	changes := appendChanges(nil, "", before, after, false)
	replayed := replayChanges(t, cloneDocument(t, before), changes)
	if !reflect.DeepEqual(cloneDocument(t, after), replayed) {
		t.Fatalf("replaying %v on %v gave %v, not %v", changes, before, replayed, after)
	}
	preview, err := boundedPreview(changes)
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
