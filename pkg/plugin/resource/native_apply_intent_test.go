package resource

import (
	"math"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	kubeyaml "k8s.io/apimachinery/pkg/util/yaml"
)

var nativeApplyIntentTestGVR = schema.GroupVersionResource{Group: "apply.example", Version: "v1", Resource: "widgets"}

func TestNativeApplyIntentPreservesExactYAMLValues(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load().DeepCopy()
	liveSpec := live.Object["spec"].(map[string]any)
	liveSpec["retained"] = int64(1 << 60)
	liveSpec["atomicNumbers"] = map[string]any{"untouched": int64(1 << 60), "changed": int64(1)}
	managed := live.Object["metadata"].(map[string]any)["managedFields"].([]any)[0].(map[string]any)["fieldsV1"].(map[string]any)
	managed["f:spec"].(map[string]any)["f:retained"] = map[string]any{}
	fixture.live.Store(live)

	draft := live.DeepCopy()
	draftSpec := draft.Object["spec"].(map[string]any)
	draftSpec["count"] = int64(math.MaxInt64)
	draftSpec["limitLow"] = int64(math.MinInt64)
	draftSpec["retained"] = float64(1 << 60)
	draftSpec["wide"] = float64(1 << 60)
	draftSpec["atomicNumbers"] = map[string]any{"untouched": float64(1 << 60), "changed": 2.5}
	draftSpec["granular"].(map[string]any)["line\u0085key"] = "left\u0085right"
	req := nativeApplyTestRequest(t, gvr, live, draft)
	_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.NoError(t, err)
	require.Len(t, fixture.patches, 1)
	var decoded map[string]any
	require.NoError(t, kubeyaml.Unmarshal((<-fixture.patches).body, &decoded))
	require.Equal(t, map[string]any{
		"count": int64(math.MaxInt64), "limitLow": int64(math.MinInt64),
		"retained": int64(1 << 60), "wide": int64(1 << 60),
		"atomicNumbers": map[string]any{"untouched": int64(1 << 60), "changed": 2.5},
		"granular":      map[string]any{"line\u0085key": "left\u0085right"},
		"keyed":         []any{map[string]any{"name": "worker", "enabled": true}},
		"set":           []any{"owned"},
	}, decoded["spec"])
}

func TestNativeApplyRejectsAmbiguousNumberComparison(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load().DeepCopy()
	live.Object["spec"].(map[string]any)["wide"] = int64(math.MaxInt64)
	fixture.live.Store(live)
	draft := live.DeepCopy()
	draft.Object["spec"].(map[string]any)["wide"] = 0x1p63
	draft.SetLabels(map[string]string{"unrelated": "update"})
	req := nativeApplyTestRequest(t, gvr, live, draft)
	_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Empty(t, fixture.patches)
}

func TestNativeApplyRejectsSignedZeroChangeBeforePatch(t *testing.T) {
	for _, tc := range []struct {
		name string
		path []string
	}{
		{"unowned number", []string{"spec", "wide"}},
		{"inside atomic map", []string{"spec", "atomicNumbers", "child"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newNativeApplyTestFixture(t, nativeApplyIntentTestGVR, "Widget", "team")
			live := fixture.live.Load().DeepCopy()
			require.NoError(t, unstructured.SetNestedField(live.Object, int64(0), tc.path...))
			fixture.live.Store(live)
			draft := live.DeepCopy()
			require.NoError(t, unstructured.SetNestedField(draft.Object, math.Copysign(0, -1), tc.path...))
			draft.SetLabels(map[string]string{"unrelated": "update"})
			req := nativeApplyTestRequest(t, nativeApplyIntentTestGVR, live, draft)
			result, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			require.Empty(t, result.IntentDigest)
			require.Empty(t, fixture.patches)
		})
	}
}

func TestNativeApplyRejectsAliasingNumericListIdentities(t *testing.T) {
	const peer, owned int64 = 1 << 53, 1<<53 + 1
	gvr := nativeApplyIntentTestGVR
	for _, tc := range []struct {
		field    string
		items    []any
		selector string
	}{
		{"numericSet", []any{peer, owned}, `v:9007199254740993`},
		{"numericKeyed", []any{map[string]any{"number": peer}, map[string]any{"number": owned}}, `k:{"number":9007199254740993}`},
	} {
		t.Run(tc.field, func(t *testing.T) {
			fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
			live := fixture.live.Load().DeepCopy()
			live.Object["spec"].(map[string]any)[tc.field] = tc.items
			managed := live.Object["metadata"].(map[string]any)["managedFields"].([]any)[0].(map[string]any)["fieldsV1"].(map[string]any)
			managed["f:spec"].(map[string]any)["f:"+tc.field] = map[string]any{tc.selector: map[string]any{}}
			fixture.live.Store(live)
			draft := live.DeepCopy()
			draft.SetLabels(map[string]string{"unrelated": "update"})
			req := nativeApplyTestRequest(t, gvr, live, draft)
			_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			require.Empty(t, fixture.patches, "neither adjacent member may reach PATCH")
		})
	}
}

func TestNativeApplyRetainsContainerWithoutPeerFields(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load().DeepCopy()
	live.Object["spec"].(map[string]any)["entries"] = map[string]any{"x": map[string]any{"x": "peer"}}
	live.Object["spec"].(map[string]any)["settings"] = map[string]any{"peer": "value"}
	managed := live.Object["metadata"].(map[string]any)["managedFields"].([]any)[0].(map[string]any)["fieldsV1"].(map[string]any)
	managed["f:spec"].(map[string]any)["f:entries"] = map[string]any{"f:x": map[string]any{}}
	managed["f:spec"].(map[string]any)["f:settings"] = map[string]any{}
	fixture.live.Store(live)
	draft := live.DeepCopy()
	labels := draft.GetLabels()
	labels["unrelated"] = "update"
	draft.SetLabels(labels)
	req := nativeApplyTestRequest(t, gvr, live, draft)
	_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.NoError(t, err)
	require.Len(t, fixture.patches, 1)
	var decoded map[string]any
	require.NoError(t, kubeyaml.Unmarshal((<-fixture.patches).body, &decoded))
	require.Equal(t, map[string]any{"x": map[string]any{}}, decoded["spec"].(map[string]any)["entries"])
	require.Equal(t, map[string]any{}, decoded["spec"].(map[string]any)["settings"])

	require.NoError(t, unstructured.SetNestedField(draft.Object, "edited", "spec", "settings", "peer"))
	req = nativeApplyTestRequest(t, gvr, live, draft)
	_, err = (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.NoError(t, err)
	require.Len(t, fixture.patches, 1)
	decoded = nil
	require.NoError(t, kubeyaml.Unmarshal((<-fixture.patches).body, &decoded))
	require.Equal(t, map[string]any{"peer": "edited"}, decoded["spec"].(map[string]any)["settings"])
}

func TestNativeApplyDistinguishesExplicitContainerFromOmission(t *testing.T) {
	for _, tc := range []struct {
		name    string
		present bool
		value   any
		pruned  bool
	}{
		{name: "empty map", present: true, value: map[string]any{}},
		{name: "null", present: true},
		{name: "omitted"},
		{name: "dry-run dropped empty map", present: true, value: map[string]any{}, pruned: true},
		{name: "dry-run dropped null", present: true, pruned: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gvr := nativeApplyIntentTestGVR
			fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
			live := fixture.live.Load().DeepCopy()
			live.Object["spec"].(map[string]any)["settings"] = map[string]any{"mode": "auto"}
			management := live.Object["metadata"].(map[string]any)["managedFields"].([]any)[0].(map[string]any)
			management["fieldsV1"].(map[string]any)["f:spec"].(map[string]any)["f:settings"] =
				map[string]any{"f:mode": map[string]any{}}
			fixture.live.Store(live)
			draft := live.DeepCopy()
			unstructured.RemoveNestedField(draft.Object, "spec", "settings")
			if tc.present {
				require.NoError(t, unstructured.SetNestedField(draft.Object, tc.value, "spec", "settings"))
			}
			predicted := draft.DeepCopy()
			if tc.pruned {
				unstructured.RemoveNestedField(predicted.Object, "spec", "settings")
			}
			fixture.prediction.Store(predicted)
			req := nativeApplyTestRequest(t, gvr, live, draft)
			result, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
			if tc.pruned {
				require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
				require.Empty(t, result.IntentDigest)
			} else {
				require.NoError(t, err)
				require.NotEmpty(t, result.IntentDigest)
			}
			require.Len(t, fixture.patches, 1)
			patch := <-fixture.patches
			require.Equal(t, metav1.DryRunAll, patch.query.Get("dryRun"))
			var decoded map[string]any
			require.NoError(t, kubeyaml.Unmarshal(patch.body, &decoded))
			value, present, err := unstructured.NestedFieldNoCopy(decoded, "spec", "settings")
			require.NoError(t, err)
			require.Equal(t, tc.present, present)
			require.Equal(t, tc.value, value)
		})
	}
}

func TestNativeApplyRefusesUnpreservedKeyedOrder(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load()
	draft := live.DeepCopy()
	fields := draft.Object["spec"].(map[string]any)
	items := fields["keyed"].([]any)
	fields["keyed"] = []any{items[1], items[0]}
	p := &kubernetesProvider{}
	req := nativeApplyTestRequest(t, gvr, live, draft)
	_, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Empty(t, fixture.patches)

	added := map[string]any{"name": "run-first", "message": "before the peer"}
	fields["keyed"] = []any{added, items[0], items[1]}
	predicted := live.DeepCopy()
	predicted.Object["spec"].(map[string]any)["keyed"] = []any{items[0], items[1], added}
	fixture.prediction.Store(predicted)
	req = nativeApplyTestRequest(t, gvr, live, draft)
	result, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Empty(t, result.IntentDigest)
	require.Len(t, fixture.patches, 1)
	require.Equal(t, metav1.DryRunAll, (<-fixture.patches).query.Get("dryRun"))
}

func TestNativeApplyRefusesMissingKeyedItemsInPreview(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load()
	draft := live.DeepCopy()
	fields := draft.Object["spec"].(map[string]any)
	fields["keyed"] = append(fields["keyed"].([]any), map[string]any{"name": "missing-after-apply"})
	req := nativeApplyTestRequest(t, gvr, live, draft)
	result, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Empty(t, result.IntentDigest)
	require.Len(t, fixture.patches, 1)
	require.Equal(t, metav1.DryRunAll, (<-fixture.patches).query.Get("dryRun"))
}

func TestNativeApplyDoesNotConfirmUnexpectedCommitOrder(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	live := fixture.live.Load()
	draft := live.DeepCopy()
	draft.SetLabels(map[string]string{"change": "reviewed"})
	req := nativeApplyTestRequest(t, gvr, live, draft)
	p := &kubernetesProvider{}
	preview, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.NoError(t, err)
	predicted := live.DeepCopy()
	spec := predicted.Object["spec"].(map[string]any)
	items := spec["keyed"].([]any)
	spec["keyed"] = []any{items[1], items[0]}
	fixture.prediction.Store(predicted)
	req.Mode, req.IntentDigest = resourcev2.ApplyCommit, preview.IntentDigest
	_, err = p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
	require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	require.Len(t, fixture.patches, 2, "one dry-run and one live attempt, never retry")
}

func TestNativeApplyPreviewCanRecoverFromPreflightOutage(t *testing.T) {
	fixture := newNativeApplyTestFixture(t, nativeApplyIntentTestGVR, "Widget", "team")
	p := &kubernetesProvider{}
	fixture.registration.Store(nativeApplyTestUnavailable)
	_, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
	require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	require.Empty(t, fixture.patches)
	fixture.registration.Store(nativeApplyTestAbsent)
	fixture.schemaDown.Store(true)
	_, err = p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
	require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	require.Empty(t, fixture.patches)
	fixture.schemaDown.Store(false)
	_, err = p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
	require.NoError(t, err)
	require.Len(t, fixture.patches, 1)
}
