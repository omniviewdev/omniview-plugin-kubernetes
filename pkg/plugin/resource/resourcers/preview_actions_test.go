package resourcers

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// nativePreviewer is what a resourcer with previews offers: its descriptors, its write and its dry run.
type nativePreviewer interface {
	GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error)
	ExecuteAction(context.Context, *clients.ClientSet, resource.ActionRequest) (resource.Value, error)
	PreviewAction(context.Context, *clients.ClientSet, resource.ActionRequest) (sdkaction.Preview, error)
}

// previewTarget is a kind with previews, and an object of it that its actions act on.
type previewTarget struct {
	name      string
	resourcer func(*zap.SugaredLogger) nativePreviewer
	gvr       schema.GroupVersionResource
	namespace string
	id        string
	object    func(edits ...func(runtime.Object)) runtime.Object
	// declared is the actions whose descriptors declare a preview, and no other does.
	declared []string
}

func editedObject(object runtime.Object, edits []func(runtime.Object)) runtime.Object {
	for _, edit := range edits {
		edit(object)
	}
	return object
}

func previewTargets() []previewTarget {
	return []previewTarget{
		{
			name: "deployment", gvr: appsv1.SchemeGroupVersion.WithResource("deployments"), namespace: "default", id: "web",
			resourcer: func(log *zap.SugaredLogger) nativePreviewer { return NewDeploymentResourcer(log) },
			object: func(edits ...func(runtime.Object)) runtime.Object {
				return editedObject(testDeployment("web", "default", 3), edits)
			},
			declared: []string{"rollout-restart", "scale", "pause", "resume"},
		},
		{
			name: "statefulset", gvr: appsv1.SchemeGroupVersion.WithResource("statefulsets"), namespace: "default", id: "db",
			resourcer: func(log *zap.SugaredLogger) nativePreviewer { return NewStatefulSetResourcer(log) },
			object: func(edits ...func(runtime.Object)) runtime.Object {
				return editedObject(testStatefulSet("db", "default", 2), edits)
			},
			declared: []string{"rollout-restart", "scale"},
		},
		{
			name: "daemonset", gvr: appsv1.SchemeGroupVersion.WithResource("daemonsets"), namespace: "default", id: "agent",
			resourcer: func(log *zap.SugaredLogger) nativePreviewer { return NewDaemonSetResourcer(log) },
			object: func(edits ...func(runtime.Object)) runtime.Object {
				return editedObject(testDaemonSet("agent", "default"), edits)
			},
			declared: []string{"rollout-restart"},
		},
		{
			name: "cronjob", gvr: batchv1.SchemeGroupVersion.WithResource("cronjobs"), namespace: "default", id: "nightly",
			resourcer: func(log *zap.SugaredLogger) nativePreviewer { return NewCronJobResourcer(log) },
			object:    func(edits ...func(runtime.Object)) runtime.Object { return editedObject(testCronJob("nightly"), edits) },
			declared:  []string{"suspend", "resume"},
		},
		{
			name: "node", gvr: corev1.SchemeGroupVersion.WithResource("nodes"), namespace: "", id: "worker",
			resourcer: func(log *zap.SugaredLogger) nativePreviewer { return NewNodeResourcer(log) },
			object:    func(edits ...func(runtime.Object)) runtime.Object { return editedObject(testNode("worker"), edits) },
			declared:  []string{"cordon", "uncordon"},
		},
	}
}

func previewTargetNamed(t testing.TB, name string) previewTarget {
	t.Helper()
	for _, target := range previewTargets() {
		if target.name == name {
			return target
		}
	}
	t.Fatalf("no preview target %q", name)
	return previewTarget{}
}

var previewTimestamp = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})`)

// withoutTimes names the instants in the values of changes, which differ between the
// preview and the write that follows it, and nothing else.
func withoutTimes(changes []sdkaction.Change) []sdkaction.Change {
	named := make([]sdkaction.Change, len(changes))
	for i, change := range changes {
		change.Before = previewTimestamp.ReplaceAllString(change.Before, "<time>")
		change.After = previewTimestamp.ReplaceAllString(change.After, "<time>")
		named[i] = change
	}
	return named
}

func TestPreviewActionsDescribeTheChangeTheWriteMakes(t *testing.T) {
	const restarted = "kubectl.kubernetes.io/restartedAt"
	annotate := func(annotations map[string]string) func(runtime.Object) {
		return func(object runtime.Object) {
			switch o := object.(type) {
			case *appsv1.Deployment:
				o.Spec.Template.Annotations = annotations
			case *appsv1.StatefulSet:
				o.Spec.Template.Annotations = annotations
			case *appsv1.DaemonSet:
				o.Spec.Template.Annotations = annotations
			}
		}
	}
	restartAdded := []sdkaction.Change{{Path: "/spec/template/metadata/annotations", Op: sdkaction.ChangeAdd, After: `{"` + restarted + `":"<time>"}`}}
	for _, tc := range []struct {
		name   string
		target string
		action string
		params map[string]any
		edits  []func(runtime.Object)
		want   []sdkaction.Change
	}{
		{name: "scale up", target: "deployment", action: "scale", params: map[string]any{"replicas": float64(5)},
			want: []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "5"}}},
		{name: "scale to zero", target: "deployment", action: "scale", params: map[string]any{"replicas": float64(0)},
			want: []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "3", After: "0"}}},
		{name: "scale to what it is", target: "deployment", action: "scale", params: map[string]any{"replicas": float64(3)}},
		{name: "restart adds the annotation", target: "deployment", action: "rollout-restart", want: restartAdded},
		{name: "restart adds it to the annotations there are", target: "deployment", action: "rollout-restart",
			edits: []func(runtime.Object){annotate(map[string]string{"team": "web"})},
			want:  []sdkaction.Change{{Path: "/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt", Op: sdkaction.ChangeAdd, After: `"<time>"`}}},
		{name: "a second restart replaces the time of the first", target: "deployment", action: "rollout-restart",
			edits: []func(runtime.Object){annotate(map[string]string{restarted: "2020-01-02T03:04:05Z"})},
			want:  []sdkaction.Change{{Path: "/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt", Op: sdkaction.ChangeReplace, Before: `"<time>"`, After: `"<time>"`}}},
		{name: "pause", target: "deployment", action: "pause",
			want: []sdkaction.Change{{Path: "/spec/paused", Op: sdkaction.ChangeAdd, After: "true"}}},
		{name: "resume", target: "deployment", action: "resume",
			edits: []func(runtime.Object){func(o runtime.Object) { o.(*appsv1.Deployment).Spec.Paused = true }},
			want:  []sdkaction.Change{{Path: "/spec/paused", Op: sdkaction.ChangeRemove, Before: "true"}}},
		{name: "scale a statefulset", target: "statefulset", action: "scale", params: map[string]any{"replicas": float64(4)},
			want: []sdkaction.Change{{Path: "/spec/replicas", Op: sdkaction.ChangeReplace, Before: "2", After: "4"}}},
		{name: "restart a statefulset", target: "statefulset", action: "rollout-restart", want: restartAdded},
		{name: "restart a daemonset", target: "daemonset", action: "rollout-restart", want: restartAdded},
		{name: "suspend", target: "cronjob", action: "suspend",
			want: []sdkaction.Change{{Path: "/spec/suspend", Op: sdkaction.ChangeAdd, After: "true"}}},
		{name: "suspend what says it is not suspended", target: "cronjob", action: "suspend",
			edits: []func(runtime.Object){func(o runtime.Object) { o.(*batchv1.CronJob).Spec.Suspend = new(false) }},
			want:  []sdkaction.Change{{Path: "/spec/suspend", Op: sdkaction.ChangeReplace, Before: "false", After: "true"}}},
		{name: "resume a cronjob", target: "cronjob", action: "resume",
			edits: []func(runtime.Object){func(o runtime.Object) { o.(*batchv1.CronJob).Spec.Suspend = new(true) }},
			want:  []sdkaction.Change{{Path: "/spec/suspend", Op: sdkaction.ChangeReplace, Before: "true", After: "false"}}},
		{name: "cordon", target: "node", action: "cordon",
			want: []sdkaction.Change{{Path: "/spec/unschedulable", Op: sdkaction.ChangeAdd, After: "true"}}},
		{name: "uncordon", target: "node", action: "uncordon",
			edits: []func(runtime.Object){func(o runtime.Object) { o.(*corev1.Node).Spec.Unschedulable = true }},
			want:  []sdkaction.Change{{Path: "/spec/unschedulable", Op: sdkaction.ChangeRemove, Before: "true"}}},
	} {
		target := previewTargetNamed(t, tc.target)
		resourcer := target.resourcer(zap.NewNop().Sugar())
		t.Run(tc.target+"/"+tc.name, func(t *testing.T) {
			ctx := t.Context()
			request := workloadActionRequest(tc.action, target.id, target.namespace, tc.params)

			// The preview, against a cluster that honours a dry run.
			kube := fake.NewSimpleClientset(target.object(tc.edits...))
			serveDryRun(kube)
			before, err := kube.Tracker().Get(target.gvr, target.namespace, target.id)
			require.NoError(t, err)
			preview, err := resourcer.PreviewAction(ctx, &clients.ClientSet{KubeClient: kube}, request)
			require.NoError(t, err)
			require.NoError(t, preview.Validate())
			require.Empty(t, preview.Warnings)
			require.Empty(t, preview.Blockers)
			requireNoWrite(t, kube, target.gvr, target.namespace, target.id, before)
			require.Equal(t, []string{"get", "patch"}, verbsOf(kube), "one read and one dry run, and no other call")
			if len(tc.want) == 0 {
				require.Empty(t, preview.Changes)
			} else {
				require.Equal(t, tc.want, withoutTimes(preview.Changes))
			}

			// The write of the same request, against the same object.
			written := fake.NewSimpleClientset(target.object(tc.edits...))
			beforeWrite, err := written.Tracker().Get(target.gvr, target.namespace, target.id)
			require.NoError(t, err)
			_, err = resourcer.ExecuteAction(ctx, &clients.ClientSet{KubeClient: written}, request)
			require.NoError(t, err)
			afterWrite, err := written.Tracker().Get(target.gvr, target.namespace, target.id)
			require.NoError(t, err)
			made, err := objectChanges(beforeWrite, afterWrite, false)
			require.NoError(t, err)
			require.Equal(t, withoutTimes(made), withoutTimes(preview.Changes), "the preview says what the write does")

			// Both sent one patch: the bytes one function builds, to the one object.
			sent, wrote := recordedPatches(kube), recordedPatches(written)
			require.Len(t, sent, 1)
			require.Len(t, wrote, 1)
			require.Equal(t, wrote[0].GetName(), sent[0].GetName())
			require.Equal(t, wrote[0].GetPatchType(), sent[0].GetPatchType())
			require.Equal(t, previewTimestamp.ReplaceAllString(string(wrote[0].GetPatch()), "<time>"),
				previewTimestamp.ReplaceAllString(string(sent[0].GetPatch()), "<time>"))
			require.Empty(t, wrote[0].PatchOptions.DryRun, "the write is not a dry run")
		})
	}
}

func TestPreviewDeclarationsAreExactlyTheActionsThatAreOnePatch(t *testing.T) {
	for _, target := range previewTargets() {
		t.Run(target.name, func(t *testing.T) {
			resourcer := target.resourcer(zap.NewNop().Sugar())
			descriptors, err := resourcer.GetActions(t.Context(), nil)
			require.NoError(t, err)
			require.NoError(t, sdkaction.ValidateCatalog(descriptors))
			var declared []string
			for _, descriptor := range descriptors {
				kube := fake.NewSimpleClientset(target.object())
				serveDryRun(kube)
				request := workloadActionRequest(descriptor.ID, target.id, target.namespace, map[string]any{"replicas": float64(4)})
				preview, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)

				if descriptor.Preview == "" {
					require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), "%s declares no preview, and answers none", descriptor.ID)
					require.Equal(t, sdkaction.Preview{}, preview)
					require.Empty(t, kube.Actions(), "%s: a dry run of an action that declares none reaches the cluster", descriptor.ID)
					continue
				}
				declared = append(declared, descriptor.ID)
				require.Equal(t, sdkaction.PreviewDryRun, descriptor.Preview, descriptor.ID)
				require.False(t, descriptor.Streaming, "%s: a stream cannot be previewed", descriptor.ID)
				require.Equal(t, sdkaction.EffectWrite, descriptor.Effect, descriptor.ID)
				require.NoError(t, err, "%s declares a preview and has a handler for it", descriptor.ID)
				require.NoError(t, preview.Validate(), descriptor.ID)
			}
			require.ElementsMatch(t, target.declared, declared)
		})
	}
}

func TestPreviewActionRefusesWhatItCannotSendBeforeTheCluster(t *testing.T) {
	target := previewTargetNamed(t, "deployment")
	resourcer := target.resourcer(zap.NewNop().Sugar())
	for name, request := range map[string]resource.ActionRequest{
		"a scale with no replicas": workloadActionRequest("scale", target.id, target.namespace, map[string]any{}),
		"a scale with a bad count": workloadActionRequest("scale", target.id, target.namespace, map[string]any{"replicas": float64(-1)}),
		"a scope of two dimensions": func() resource.ActionRequest {
			request := workloadActionRequest("pause", target.id, target.namespace, nil)
			request.Reference.Address.Scope = append(request.Reference.Address.Scope, resource.ScopeEntry{Dimension: "zone", Value: "a"})
			return request
		}(),
	} {
		t.Run(name, func(t *testing.T) {
			kube := fake.NewSimpleClientset(target.object())
			serveDryRun(kube)
			_, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)
			require.Error(t, err)
			require.Empty(t, kube.Actions())
		})
	}
}

func TestPreviewPinsTheIncarnationAsTheWriteDoes(t *testing.T) {
	target := previewTargetNamed(t, "node")
	resourcer := target.resourcer(zap.NewNop().Sugar())
	uid := "observed-node-uid"
	node := func() runtime.Object {
		return target.object(func(o runtime.Object) { o.(*corev1.Node).UID = "observed-node-uid" })
	}
	request := workloadActionRequest("cordon", target.id, "", nil)
	request.Reference.Incarnation = &uid

	t.Run("the dry run carries the pin, so that the cluster checks it", func(t *testing.T) {
		kube := fake.NewSimpleClientset(node())
		serveDryRun(kube)
		preview, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)
		require.NoError(t, err)
		require.Equal(t, []sdkaction.Change{{Path: "/spec/unschedulable", Op: sdkaction.ChangeAdd, After: "true"}}, preview.Changes)
		patches := recordedPatches(kube)
		require.Len(t, patches, 1)
		require.JSONEq(t, `{"metadata":{"uid":"observed-node-uid"},"spec":{"unschedulable":true}}`, string(patches[0].GetPatch()))
	})
	t.Run("a node that was replaced is a blocker, and the node is not touched", func(t *testing.T) {
		kube := fake.NewSimpleClientset(node())
		serveDryRun(kube)
		enforceNodePatchUID(kube) // Prepended last, so it answers first: the cluster checks the pin.
		replaced := "replaced-node-uid"
		stale := request
		stale.Reference.Incarnation = &replaced
		before, err := kube.Tracker().Get(target.gvr, "", target.id)
		require.NoError(t, err)

		preview, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, stale)
		require.NoError(t, err)
		require.Empty(t, preview.Changes)
		require.Len(t, preview.Blockers, 1)
		require.Contains(t, preview.Blockers[0], "uid")
		require.NoError(t, preview.Validate())
		stored, err := kube.Tracker().Get(target.gvr, "", target.id)
		require.NoError(t, err)
		require.Equal(t, before, stored)
	})
}

func TestPreviewTelemetryNamesTheDryRunAndCarriesNoValue(t *testing.T) {
	failure := apierrors.NewInternalError(errors.New("secret-error"))
	for _, tc := range []struct {
		target, action string
		params         map[string]any
		stage, op      string
	}{
		{"deployment", "scale", map[string]any{"replicas": float64(5)}, "execution", "dry_run"},
		{"node", "cordon", nil, "patching", "dry_run_node"},
		{"cronjob", "suspend", nil, "patching", "dry_run_cronjob"},
	} {
		target := previewTargetNamed(t, tc.target)
		core, logs := observer.New(zap.InfoLevel)
		resourcer := target.resourcer(zap.New(core).Sugar())
		request := workloadActionRequest(tc.action, target.id, target.namespace, tc.params)
		request.Route.Connection = "cluster"

		t.Run(tc.target+"/answered", func(t *testing.T) {
			kube := fake.NewSimpleClientset(target.object())
			serveDryRun(kube)
			_, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)
			require.NoError(t, err)
			require.Equal(t, 1, logs.Len())
			fields := logs.TakeAll()[0].ContextMap()
			assert.Equal(t, tc.action+".preview", fields["action"], "a dry run is never logged as the run")
			assert.Equal(t, tc.stage, fields["stage"])
			assert.Equal(t, tc.op, fields["operation"])
			assert.Equal(t, "success", fields["outcome"])
			assert.Equal(t, target.id, fields["resource_id"])
		})
		t.Run(tc.target+"/failed", func(t *testing.T) {
			kube := fake.NewSimpleClientset(target.object())
			serveDryRun(kube)
			kube.PrependReactor("patch", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, failure })
			_, err := resourcer.PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)
			require.ErrorIs(t, err, failure)
			require.Equal(t, 1, logs.Len())
			fields := logs.TakeAll()[0].ContextMap()
			assert.Equal(t, tc.action+".preview", fields["action"])
			assert.Equal(t, "failure", fields["outcome"])
			assert.Equal(t, "kubernetes", fields["error_class"])
			assert.EqualValues(t, 500, fields["k8s_status_code"])
			encoded, err := json.Marshal(fields)
			require.NoError(t, err)
			assert.NotContains(t, string(encoded), "secret-")
		})
	}
}
