package resourcers

import (
	"encoding/json"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

func TestNativePatchPinsAreExactlyTheOnesTheCallerAsksFor(t *testing.T) {
	plain := workloadActionRequest("scale", "web", "default", map[string]any{"replicas": float64(5)})
	uid := "observed-uid"
	pinned := plain
	pinned.Reference.Incarnation = &uid

	for _, tc := range []struct {
		name          string
		request       resource.ActionRequest
		write, dryRun string
	}{
		{"a request with no incarnation", plain,
			`{"spec":{"replicas":5}}`,
			`{"metadata":{"resourceVersion":"42"},"spec":{"replicas":5}}`},
		{"a request that names an incarnation", pinned,
			`{"metadata":{"uid":"observed-uid"},"spec":{"replicas":5}}`,
			`{"metadata":{"uid":"observed-uid","resourceVersion":"42"},"spec":{"replicas":5}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			patch, replicas, err := scalePatch(tc.request)
			require.NoError(t, err)
			require.Equal(t, int32(5), replicas)
			require.Equal(t, tc.write, string(patch.write()), "a run names the incarnation, and no version")
			require.Equal(t, tc.dryRun, string(patch.dryRun("42")), "a dry run names the version it read as well")
			require.Equal(t, string(patch.write()), string(patch.dryRun("")), "no version to name is no precondition")
		})
	}

	t.Run("a version that needs escaping is escaped", func(t *testing.T) {
		patch, _, err := scalePatch(plain)
		require.NoError(t, err)
		var sent struct {
			Metadata struct {
				ResourceVersion string `json:"resourceVersion"`
			} `json:"metadata"`
		}
		require.NoError(t, json.Unmarshal(patch.dryRun(`4"2\`), &sent))
		require.Equal(t, `4"2\`, sent.Metadata.ResourceVersion)
	})
}

func TestNativePatchesSetTheirOwnPathsAndNoPinIsOne(t *testing.T) {
	uid := "observed-uid"
	request := workloadActionRequest("scale", "web", "default", map[string]any{"replicas": float64(5)})
	request.Reference.Incarnation = &uid
	scale, _, err := scalePatch(request)
	require.NoError(t, err)

	for _, tc := range []struct {
		name  string
		patch nativePatch
		want  []string
	}{
		{"scale", scale, []string{"/spec/replicas"}},
		{"pause", pausePatch(request, true), []string{"/spec/paused"}},
		{"resume", pausePatch(request, false), []string{"/spec/paused"}},
		{"suspend", suspendPatch(request, true), []string{"/spec/suspend"}},
		{"resume a cronjob", suspendPatch(request, false), []string{"/spec/suspend"}},
		{"cordon", cordonPatch(request, true), []string{"/spec/unschedulable"}},
		{"uncordon", cordonPatch(request, false), []string{"/spec/unschedulable"}},
		{"restart", rolloutRestartPatch(request, restartedAtMarker), []string{"/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.patch.paths()
			require.NoError(t, err)
			require.Equal(t, tc.want, got, "the incarnation the request names is a condition of the patch, not something it sets")
		})
	}
}

func TestRolloutRestartPatchSetsWhatItIsGiven(t *testing.T) {
	request := workloadActionRequest("rollout-restart", "web", "default", nil)
	at := time.Date(2026, 7, 14, 10, 20, 30, 123456789, time.UTC).Format(time.RFC3339Nano)
	for _, value := range []string{at, restartedAtMarker} {
		var sent struct {
			Spec struct {
				Template struct {
					Metadata struct {
						Annotations map[string]string `json:"annotations"`
					} `json:"metadata"`
				} `json:"template"`
			} `json:"spec"`
		}
		require.NoError(t, json.Unmarshal(rolloutRestartPatch(request, value).write(), &sent))
		require.Equal(t, map[string]string{"kubectl.kubernetes.io/restartedAt": value}, sent.Spec.Template.Metadata.Annotations)
	}
}
