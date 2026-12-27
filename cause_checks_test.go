package kubernetes_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/check/eval"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// evidenceOf is what a check of the plugin says as evidence of an object, or nil where it does not fire.
func evidenceOf(t *testing.T, id, group, resourceName, kind string, object map[string]any) map[string]string {
	t.Helper()
	derived := resource.Derive[*unstructured.Unstructured](facts.NewNative(group, resourceName, kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster"), &unstructured.Unstructured{Object: object})
	require.NotNil(t, derived)
	library, issues := eval.Compile(pluginid.ID, packsOfManifest(t)...)
	require.Empty(t, issues)
	compiled, ok := library.Check(pluginid.ID + "/" + id)
	require.True(t, ok, id)
	program, problems := compiled.Program(eval.Env{})
	require.Empty(t, problems, id)
	evaluator := eval.NewEvaluator(shown{})
	evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts)})
	out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: checkedAt}, nil)
	require.NoError(t, err)
	require.Len(t, out, 1)
	if out[0].Result.Outcome != check.OutcomeFire {
		return nil
	}
	said := map[string]string{}
	for _, item := range out[0].Result.Evidence {
		var text string
		require.NoError(t, json.Unmarshal(item.Value, &text), "%s: %s", item.Name, item.Value)
		said[item.Name] = text
	}
	return said
}

func checkOf(t *testing.T, pack check.Pack, id string) check.Check {
	t.Helper()
	for _, one := range pack.Checks {
		if one.ID == pluginid.ID+"/"+id {
			return one
		}
	}
	t.Fatalf("no check %s", id)
	return check.Check{}
}

// A host puts a problem under the Node only where both say when their fault began: without it, what was broken before the Node was lost is said to be
// broken by it.
func TestTheNodeAndThePodsItExplainsSayWhenTheFaultBegan(t *testing.T) {
	began := func(d time.Duration) string { return ago(d) }
	lost := nodeNotReady(20 * time.Minute)
	node := evidenceOf(t, "node.not-ready", "", "nodes", "Node", lost)
	assert.Equal(t, began(20*time.Minute), node["since"])

	notReady := brokenPod(time.Hour, map[string]any{"phase": "Running",
		"conditions":        []any{map[string]any{"type": "Ready", "status": "False", "lastTransitionTime": began(30 * time.Minute)}},
		"containerStatuses": []any{map[string]any{"name": "app", "ready": false, "restartCount": int64(0), "state": map[string]any{"running": map[string]any{"startedAt": began(40 * time.Minute)}}}},
	})
	assert.Equal(t, began(30*time.Minute), evidenceOf(t, "pod.not-ready", "", "pods", "Pod", notReady)["since"])

	leaving := brokenPod(time.Hour, map[string]any{"phase": "Running"})
	leaving["metadata"].(map[string]any)["deletionTimestamp"] = began(15 * time.Minute)
	assert.Equal(t, began(15*time.Minute), evidenceOf(t, "pod.stuck-terminating", "", "pods", "Pod", leaving)["since"])

	making := brokenPod(time.Hour, map[string]any{"phase": "Pending",
		"conditions":        []any{map[string]any{"type": "PodScheduled", "status": "True", "lastTransitionTime": began(25 * time.Minute)}},
		"containerStatuses": []any{waits("app", "ContainerCreating", "")},
	})
	assert.Equal(t, began(25*time.Minute), evidenceOf(t, "pod.stuck-creating", "", "pods", "Pod", making)["since"])
}

// The Node explains what a lost Node does to a Pod, by name: a crash loop, an image or a count of restarts is not of the Node.
func TestANodeExplainsOnlyWhatALostNodeDoes(t *testing.T) {
	node := checkOf(t, clusterPack(t), "node.not-ready")
	explained := []string{}
	for _, one := range node.Explains {
		explained = append(explained, one.Class)
		assert.Equal(t, "pods", one.Via)
		assert.Equal(t, "the Pod runs on it", one.Reason)
	}
	assert.ElementsMatch(t, []string{"workloads.pod.not-ready", "workloads.pod.stuck-creating", "workloads.pod.stuck-terminating"}, explained)
	require.NotNil(t, node.Bind["pods"].Related)
	assert.Equal(t, []check.Hop{{Rel: "runs_on", Dir: check.DirectionIn, Type: "k8s:/pods"}}, node.Bind["pods"].Related.Follow)
}

func podWith(spec map[string]any, status map[string]any) podOf {
	pod := brokenPod(time.Hour, status)
	pod["spec"] = spec
	return pod
}

// cause is what evidence names as the thing that is not there.
func cause(said map[string]string) [3]string {
	return [3]string{said["causeType"], said["causeName"], said["causeState"]}
}

func TestAContainerThatCannotBeMadeNamesWhatIsNotThere(t *testing.T) {
	env := func(kind, name string, optional bool) map[string]any {
		return map[string]any{"containers": []any{map[string]any{"name": "app", "env": []any{map[string]any{"name": "A", "valueFrom": map[string]any{kind: map[string]any{"name": name, "key": "k", "optional": optional}}}}}}}
	}
	from := func(kind, name string) map[string]any {
		return map[string]any{"initContainers": []any{map[string]any{"name": "app", "envFrom": []any{map[string]any{kind: map[string]any{"name": name}}}}}}
	}
	none := [3]string{}
	for _, tc := range []struct {
		name, reason, message string
		spec                  map[string]any
		want                  [3]string
	}{
		{"a secret", "CreateContainerConfigError", `secret "db" not found`, env("secretKeyRef", "db", false), [3]string{"k8s:/secrets", "db", "missing"}},
		{"a configmap taken whole", "CreateContainerConfigError", `configmap "app" not found`, from("configMapRef", "app"), [3]string{"k8s:/configmaps", "app", "missing"}},
		{"a secret taken whole", "CreateContainerConfigError", `secret "db" not found`, from("secretRef", "db"), [3]string{"k8s:/secrets", "db", "missing"}},
		{"a key of a secret", "CreateContainerConfigError", `couldn't find key k in Secret shop/db`, env("secretKeyRef", "db", false), [3]string{"k8s:/secrets", "db", "incomplete"}},
		{"a key of a configmap", "CreateContainerConfigError", `couldn't find key k in ConfigMap shop/app`, env("configMapKeyRef", "app", false), [3]string{"k8s:/configmaps", "app", "incomplete"}},
		{"a name the Pod does not name", "CreateContainerConfigError", `secret "other" not found`, env("secretKeyRef", "db", false), none},
		{"an optional one", "CreateContainerConfigError", `secret "db" not found`, env("secretKeyRef", "db", true), none},
		{"a configmap where a secret is named", "CreateContainerConfigError", `configmap "db" not found`, env("secretKeyRef", "db", false), none},
		{"a key of another namespace", "CreateContainerConfigError", `couldn't find key k in Secret other/db`, env("secretKeyRef", "db", false), none},
		{"words of another kubelet", "CreateContainerConfigError", `Secret "db" is not found`, env("secretKeyRef", "db", false), none},
		{"words around the fixed ones", "CreateContainerConfigError", `boom: secret "db" not found`, env("secretKeyRef", "db", false), none},
		{"the runtime's error", "CreateContainerError", `secret "db" not found`, env("secretKeyRef", "db", false), none},
		{"a name no object has", "CreateContainerConfigError", `secret "a b" not found`, env("secretKeyRef", "a b", false), none},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := podWith(tc.spec, containers(waits("app", tc.reason, tc.message)))
			pod["metadata"].(map[string]any)["annotations"] = map[string]any{"causeName": "stolen", "message": `secret "stolen" not found`}
			said := evidenceOf(t, "pod.container-config", "", "pods", "Pod", pod)
			require.NotNil(t, said)
			assert.Equal(t, tc.want, cause(said))
		})
	}
}

func TestAPodThatNoNodeTakesNamesAMissingClaim(t *testing.T) {
	claims := map[string]any{"volumes": []any{map[string]any{"name": "data", "persistentVolumeClaim": map[string]any{"claimName": "data"}}}}
	unscheduled := func(message string) map[string]any {
		return map[string]any{"phase": "Pending", "conditions": []any{map[string]any{"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "message": message, "lastTransitionTime": ago(10 * time.Minute)}}}
	}
	for _, tc := range []struct {
		name, message string
		want          [3]string
	}{
		{"a claim", `0/3 nodes are available: persistentvolumeclaim "data" not found. preemption: 0/3 nodes are available.`, [3]string{"k8s:/persistentvolumeclaims", "data", "missing"}},
		{"a claim the Pod does not name", `0/3 nodes are available: persistentvolumeclaim "logs" not found.`, [3]string{}},
		{"no claim", `0/3 nodes are available: 3 Insufficient cpu.`, [3]string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			said := evidenceOf(t, "pod.unschedulable", "", "pods", "Pod", podWith(claims, unscheduled(tc.message)))
			require.NotNil(t, said)
			assert.Equal(t, tc.want, cause(said))
		})
	}
}

func TestADeploymentThatMakesNoPodsNamesAMissingAccount(t *testing.T) {
	refused := func(account, message string) map[string]any {
		return map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": map[string]any{"name": "web", "namespace": "shop"},
			"spec":   map[string]any{"template": map[string]any{"spec": map[string]any{"serviceAccountName": account}}},
			"status": map[string]any{"conditions": []any{map[string]any{"type": "ReplicaFailure", "status": "True", "reason": "FailedCreate", "message": message, "lastTransitionTime": ago(5 * time.Minute)}}}}
	}
	words := func(namespace, name string) string {
		return `pods "web-5d8f-x" is forbidden: error looking up service account ` + namespace + `/` + name + `: serviceaccount "` + name + `" not found`
	}
	for _, tc := range []struct {
		name, account, message string
		want                   [3]string
	}{
		{"an account", "runner", words("shop", "runner"), [3]string{"k8s:/serviceaccounts", "runner", "missing"}},
		{"the account of a template that names none", "", words("shop", "default"), [3]string{"k8s:/serviceaccounts", "default", "missing"}},
		{"an account the template does not name", "runner", words("shop", "other"), [3]string{}},
		{"an account of another namespace", "runner", words("other", "runner"), [3]string{}},
		{"a quota", "runner", `pods "web-5d8f-x" is forbidden: exceeded quota: q`, [3]string{}},
		{"an admission rule that quotes it", "runner", `admission webhook denied: serviceaccount "runner" not found`, [3]string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			said := evidenceOf(t, "deployment.cannot-create-pods", "apps", "deployments", "Deployment", refused(tc.account, tc.message))
			require.NotNil(t, said)
			assert.Equal(t, tc.want, cause(said))
		})
	}
}

// nodeNotReady is a Node that was made long ago and has not been ready for so long.
func nodeNotReady(since time.Duration) map[string]any {
	return map[string]any{"apiVersion": "v1", "kind": "Node", "metadata": madeAgo(24*time.Hour, nil), "spec": map[string]any{},
		"status": map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "Unknown", "reason": "NodeStatusUnknown", "lastTransitionTime": ago(since)}}}}
}
