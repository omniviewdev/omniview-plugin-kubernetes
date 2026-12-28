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

// How a check reads time: it waits until a fault has lasted (lasting), says what happened lately (window), or says a state that needs no time (state).
type timing int

const (
	lasting timing = iota
	window
	state
)

// faultAt is an object that was made long ago and whose fault began so long ago, by the time the check counts from.
type timeSource struct {
	check, group, resource, kind string
	timing                       timing
	faultAt                      func(began time.Duration) map[string]any
}

const madeLongAgo = 30 * 24 * time.Hour

func timeSources() []timeSource {
	is := func(kind, status, reason string, since time.Duration) any {
		return map[string]any{"type": kind, "status": status, "reason": reason, "lastTransitionTime": ago(since)}
	}
	object := func(metadata, spec, status map[string]any) map[string]any {
		return map[string]any{"metadata": madeAgo(madeLongAgo, metadata), "spec": spec, "status": status}
	}
	pod := func(status map[string]any) map[string]any { return object(nil, nil, status) }
	waiting := func(reason string) func(time.Duration) map[string]any {
		return func(began time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Running", "conditions": []any{is("ContainersReady", "False", "ContainersNotReady", began)},
				"containerStatuses": []any{waits("app", reason, "")}})
		}
	}
	ended := func(reason string) func(time.Duration) map[string]any {
		return func(began time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Running", "containerStatuses": []any{stopped(9, reason, began)}})
		}
	}
	custom := func(more map[string]any, conditions ...any) map[string]any {
		status := map[string]any{"conditions": conditions}
		for key, value := range more {
			status[key] = value
		}
		return object(nil, nil, status)
	}
	condition := func(kind, status, reason string, more map[string]any) func(time.Duration) map[string]any {
		return func(began time.Duration) map[string]any { return custom(more, is(kind, status, reason, began)) }
	}
	ready := func() func(time.Duration) map[string]any { return condition("Ready", "False", "Failed", nil) }
	node := func(kind, status string) func(time.Duration) map[string]any { return condition(kind, status, "x", nil) }
	const provisioner = "volume.kubernetes.io/storage-provisioner"

	return []timeSource{
		{"pod.restarts", "", "pods", "Pod", state, func(time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Running", "containerStatuses": []any{map[string]any{"name": "app", "restartCount": int64(9)}}})
		}},
		{"pod.image-pull", "", "pods", "Pod", lasting, waiting("ImagePullBackOff")},
		{"pod.container-config", "", "pods", "Pod", lasting, waiting("CreateContainerConfigError")},
		{"pod.crash-loop", "", "pods", "Pod", window, ended("Error")},
		{"pod.oom-killed", "", "pods", "Pod", window, ended("OOMKilled")},
		{"pod.unschedulable", "", "pods", "Pod", lasting, func(began time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Pending", "conditions": []any{is("PodScheduled", "False", "Unschedulable", began)}})
		}},
		{"pod.not-ready", "", "pods", "Pod", lasting, func(began time.Duration) map[string]any {
			return pod(running(readyFalse(began), runs("app", false, madeLongAgo)))
		}},
		{"deployment.paused", "apps", "deployments", "Deployment", state, nil},
		{"pod.stuck-creating", "", "pods", "Pod", lasting, func(began time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Pending", "conditions": []any{is("PodScheduled", "True", "", began)}})
		}},
		{"pod.stuck-terminating", "", "pods", "Pod", lasting, func(began time.Duration) map[string]any {
			return object(map[string]any{"deletionTimestamp": ago(began)}, nil, map[string]any{})
		}},
		{"pod.failed", "", "pods", "Pod", window, func(began time.Duration) map[string]any {
			return pod(map[string]any{"phase": "Failed", "conditions": []any{is("Ready", "False", "PodFailed", began)}})
		}},
		{"deployment.cannot-create-pods", "apps", "deployments", "Deployment", lasting, condition("ReplicaFailure", "True", "FailedCreate", nil)},
		{"deployment.rollout-stuck", "apps", "deployments", "Deployment", state, condition("Progressing", "False", "ProgressDeadlineExceeded", nil)},
		{"job.failed", "batch", "jobs", "Job", state, nil},
		{"statefulset.cannot-create-pods", "apps", "statefulsets", "StatefulSet", state, nil},
		{"daemonset.cannot-create-pods", "apps", "daemonsets", "DaemonSet", state, nil},
		{"cronjob.failing", "batch", "cronjobs", "CronJob", lasting, func(began time.Duration) map[string]any {
			// It last succeeded just before the run that began to fail, and the next run is due now.
			return object(nil, map[string]any{"schedule": "@every " + began.String()}, map[string]any{"lastSuccessfulTime": ago(began + time.Second), "lastScheduleTime": ago(0)})
		}},
		{"cert-manager.not-ready", "cert-manager.io", "certificates", "Certificate", lasting, ready()},
		{"external-secrets.not-ready", "external-secrets.io", "externalsecrets", "ExternalSecret", lasting, ready()},
		{"flux-helm.not-ready", "helm.toolkit.fluxcd.io", "helmreleases", "HelmRelease", lasting, ready()},
		{"flux-kustomize.not-ready", "kustomize.toolkit.fluxcd.io", "kustomizations", "Kustomization", lasting, condition("Ready", "False", "BuildFailed", map[string]any{"lastAppliedRevision": "a"})},
		{"flux-source.not-ready", "source.toolkit.fluxcd.io", "gitrepositories", "GitRepository", lasting, func(began time.Duration) map[string]any {
			return custom(nil, is("Ready", "Unknown", "Progressing", time.Second), is("FetchFailed", "True", "GitOperationFailed", began))
		}},
		{"node.not-ready", "", "nodes", "Node", lasting, node("Ready", "False")},
		{"node.pressure", "", "nodes", "Node", lasting, node("DiskPressure", "True")},
		{"claim.lost", "", "persistentvolumeclaims", "PersistentVolumeClaim", state, func(time.Duration) map[string]any { return object(nil, nil, map[string]any{"phase": "Lost"}) }},
		{"claim.no-volume", "", "persistentvolumeclaims", "PersistentVolumeClaim", lasting, func(began time.Duration) map[string]any {
			return object(map[string]any{"annotations": map[string]any{provisioner: "p"}, "managedFields": written(began, "metadata", "annotations", provisioner)}, nil, map[string]any{"phase": "Pending"})
		}},
		{"autoscaler.cannot-scale", "autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", lasting, condition("ScalingActive", "False", "FailedGetResourceMetric", nil)},
		{"namespace.stuck", "", "namespaces", "Namespace", lasting, func(began time.Duration) map[string]any {
			return object(map[string]any{"deletionTimestamp": ago(began)}, nil, map[string]any{})
		}},
		{"apiservice.unavailable", "apiregistration.k8s.io", "apiservices", "APIService", lasting, func(began time.Duration) map[string]any {
			return object(nil, map[string]any{"service": map[string]any{"name": "s"}}, map[string]any{"conditions": []any{is("Available", "False", "MissingEndpoints", began)}})
		}},
		{"service.no-address", "", "services", "Service", lasting, func(began time.Duration) map[string]any {
			return object(map[string]any{"managedFields": written(began, "spec", "type")}, map[string]any{"type": "LoadBalancer"}, map[string]any{})
		}},
		{"access.anybody", "rbac.authorization.k8s.io", "clusterrolebindings", "ClusterRoleBinding", state, nil},
		{"access.account-is-admin", "rbac.authorization.k8s.io", "clusterrolebindings", "ClusterRoleBinding", state, nil},
		{"deployment.controls-node", "apps", "deployments", "Deployment", state, nil},
		{"statefulset.controls-node", "apps", "statefulsets", "StatefulSet", state, nil},
		{"cronjob.controls-node", "batch", "cronjobs", "CronJob", state, nil},
		{"pod.controls-node", "", "pods", "Pod", state, nil},
		{"deployment.pod-security", "apps", "deployments", "Deployment", state, nil},
		{"statefulset.pod-security", "apps", "statefulsets", "StatefulSet", state, nil},
		{"daemonset.pod-security", "apps", "daemonsets", "DaemonSet", state, nil},
		{"cronjob.pod-security", "batch", "cronjobs", "CronJob", state, nil},
		{"deployment.no-memory-limit", "apps", "deployments", "Deployment", state, nil},
		{"statefulset.no-memory-limit", "apps", "statefulsets", "StatefulSet", state, nil},
		{"daemonset.no-memory-limit", "apps", "daemonsets", "DaemonSet", state, nil},
		{"definition.old-version-stored", "apiextensions.k8s.io", "customresourcedefinitions", "CustomResourceDefinition", state, nil},
		{"quota.full", "", "resourcequotas", "ResourceQuota", state, nil},
		{"budget.blocks-drain", "policy", "poddisruptionbudgets", "PodDisruptionBudget", lasting, func(began time.Duration) map[string]any {
			return object(nil, map[string]any{"minAvailable": int64(1)}, map[string]any{"disruptionsAllowed": int64(0), "currentHealthy": int64(1), "expectedPods": int64(1),
				"conditions": []any{is("DisruptionAllowed", "False", "InsufficientPods", began)}})
		}},
		{"autoscaler.at-limit", "autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", lasting, func(began time.Duration) map[string]any {
			return object(nil, map[string]any{"maxReplicas": int64(3)}, map[string]any{"conditions": []any{is("ScalingLimited", "True", "TooManyReplicas", began)}})
		}},
		// A certificate says its own end: there is no wait to count.
		{"certificate.expired", "", "secrets", "Secret", state, nil},
		{"certificate.expires-soon", "", "secrets", "Secret", state, nil},
	}
}

// Every check counts from when its fault began, never from when the object was made: an old object with a fault of a moment ago is not told, and the same fault
// that has lasted is. Each check says in checks/README.md what its time is.
func TestEveryCheckCountsFromWhenTheFaultBegan(t *testing.T) {
	var every []string
	for _, pack := range packsOfManifest(t) {
		for _, c := range pack.Checks {
			every = append(every, strings.TrimPrefix(c.ID, pluginid.ID+"/"))
		}
	}
	readme, err := os.ReadFile("checks/README.md")
	require.NoError(t, err)

	var told []string
	for _, source := range timeSources() {
		told = append(told, source.check)
		t.Run(source.check, func(t *testing.T) {
			assert.Contains(t, string(readme), "| `"+source.check+"` |")
			outcome := func(began time.Duration) check.Outcome {
				id := pluginid.ID + "/" + source.check
				native := facts.NewNative(source.group, source.resource, source.kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
				derived := resource.Derive[*unstructured.Unstructured](native, &unstructured.Unstructured{Object: source.faultAt(began)})
				library, issues := eval.Compile(pluginid.ID, packsOfManifest(t)...)
				require.Empty(t, issues)
				compiled, ok := library.Check(id)
				require.True(t, ok, id)
				program, problems := compiled.Program(eval.Env{})
				require.Empty(t, problems)
				evaluator := eval.NewEvaluator(shown{})
				evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts)})
				out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: checkedAt}, nil)
				require.NoError(t, err)
				return out[0].Result.Outcome
			}
			switch source.timing {
			case lasting:
				assert.Equal(t, check.OutcomeClear, outcome(time.Second), "a fault of a moment ago on an old object")
				assert.Equal(t, check.OutcomeFire, outcome(2*time.Hour), "a fault that has lasted")
			case window:
				assert.Equal(t, check.OutcomeFire, outcome(time.Second), "it has just happened")
				assert.Equal(t, check.OutcomeClear, outcome(48*time.Hour), "it happened long ago")
			case state:
			}
		})
	}
	assert.ElementsMatch(t, every, told, "every check says where its time is from")
}
