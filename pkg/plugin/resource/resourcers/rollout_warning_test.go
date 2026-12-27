package resourcers

import (
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	k8stesting "k8s.io/client-go/testing"
)

// podTemplate is a template of the containers named, each with its image.
func podTemplate(images ...string) corev1.PodTemplateSpec {
	template := corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}}}
	for i := 0; i < len(images); i += 2 {
		template.Spec.Containers = append(template.Spec.Containers, corev1.Container{Name: images[i], Image: images[i+1]})
	}
	return template
}

func replicaSetOf(owner *appsv1.Deployment, name, revision string, replicas int32, template corev1.PodTemplateSpec) *appsv1.ReplicaSet {
	labeled := template.DeepCopy()
	labeled.Labels[appsv1.DefaultDeploymentUniqueLabelKey] = name
	return &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", Labels: labeled.Labels, Annotations: map[string]string{"deployment.kubernetes.io/revision": revision},
			OwnerReferences: []metav1.OwnerReference{*metav1.NewControllerRef(owner, appsv1.SchemeGroupVersion.WithKind("Deployment"))}},
		Spec: appsv1.ReplicaSetSpec{Replicas: &replicas, Template: *labeled},
	}
}

func TestAResumeSaysWhatItRollsOut(t *testing.T) {
	old := podTemplate("web", "nginx:1.2")
	restarted := *old.DeepCopy()
	restarted.Annotations = map[string]string{"kubectl.kubernetes.io/restartedAt": "2026-12-27T00:00:00Z"}
	type set struct {
		revision string
		replicas int32
		template corev1.PodTemplateSpec
	}
	for name, tc := range map[string]struct {
		template corev1.PodTemplateSpec
		replicas int32
		sets     []set
		unread   bool
		want     []string
	}{
		"nothing changed":                  {template: old, sets: []set{{"1", 2, old}}},
		"an image":                         {template: podTemplate("web", "nginx:1.3"), sets: []set{{"1", 2, old}}, want: []string{"Starts a rollout: image web 1.2 → 1.3"}},
		"two images, one of another place": {template: podTemplate("web", "nginx:1.3", "proxy", "other.example/envoy:2"), sets: []set{{"1", 2, podTemplate("web", "nginx:1.2", "proxy", "envoy:1")}}, want: []string{"Starts a rollout: image web 1.2 → 1.3, image proxy envoy:1 → other.example/envoy:2"}},
		"a digest and no tag":              {template: podTemplate("web", "nginx@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"), sets: []set{{"1", 2, podTemplate("web", "nginx")}}, want: []string{"Starts a rollout: image web latest → sha256:0123456789ab"}},
		"a registry with a port":           {template: podTemplate("web", "reg.example:5000/web:2"), sets: []set{{"1", 2, podTemplate("web", "reg.example:5000/web:1")}}, want: []string{"Starts a rollout: image web 1 → 2"}},
		"something else of the template":   {template: restarted, sets: []set{{"1", 2, old}}, want: []string{"Starts a rollout"}},
		"rolled back to a set scaled to none, which the cluster gives the newest revision": {template: old, sets: []set{{"3", 0, old}, {"2", 2, podTemplate("web", "nginx:1.3")}}, want: []string{"Starts a rollout: image web 1.3 → 1.2"}},
		"paused part way through":  {template: podTemplate("web", "nginx:1.3"), sets: []set{{"1", 1, old}, {"2", 1, podTemplate("web", "nginx:1.3")}}, want: []string{"Continues a rollout: image web 1.2 → 1.3"}},
		"the old sets are empty":   {template: podTemplate("web", "nginx:1.3"), sets: []set{{"1", 0, old}, {"2", 2, podTemplate("web", "nginx:1.3")}}},
		"scaled to none":           {template: podTemplate("web", "nginx:1.3"), replicas: -1, sets: []set{{"1", 0, old}}},
		"no set is found":          {template: old, want: []string{"May start a rollout"}},
		"the sets may not be read": {template: old, sets: []set{{"1", 2, old}}, unread: true, want: []string{"May start a rollout"}},
	} {
		t.Run(name, func(t *testing.T) {
			deployment := testDeployment("web", "default", 2)
			deployment.UID, deployment.ResourceVersion = types.UID("web-uid"), "10"
			deployment.Spec.Paused, deployment.Spec.Template = true, tc.template
			if tc.replicas < 0 {
				*deployment.Spec.Replicas = 0
			}
			// A set of another Deployment with the same labels says nothing of this one.
			stranger := testDeployment("other", "default", 1)
			stranger.UID = "other-uid"
			objects := []runtime.Object{deployment, replicaSetOf(stranger, "other-1", "9", 1, podTemplate("web", "nginx:0.1"))}
			for i, one := range tc.sets {
				objects = append(objects, replicaSetOf(deployment, "web-"+string(rune('a'+i)), one.revision, one.replicas, one.template))
			}
			kube, _ := newPreviewDeploymentClient(objects...)
			if tc.unread {
				kube.PrependReactor("list", "replicasets", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, errors.New("forbidden") })
			}

			preview, err := NewDeploymentResourcer(zap.NewNop().Sugar()).PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, workloadActionRequest("resume", "web", "default", nil))

			require.NoError(t, err)
			require.Equal(t, tc.want, preview.Warnings)
			require.NoError(t, preview.Validate())
		})
	}
}

// A restart of a paused Deployment changes its template and replaces nothing until it is resumed.
func TestARestartOfAPausedDeploymentSaysThatNothingRestartsYet(t *testing.T) {
	for paused, want := range map[bool][]string{true: {"Paused: nothing restarts until the rollout is resumed"}, false: nil} {
		deployment := testDeployment("web", "default", 2)
		deployment.ResourceVersion, deployment.Spec.Paused = "10", paused
		kube, _ := newPreviewDeploymentClient(deployment)

		preview, err := NewDeploymentResourcer(zap.NewNop().Sugar()).PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, workloadActionRequest("rollout-restart", "web", "default", nil))

		require.NoError(t, err)
		require.Equal(t, want, preview.Warnings, "paused %v", paused)
	}
}
