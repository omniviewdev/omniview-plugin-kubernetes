package networker

import (
	"testing"

	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// lookOnce looks for a pod of the workload whose spec has these fields beside its selector, among the objects of the namespace.
func lookOnce(t *testing.T, key string, spec map[string]any, clientset *fake.Clientset) error {
	t.Helper()
	labels := map[string]any{"app": "web"}
	fields := map[string]any{"selector": map[string]any{"app": "web", "matchLabels": labels}}
	if key == "k8s:/services" || key == "k8s:/replicationcontrollers" {
		fields["selector"] = labels
	}
	for name, value := range spec {
		fields[name] = value
	}
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"}, "spec": fields}}, nil
	})
	_, err := workloadOf(objects, key, "ns", "web", "app=web", 80, nil).pod(t.Context(), clientset, "ns")
	require.ErrorIs(t, err, errNoRunningPod)
	return err
}

func TestWhetherAWorkloadWantsNoPod(t *testing.T) {
	for name, c := range map[string]struct {
		key  string
		spec map[string]any
		pod  corev1.PodPhase
		want bool
	}{
		"a deployment at 0":             {"k8s:apps/deployments", map[string]any{"replicas": int64(0)}, "", true},
		"a stateful set at 0":           {"k8s:apps/statefulsets", map[string]any{"replicas": int64(0)}, "", true},
		"a replica set at 0":            {"k8s:apps/replicasets", map[string]any{"replicas": int64(0)}, "", true},
		"a replication controller at 0": {"k8s:/replicationcontrollers", map[string]any{"replicas": int64(0)}, "", true},
		"a deployment at 2":             {"k8s:apps/deployments", map[string]any{"replicas": int64(2)}, "", false},
		"a deployment that says none":   {"k8s:apps/deployments", nil, "", false},
		"a daemon set":                  {"k8s:apps/daemonsets", nil, "", false},
		"a job":                         {"k8s:batch/jobs", map[string]any{"parallelism": int64(0)}, "", false},
		"while a pod is starting":       {"k8s:apps/deployments", map[string]any{"replicas": int64(0)}, corev1.PodPending, false},
	} {
		t.Run(name, func(t *testing.T) {
			clientset := fake.NewClientset()
			if c.pod != "" {
				clientset = fake.NewClientset(livePod("web", "web", c.pod))
			}
			err := lookOnce(t, c.key, c.spec, clientset)
			if c.want {
				require.ErrorIs(t, err, errNoneWanted)
			} else {
				require.NotErrorIs(t, err, errNoneWanted)
			}
			require.Len(t, clientset.Actions(), 1, "what it wants is in the object that was read")
		})
	}
}

func TestAServiceWantsNoPodWhereNothingBehindItDoes(t *testing.T) {
	template := func(app string) corev1.PodTemplateSpec {
		return corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": app, "tier": "front"}}}
	}
	named := func(name string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: name, Namespace: "ns", Labels: map[string]string{"app": name}}
	}
	count := func(n int32) *int32 { return &n }
	deployment := func(name string, replicas *int32) runtime.Object {
		return &appsv1.Deployment{ObjectMeta: named(name), Spec: appsv1.DeploymentSpec{Replicas: replicas, Template: template(name)}}
	}
	zero := deployment("web", count(0))
	job := func(conditions ...batchv1.JobCondition) runtime.Object {
		return &batchv1.Job{ObjectMeta: named("job"), Spec: batchv1.JobSpec{Template: template("web")}, Status: batchv1.JobStatus{Conditions: conditions}}
	}
	for name, c := range map[string]struct {
		objects []runtime.Object
		want    bool
	}{
		"nothing is behind it":              {nil, false},
		"only another app at 0":             {[]runtime.Object{deployment("other", count(0))}, false},
		"its deployment at 0":               {[]runtime.Object{zero}, true},
		"beside another app that runs":      {[]runtime.Object{zero, deployment("other", count(3))}, true},
		"its deployment that says none":     {[]runtime.Object{deployment("web", nil)}, false},
		"one of two still wants some":       {[]runtime.Object{zero, &appsv1.StatefulSet{ObjectMeta: named("db"), Spec: appsv1.StatefulSetSpec{Replicas: count(1), Template: template("web")}}}, false},
		"both at 0":                         {[]runtime.Object{zero, &appsv1.StatefulSet{ObjectMeta: named("db"), Spec: appsv1.StatefulSetSpec{Replicas: count(0), Template: template("web")}}}, true},
		"with its old replica sets":         {[]runtime.Object{zero, &appsv1.ReplicaSet{ObjectMeta: named("web"), Spec: appsv1.ReplicaSetSpec{Replicas: count(0), Template: template("web")}}}, true},
		"a replica set of a kind of others": {[]runtime.Object{zero, &appsv1.ReplicaSet{ObjectMeta: named("web"), Spec: appsv1.ReplicaSetSpec{Replicas: count(2), Template: template("web")}}}, false},
		"a replication controller that wants some": {[]runtime.Object{zero, &corev1.ReplicationController{ObjectMeta: named("rc"),
			Spec: corev1.ReplicationControllerSpec{Replicas: count(1), Template: &corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}}}}}}, false},
		"a daemon set":         {[]runtime.Object{zero, &appsv1.DaemonSet{ObjectMeta: named("ds"), Spec: appsv1.DaemonSetSpec{Template: template("web")}}}, false},
		"a job that goes on":   {[]runtime.Object{zero, job()}, false},
		"a job that is over":   {[]runtime.Object{zero, job(batchv1.JobCondition{Type: batchv1.JobComplete, Status: corev1.ConditionTrue})}, true},
		"only a job, and over": {[]runtime.Object{job(batchv1.JobCondition{Type: batchv1.JobFailed, Status: corev1.ConditionTrue})}, false},
	} {
		t.Run(name, func(t *testing.T) {
			err := lookOnce(t, "k8s:/services", nil, fake.NewClientset(c.objects...))
			if c.want {
				require.ErrorIs(t, err, errNoneWanted)
			} else {
				require.NotErrorIs(t, err, errNoneWanted)
			}
		})
	}

	for _, resource := range []string{"deployments", "statefulsets", "replicasets", "replicationcontrollers", "daemonsets", "jobs"} {
		t.Run(resource+" may not be listed", func(t *testing.T) {
			clientset := fake.NewClientset(zero)
			clientset.PrependReactor("list", resource, func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", nil)
			})
			require.NotErrorIs(t, lookOnce(t, "k8s:/services", nil, clientset), errNoneWanted, "it is not known")
		})
	}
	t.Run("more of them than are read", func(t *testing.T) {
		clientset := fake.NewClientset()
		clientset.PrependReactor("list", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, &appsv1.DeploymentList{ListMeta: metav1.ListMeta{Continue: "more"}, Items: []appsv1.Deployment{*zero.(*appsv1.Deployment)}}, nil
		})
		require.NotErrorIs(t, lookOnce(t, "k8s:/services", nil, clientset), errNoneWanted)
	})
	t.Run("a pod that is starting", func(t *testing.T) {
		require.NotErrorIs(t, lookOnce(t, "k8s:/services", nil, fake.NewClientset(zero, livePod("web", "web", corev1.PodPending))), errNoneWanted)
	})
}

func TestAWorkloadThatCannotBeReadIsNotKnownToWantNone(t *testing.T) {
	var refused error
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"},
			"spec": map[string]any{"replicas": int64(0), "selector": map[string]any{"matchLabels": map[string]any{"app": "web"}}}}}, refused
	})
	w := workloadOf(objects, "k8s:apps/deployments", "ns", "web", "app=web", 80, nil)
	_, err := w.pod(t.Context(), fake.NewClientset(), "ns")
	require.ErrorIs(t, err, errNoneWanted)
	refused = apierrors.NewForbidden(schema.GroupResource{Group: "apps", Resource: "deployments"}, "web", nil)
	_, err = w.pod(t.Context(), fake.NewClientset(), "ns")
	require.ErrorIs(t, err, errNoRunningPod)
	require.NotErrorIs(t, err, errNoneWanted, "it may have been scaled up since")
}

func TestAServiceThatCannotBeReadIsNotKnownToWantNone(t *testing.T) {
	var refused error
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"},
			"spec": map[string]any{"selector": map[string]any{"app": "web"}}}}, refused
	})
	none := int32(0)
	clientset := fake.NewClientset(&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns"}, Spec: appsv1.DeploymentSpec{
		Replicas: &none, Template: corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}}},
	}})
	w := workloadOf(objects, "k8s:/services", "ns", "web", "app=web", 80, nil)
	_, err := w.pod(t.Context(), clientset, "ns")
	require.ErrorIs(t, err, errNoneWanted)
	refused = apierrors.NewForbidden(schema.GroupResource{Resource: "services"}, "web", nil)
	_, err = w.pod(t.Context(), clientset, "ns")
	require.ErrorIs(t, err, errNoRunningPod)
	require.NotErrorIs(t, err, errNoneWanted, "it may select others by now")
}
