package kubernetes_test

import (
	"context"
	"os"
	"strings"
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

// The objects of testdata/cluster are as a kind cluster of Kubernetes 1.34 served them on 2026-12-27, a few minutes after it was given their faults; managedFields are
// kept where a check reads them. A check reads the time to the minute. Each row is one of them at one time, as it was or with one thing changed, and what one check says of it: nothing where want is empty.

type object = map[string]any

var servedAs = map[string]string{
	"Pod": "pods", "Deployment": "deployments", "Job": "jobs", "CronJob": "cronjobs", "Node": "nodes", "PersistentVolumeClaim": "persistentvolumeclaims",
	"Service": "services", "HorizontalPodAutoscaler": "horizontalpodautoscalers", "APIService": "apiservices", "Namespace": "namespaces",
}

func recorded(t *testing.T, file string) object {
	t.Helper()
	data, err := os.ReadFile("testdata/cluster/" + file + ".json")
	require.NoError(t, err)
	// As the plugin's watch decodes them: whole numbers are int64.
	out := &unstructured.Unstructured{}
	require.NoError(t, out.UnmarshalJSON(data))
	return out.Object
}

// said is the message of a check on an object at a time, or empty where it says nothing is wrong.
func said(t *testing.T, id string, o object, now string) string {
	t.Helper()
	at, err := time.Parse(time.RFC3339, now)
	require.NoError(t, err)
	apiVersion, kind := o["apiVersion"].(string), o["kind"].(string)
	group, _, grouped := strings.Cut(apiVersion, "/")
	if !grouped {
		group = ""
	}
	native := facts.NewNative(group, servedAs[kind], kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
	derived := resource.Derive[*unstructured.Unstructured](native, &unstructured.Unstructured{Object: o})
	require.NotNil(t, derived)
	for _, pack := range []check.Pack{workloadPack(t), clusterPack(t)} {
		library, issues := eval.Compile(pluginid.ID, pack)
		require.Empty(t, issues)
		compiled, ok := library.Check(pluginid.ID + "/" + id)
		if !ok {
			continue
		}
		require.True(t, compiled.Matches(pluginid.ResourceProvider, "k8s:"+group+"/"+servedAs[kind]), "the check reads the kind")
		program, problems := compiled.Program(eval.Env{})
		require.Empty(t, problems)
		evaluator := eval.NewEvaluator(shown{})
		evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts)})
		out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: at}, nil)
		require.NoError(t, err)
		require.Len(t, out, 1)
		require.NotEqual(t, check.OutcomeUnknown, out[0].Result.Outcome, "a real object says its times")
		if out[0].Result.Outcome != check.OutcomeFire {
			return ""
		}
		return out[0].Result.Message
	}
	require.Fail(t, "no such check", id)
	return ""
}

func condition(o object, kind string) object {
	for _, value := range o["status"].(object)["conditions"].([]any) {
		if c := value.(object); c["type"] == kind {
			return c
		}
	}
	return nil
}

func part(o object, name string) object { return o[name].(object) }

// set writes the members of values into a condition of the object.
func set(kind string, values object) func(object) {
	return func(o object) {
		c := condition(o, kind)
		for key, value := range values {
			c[key] = value
		}
	}
}

func put(member, key string, value any) func(object) {
	return func(o object) { part(o, member)[key] = value }
}

func ownedBy(kind string) func(object) {
	return put("metadata", "ownerReferences", []any{object{"apiVersion": "v1", "kind": kind, "name": "a", "uid": "u", "controller": true}})
}

func writtenAt(manager, at string) func(object) {
	return func(o object) {
		for _, value := range part(o, "metadata")["managedFields"].([]any) {
			if m := value.(object); m["manager"] == manager {
				m["time"] = at
			}
		}
	}
}

func TestChecksOnObjectsOfARealCluster(t *testing.T) {
	const (
		creating    = "Its containers are still being made."
		held        = "It is still there (finalizers: example.test/hold)."
		refused     = "New Pods are refused: exceeded quota: none, requested: pods=1, used: pods=0, limited: pods=0"
		stuck       = "The new version is past its deadline."
		gaveUp      = "It gave up (BackoffLimitExceeded)."
		cronjob     = "Its runs since the last success have not succeeded."
		notReady    = "The Node is not ready (NodeStatusUnknown)."
		lost        = "The volume of the claim no longer exists."
		noVolume    = "No volume has been made for the claim."
		noAddress   = "No load balancer has given it an address."
		cannotScale = "It cannot scale (FailedGetResourceMetric)."
		apiDown     = "It is not available (ServiceNotFound)."
	)
	waiting := func(reason string) func(object) {
		return func(o object) {
			container := part(o, "status")["containerStatuses"].([]any)[0].(object)
			container["state"] = object{"waiting": object{"reason": reason}}
		}
	}
	pressed := func(kinds ...string) func(object) {
		return func(o object) {
			for _, kind := range kinds {
				set(kind, object{"status": "True", "lastTransitionTime": "2026-12-27T02:40:00Z"})(o)
			}
		}
	}
	network := func(o object) {
		status := part(o, "status")
		status["conditions"] = append(status["conditions"].([]any), object{"type": "NetworkUnavailable", "status": "True", "lastTransitionTime": "2026-12-27T02:40:00Z"})
	}
	currentlyDown := set("ScalingActive", object{"message": "unable to fetch metrics from resource metrics API: the server is currently unable to handle the request (get pods.metrics.k8s.io)"})

	for name, row := range map[string]struct {
		check, file, at, want string
		change                func(object)
	}{
		"a Secret that is missing, past ten minutes":    {"pod.stuck-creating", "pod-creating", "2026-12-27T02:36:00Z", creating, nil},
		"a Secret that is missing, for nine":            {"pod.stuck-creating", "pod-creating", "2026-12-27T02:34:00Z", "", nil},
		"given a node a moment ago":                     {"pod.stuck-creating", "pod-creating", "2026-12-27T02:40:00Z", "", set("PodScheduled", object{"lastTransitionTime": "2026-12-27T02:39:00Z"})},
		"given no node":                                 {"pod.stuck-creating", "pod-creating", "2026-12-27T02:40:00Z", "", set("PodScheduled", object{"status": "False"})},
		"an image it cannot pull":                       {"pod.stuck-creating", "pod-creating", "2026-12-27T02:40:00Z", "", waiting("ImagePullBackOff")},
		"an init container at work":                     {"pod.stuck-creating", "pod-initlong", "2026-12-27T02:40:00Z", "", nil},
		"a finalizer holds it":                          {"pod.stuck-terminating", "pod-held", "2026-12-27T02:30:00Z", held, nil},
		"held for under five minutes":                   {"pod.stuck-terminating", "pod-held", "2026-12-27T02:29:45Z", "", nil},
		"not being deleted":                             {"pod.stuck-terminating", "pod-creating", "2026-12-27T02:40:00Z", "", nil},
		"turned away by its node":                       {"pod.failed", "pod-turnedaway", "2026-12-27T02:35:00Z", "The Pod failed (OutOfcpu).", nil},
		"turned away a day ago":                         {"pod.failed", "pod-turnedaway", "2026-12-28T02:31:00Z", "", nil},
		"a program that ended with an error":            {"pod.failed", "pod-failed", "2026-12-27T02:35:00Z", "The Pod failed (Error).", nil},
		"one that another replaces":                     {"pod.failed", "pod-failed", "2026-12-27T02:35:00Z", "", ownedBy("ReplicaSet")},
		"evicted, and replaced":                         {"pod.failed", "pod-evicted", "2026-12-27T02:35:00Z", "The Pod failed (Evicted).", ownedBy("ReplicaSet")},
		"evicted, of a Job":                             {"pod.failed", "pod-evicted", "2026-12-27T02:35:00Z", "", ownedBy("Job")},
		"running":                                       {"pod.failed", "pod-healthy", "2026-12-27T02:35:00Z", "", nil},
		"refused by a quota":                            {"deployment.cannot-create-pods", "deploy-refused", "2026-12-27T02:26:00Z", refused, nil},
		"refused for under a minute":                    {"deployment.cannot-create-pods", "deploy-refused", "2026-12-27T02:25:30Z", "", nil},
		"Pods it cannot delete":                         {"deployment.cannot-create-pods", "deploy-refused", "2026-12-27T02:26:00Z", "", set("ReplicaFailure", object{"reason": "FailedDelete"})},
		"refused, and scaled to zero":                   {"deployment.cannot-create-pods", "deploy-refused", "2026-12-27T02:26:00Z", "", put("spec", "replicas", int64(0))},
		"nothing refused":                               {"deployment.cannot-create-pods", "deploy-healthy", "2026-12-27T02:40:00Z", "", nil},
		"past its progress deadline":                    {"deployment.rollout-stuck", "deploy-stuck", "2026-12-27T02:26:00Z", stuck, nil},
		"paused past it":                                {"deployment.rollout-stuck", "deploy-stuck", "2026-12-27T02:26:00Z", "", put("spec", "paused", true)},
		"progressing":                                   {"deployment.rollout-stuck", "deploy-stuck", "2026-12-27T02:26:00Z", "", set("Progressing", object{"status": "True"})},
		"refused, which says more":                      {"deployment.rollout-stuck", "deploy-refused", "2026-12-27T02:26:00Z", "", set("Progressing", object{"status": "False", "reason": "ProgressDeadlineExceeded"})},
		"a Job at its backoff limit":                    {"job.failed", "job-gaveup", "2026-12-27T03:00:00Z", gaveUp, nil},
		"a day ago":                                     {"job.failed", "job-gaveup", "2026-12-28T02:25:00Z", "", nil},
		"not given up":                                  {"job.failed", "job-gaveup", "2026-12-27T03:00:00Z", "", set("Failed", object{"status": "False"})},
		"a Job of a CronJob":                            {"job.failed", "job-gaveup", "2026-12-27T03:00:00Z", "", ownedBy("CronJob")},
		"a Node whose kubelet stopped":                  {"node.not-ready", "node-notready", "2026-12-27T02:35:00Z", notReady, nil},
		"made under ten minutes ago":                    {"node.not-ready", "node-notready", "2026-12-27T02:33:00Z", "", nil},
		"cordoned, for under fifteen minutes":           {"node.not-ready", "node-notready", "2026-12-27T02:40:00Z", "", put("spec", "unschedulable", true)},
		"cordoned, for longer":                          {"node.not-ready", "node-notready", "2026-12-27T02:42:00Z", notReady, put("spec", "unschedulable", true)},
		"shut down by its cloud":                        {"node.not-ready", "node-notready", "2026-12-27T02:35:00Z", "", put("spec", "taints", []any{object{"key": "node.cloudprovider.kubernetes.io/shutdown", "effect": "NoSchedule"}})},
		"a ready Node":                                  {"node.not-ready", "node-ready", "2026-12-27T02:45:00Z", "", nil},
		"short of memory":                               {"node.pressure", "node-ready", "2026-12-27T02:45:00Z", "The Node is short of memory.", pressed("MemoryPressure")},
		"short of disk":                                 {"node.pressure", "node-ready", "2026-12-27T02:45:00Z", "The Node is short of disk.", pressed("DiskPressure")},
		"short of process ids":                          {"node.pressure", "node-ready", "2026-12-27T02:45:00Z", "The Node is short of process ids.", pressed("PIDPressure")},
		"short of two":                                  {"node.pressure", "node-ready", "2026-12-27T02:45:00Z", "The Node is short of memory and disk.", pressed("MemoryPressure", "DiskPressure")},
		"without its network":                           {"node.pressure", "node-ready", "2026-12-27T02:45:00Z", "The Node has no network.", network},
		"short for under two minutes":                   {"node.pressure", "node-ready", "2026-12-27T02:41:00Z", "", pressed("MemoryPressure")},
		"short of nothing it knows of":                  {"node.pressure", "node-notready", "2026-12-27T02:45:00Z", "", nil},
		"its volume deleted":                            {"claim.lost", "claim-lost", "2026-12-27T02:30:00Z", lost, nil},
		"waiting for a volume":                          {"claim.lost", "claim-waiting", "2026-12-27T02:30:00Z", "", nil},
		"asked of a provisioner that is not there":      {"claim.no-volume", "claim-firstpod", "2026-12-27T02:35:00Z", noVolume, nil},
		"asked under ten minutes ago":                   {"claim.no-volume", "claim-firstpod", "2026-12-27T02:34:45Z", "", nil},
		"asked long after it was made":                  {"claim.no-volume", "claim-firstpod", "2026-12-27T02:39:00Z", "", writtenAt("kube-controller-manager", "2026-12-27T02:30:00Z")},
		"waiting for its first Pod":                     {"claim.no-volume", "claim-waiting", "2026-12-28T00:00:00Z", "", nil},
		"a LoadBalancer on a cluster that has none":     {"service.no-address", "service-web", "2026-12-27T02:35:00Z", noAddress, nil},
		"one for under ten minutes":                     {"service.no-address", "service-web", "2026-12-27T02:34:45Z", "", nil},
		"one since long after it was made":              {"service.no-address", "service-web", "2026-12-27T02:39:00Z", "", writtenAt("kubectl-patch", "2026-12-27T02:30:00Z")},
		"one with an address":                           {"service.no-address", "service-web", "2026-12-27T02:40:00Z", "", put("status", "loadBalancer", object{"ingress": []any{object{"ip": "10.0.0.1"}}})},
		"a Service inside the cluster":                  {"service.no-address", "service-healthy", "2026-12-27T02:40:00Z", "", nil},
		"an autoscaler with no metrics to read":         {"autoscaler.cannot-scale", "hpa-scaler", "2026-12-27T02:31:00Z", cannotScale, nil},
		"for under five minutes":                        {"autoscaler.cannot-scale", "hpa-scaler", "2026-12-27T02:29:30Z", "", nil},
		"whose metrics API does not answer":             {"autoscaler.cannot-scale", "hpa-scaler", "2026-12-27T02:31:00Z", "", currentlyDown},
		"whose target is at zero":                       {"autoscaler.cannot-scale", "hpa-scaler", "2026-12-27T02:31:00Z", "", set("ScalingActive", object{"reason": "ScalingDisabled"})},
		"an API whose service is not there":             {"apiservice.unavailable", "apiservice-down", "2026-12-27T02:30:00Z", apiDown, nil},
		"for under five minutes of it":                  {"apiservice.unavailable", "apiservice-down", "2026-12-27T02:29:30Z", "", nil},
		"one of which it is not known":                  {"apiservice.unavailable", "apiservice-down", "2026-12-27T02:30:00Z", "", set("Available", object{"status": "Unknown"})},
		"a built-in API":                                {"apiservice.unavailable", "apiservice-builtin", "2026-12-27T02:40:00Z", "", set("Available", object{"status": "False", "lastTransitionTime": "2026-12-27T02:00:00Z"})},
		"a Namespace that a finalizer keeps from going": {"namespace.stuck", "namespace-stays", "2026-12-27T02:35:00Z", "It is still being deleted: ", nil},
		"deleted under ten minutes ago":                 {"namespace.stuck", "namespace-stays", "2026-12-27T02:34:45Z", "", nil},
	} {
		t.Run(row.check+"/"+name, func(t *testing.T) {
			o := recorded(t, row.file)
			if row.change != nil {
				row.change(o)
			}
			message := said(t, row.check, o, row.at)
			if strings.HasSuffix(row.want, ": ") {
				require.Truef(t, strings.HasPrefix(message, row.want), "%q", message)
				assert.Contains(t, message, "finalizers")
				return
			}
			assert.Equal(t, row.want, message)
		})
	}

	// A CronJob that runs every minute and fails each time, and one that succeeds.
	t.Run("cronjob.failing", func(t *testing.T) {
		const id = "cronjob.failing"
		going, over := recorded(t, "cronjob-failing"), recorded(t, "cronjob-failing-next")
		assert.Empty(t, said(t, id, going, "2026-12-27T02:36:00Z"), "every run since it was made still goes")
		// The first run gives up, and the controller takes it from status.active.
		status := over["status"].(map[string]any)
		status["active"] = status["active"].([]any)[1:]
		assert.Empty(t, said(t, id, over, "2026-12-27T02:30:00Z"), "for five minutes and no longer")
		assert.Equal(t, cronjob, said(t, id, over, "2026-12-27T02:31:00Z"))
		assert.Empty(t, said(t, id, recorded(t, "cronjob-fine"), "2026-12-27T02:40:00Z"))
		put("status", "lastSuccessfulTime", "2026-12-27T02:31:30Z")(over)
		assert.Empty(t, said(t, id, over, "2026-12-27T02:40:00Z"), "a success ends it")
		put("spec", "suspend", true)(going)
		assert.Empty(t, said(t, id, going, "2026-12-27T02:40:00Z"), "suspended")
	})

}
