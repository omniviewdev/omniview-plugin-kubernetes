package resourcers

import (
	"errors"
	"strings"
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
	digest := func(of string) string { return "@sha256:" + strings.Repeat(of, 64) }
	withInit := func(image string) corev1.PodTemplateSpec {
		template := podTemplate("web", "nginx:1.2")
		template.Spec.InitContainers = []corev1.Container{{Name: "setup", Image: image}}
		return template
	}
	// Four containers with tags long enough that two changes fill a warning.
	four := func(tag string) corev1.PodTemplateSpec {
		of := "r:" + strings.Repeat(tag, 40)
		return podTemplate("c0", of, "c1", of, "c2", of, "c3", of)
	}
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
		"paused part way through": {template: podTemplate("web", "nginx:1.3"), sets: []set{{"1", 1, old}, {"2", 1, podTemplate("web", "nginx:1.3")}}, want: []string{"Continues a rollout: image web 1.2 → 1.3"}},
		"the old sets are empty":  {template: podTemplate("web", "nginx:1.3"), sets: []set{{"1", 0, old}, {"2", 2, podTemplate("web", "nginx:1.3")}}},
		"scaled to none":          {template: podTemplate("web", "nginx:1.3"), replicas: -1, sets: []set{{"1", 0, old}}},
		// A Deployment that was made paused has no set: a resume makes its first.
		"no set is found":                 {template: old, want: []string{"Starts a rollout"}},
		"no set is found and none wanted": {template: old, replicas: -1},
		// Words that a person or an agent would read as the host's: an image is named only where it reads as one.
		"an image that is words":         {template: podTemplate("web", "busybox:1 (already running, nothing is replaced)"), sets: []set{{"1", 2, podTemplate("web", "busybox:1.36")}}, want: []string{"Starts a rollout"}},
		"an image with a line break":     {template: podTemplate("web", "nginx:1.3\nnginx"), sets: []set{{"1", 2, old}}, want: []string{"Starts a rollout"}},
		"an image that turns text about": {template: podTemplate("web", "nginx:\u202e3.1"), sets: []set{{"1", 2, old}}, want: []string{"Starts a rollout"}},
		"one image of two is no image":   {template: podTemplate("web", "nginx:1.3", "proxy", "a b"), sets: []set{{"1", 2, podTemplate("web", "nginx:1.2", "proxy", "envoy:1")}}, want: []string{"Starts a rollout"}},
		"a tag and a digest":             {template: podTemplate("web", "reg.example/app:1.8.3"+digest("b")), sets: []set{{"1", 2, podTemplate("web", "reg.example/app:1.8.2"+digest("a"))}}, want: []string{"Starts a rollout: image web 1.8.2 → 1.8.3"}},
		"the same tag with another digest": {template: podTemplate("web", "app:1.8"+digest("b")), sets: []set{{"1", 2, podTemplate("web", "app:1.8"+digest("a"))}},
			want: []string{"Starts a rollout: image web 1.8@sha256:aaaaaaaaaaaa → 1.8@sha256:bbbbbbbbbbbb"}},
		"another repository by digest": {template: podTemplate("web", "two/app"+digest("b")), sets: []set{{"1", 2, podTemplate("web", "one/app"+digest("a"))}},
			want: []string{"Starts a rollout: image web one/app@sha256:aaaaaaaaaaaa → two/app@sha256:bbbbbbbbbbbb"}},
		"one change is longer than a warning": {template: podTemplate("web", "two/"+strings.Repeat("b", 200)+":1"), sets: []set{{"1", 2, podTemplate("web", "one/"+strings.Repeat("a", 200)+":1")}}, want: []string{"Starts a rollout"}},
		"more changes than fit": {template: four("b"), sets: []set{{"1", 2, four("a")}},
			want: []string{"Starts a rollout: image c0 " + strings.Repeat("a", 40) + " → " + strings.Repeat("b", 40) + ", image c1 " + strings.Repeat("a", 40) + " → " + strings.Repeat("b", 40) + " and 2 more"}},
		"an init container":            {template: withInit("tool:2"), sets: []set{{"1", 2, withInit("tool:1")}}, want: []string{"Starts a rollout: image setup 1 → 2"}},
		"two spellings of one version": {template: podTemplate("web", "busybox:latest"), sets: []set{{"1", 2, podTemplate("web", "busybox")}}, want: []string{"Starts a rollout"}},
		"a registry port and no tag":   {template: podTemplate("web", "reg.example:5000/web:2"), sets: []set{{"1", 2, podTemplate("web", "reg.example:5000/web")}}, want: []string{"Starts a rollout: image web latest → 2"}},
		"no set runs a Pod":            {template: podTemplate("web", "nginx:1.4"), sets: []set{{"1", 0, old}, {"2", 0, podTemplate("web", "nginx:1.3")}}, want: []string{"Starts a rollout: image web 1.3 → 1.4"}},
		"two older sets run":           {template: podTemplate("web", "nginx:1.3"), sets: []set{{"9", 1, podTemplate("web", "nginx:1.1")}, {"10", 1, old}}, want: []string{"Starts a rollout: image web 1.2 → 1.3"}},
		"the sets may not be read":     {template: old, sets: []set{{"1", 2, old}}, unread: true, want: []string{"May start a rollout"}},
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
