package kubernetes_test

import (
	"context"
	"maps"
	"slices"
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

func readyFalse(since time.Duration) map[string]any {
	return map[string]any{"type": "Ready", "status": "False", "reason": "ContainersNotReady", "lastTransitionTime": ago(since)}
}

func runs(name string, ready bool, since time.Duration) map[string]any {
	return map[string]any{"name": name, "image": "shop/" + name + ":1", "ready": ready, "started": true, "restartCount": int64(0),
		"state": map[string]any{"running": map[string]any{"startedAt": ago(since)}}}
}

func ended(name string, code int64) map[string]any {
	return map[string]any{"name": name, "image": "shop/" + name + ":1", "ready": false, "restartCount": int64(0),
		"state": map[string]any{"terminated": map[string]any{"reason": "Completed", "exitCode": code}}}
}

func running(ready map[string]any, statuses ...any) map[string]any {
	return map[string]any{"phase": "Running", "conditions": []any{ready}, "containerStatuses": statuses}
}

// A Pod that only stays not ready is told after five minutes, and nothing of one that is starting, finishing or has a cause of its own.
func TestAPodThatStaysNotReady(t *testing.T) {
	const old = 30 * time.Minute
	unready := map[string]string{"pod.not-ready": "Container app is not ready."}
	initDone := map[string]any{"name": "migrate", "ready": true, "restartCount": int64(0), "state": map[string]any{"terminated": map[string]any{"reason": "Completed", "exitCode": int64(0)}}}
	starting := runs("app", false, old)
	starting["started"] = false
	restarting := waits("app", "CrashLoopBackOff", "")
	for name, tc := range map[string]struct {
		status map[string]any
		want   map[string]string
	}{
		"its probe fails":           {status: running(readyFalse(10*time.Minute), runs("app", false, old)), want: unready},
		"a sidecar's probe fails":   {status: map[string]any{"phase": "Running", "conditions": []any{readyFalse(10 * time.Minute)}, "initContainerStatuses": []any{initDone, runs("proxy", false, old)}, "containerStatuses": []any{runs("app", true, old)}}, want: map[string]string{"pod.not-ready": "Container proxy is not ready."}},
		"a readiness gate is unmet": {status: running(readyFalse(10*time.Minute), runs("app", true, old)), want: map[string]string{"pod.not-ready": "The Pod on node worker-2 is not ready."}},
		"a rollout in progress":     {status: running(readyFalse(40*time.Second), runs("app", false, 40*time.Second))},
		"init containers still run": {status: map[string]any{"phase": "Pending", "conditions": []any{readyFalse(old)}, "initContainerStatuses": []any{runs("migrate", false, old)}, "containerStatuses": []any{waits("app", "PodInitializing", "")}}},
		// The condition has been False since the Pod was made; its container has run for a minute.
		"just past long init containers":   {status: map[string]any{"phase": "Running", "conditions": []any{readyFalse(old)}, "initContainerStatuses": []any{initDone}, "containerStatuses": []any{runs("app", false, time.Minute)}}},
		"its startup probe has not passed": {status: running(readyFalse(old), starting)},
		"a Job's sidecar after its work":   {status: running(readyFalse(old), ended("work", 0), runs("proxy", true, old))},
		"a Job that is done":               {status: map[string]any{"phase": "Succeeded", "conditions": []any{readyFalse(old)}, "containerStatuses": []any{ended("work", 0)}}},
		"no readiness probe":               {status: running(map[string]any{"type": "Ready", "status": "True", "lastTransitionTime": ago(old)}, runs("app", true, old))},
		"no Ready condition":               {status: map[string]any{"phase": "Running", "containerStatuses": []any{runs("app", false, old)}}},
		"readiness is not known":           {status: running(map[string]any{"type": "Ready", "status": "Unknown", "lastTransitionTime": ago(old)}, runs("app", false, old))},
		"a container waits to restart":     {status: running(readyFalse(old), restarting, runs("proxy", false, old))},
		"no container reported":            {status: running(readyFalse(old))},
		"a Pod of unknown phase":           {status: map[string]any{"phase": "Unknown", "conditions": []any{readyFalse(old)}, "containerStatuses": []any{runs("app", false, old)}}},
	} {
		t.Run(name, func(t *testing.T) {
			pod := brokenPod(old, tc.status)
			pod["spec"] = map[string]any{"nodeName": "worker-2"}
			fired, _ := found(t, pod)
			want := tc.want
			if want == nil {
				want = map[string]string{}
			}
			assert.Equal(t, want, fired)
		})
	}
}

// A Pod that restarted often and stays not ready is one finding: the count until it has been not ready for five minutes, and that from then on.
func TestAPodThatRestartedAndStaysNotReadyIsOneFinding(t *testing.T) {
	restarted := runs("app", false, 30*time.Minute)
	restarted["restartCount"] = int64(9)
	for since, want := range map[time.Duration]string{2 * time.Minute: "pod.restarts", 10 * time.Minute: "pod.not-ready"} {
		fired, _ := found(t, brokenPod(time.Hour, running(readyFalse(since), restarted)))
		assert.Equal(t, []string{want}, slices.Collect(maps.Keys(fired)), "not ready for %s", since)
	}
}

// judgement is a custom resource and what a check says of it.
type judgement struct {
	id, group, resource, kind string
	object                    map[string]any
	want                      check.Outcome
}

// judged is what the pack's check of a custom resource's group says of an object, from the facts the plugin derives of it.
func judged(t *testing.T, id, group, resourceName, kind string, object map[string]any) check.Outcome {
	t.Helper()
	derived := resource.Derive[*unstructured.Unstructured](facts.NewNative(group, resourceName, kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster"), &unstructured.Unstructured{Object: object})
	require.NotNil(t, derived)
	require.NoError(t, resource.ValidateDerivedFacts(resource.ResourceType{Type: "k8s:" + group + "/" + resourceName, Facts: facts.Fields(group, resourceName), Links: facts.Links(group, resourceName)}, *derived))
	library, issues := eval.Compile(pluginid.ID, workloadPack(t))
	require.Empty(t, issues)
	compiled, ok := library.Check(pluginid.ID + "/" + id)
	require.True(t, ok, id)
	require.True(t, compiled.Matches(pluginid.ResourceProvider, "k8s:"+group+"/"+resourceName), "the check reads the kind")
	program, problems := compiled.Program(eval.Env{})
	require.Empty(t, problems)
	evaluator := eval.NewEvaluator(shown{})
	evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts)})
	out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: checkedAt}, nil)
	require.NoError(t, err)
	require.Len(t, out, 1)
	return out[0].Result.Outcome
}

// conditionOf is a condition as the controllers write it, changed so long ago.
func conditionOf(kind, status, reason string, since time.Duration) map[string]any {
	return map[string]any{"type": kind, "status": status, "reason": reason, "lastTransitionTime": ago(since)}
}

// custom is a custom resource that was made so long ago, with the status a controller has written.
func custom(made time.Duration, spec, status map[string]any) map[string]any {
	return map[string]any{"metadata": map[string]any{"name": "a", "namespace": "shop", "creationTimestamp": ago(made), "generation": int64(2)}, "spec": spec, "status": status}
}

func conditions(more map[string]any, each ...map[string]any) map[string]any {
	list := make([]any, len(each))
	for i, condition := range each {
		list[i] = condition
	}
	status := map[string]any{"conditions": list}
	maps.Copy(status, more)
	return status
}

// A custom resource that stays failing is told; one that has only just been made or has only just failed is left alone, and one that cannot be read is not known.
// The Flux cases are shaped as Flux 2.6 wrote them.
func TestACustomResourceThatStaysNotReady(t *testing.T) {
	const (
		certManager, secrets = "cert-manager.io", "external-secrets.io"
		sources              = "source.toolkit.fluxcd.io"
		helm, kustomize      = "helm.toolkit.fluxcd.io", "kustomize.toolkit.fluxcd.io"
		old, fresh           = time.Hour, time.Minute
	)
	certificate := func(object map[string]any, want check.Outcome) judgement {
		return judgement{"cert-manager.not-ready", certManager, "certificates", "Certificate", object, want}
	}
	repository := func(want check.Outcome, each ...map[string]any) judgement {
		return judgement{"flux-source.not-ready", sources, "gitrepositories", "GitRepository", custom(old, nil, conditions(nil, each...)), want}
	}
	release := func(object map[string]any, want check.Outcome) judgement {
		return judgement{"flux-helm.not-ready", helm, "helmreleases", "HelmRelease", object, want}
	}
	kustomization := func(object map[string]any, want check.Outcome) judgement {
		return judgement{"flux-kustomize.not-ready", kustomize, "kustomizations", "Kustomization", object, want}
	}
	failing := conditions(nil, conditionOf("Ready", "False", "Failed", old))
	applied := map[string]any{"lastAppliedRevision": "main@sha1:aaaa", "lastAttemptedRevision": "main@sha1:aaaa", "observedGeneration": int64(2)}
	retried := conditionOf("Reconciling", "True", "ProgressingWithRetry", fresh)
	trying := conditionOf("Ready", "Unknown", "Progressing", fresh)
	justFailed := conditionOf("Ready", "False", "ArtifactFailed", fresh)
	released := conditionOf("Released", "False", "UpgradeFailed", fresh)
	deleted := custom(old, nil, failing)
	deleted["metadata"].(map[string]any)["deletionTimestamp"] = ago(fresh)
	earlier := conditionOf("Ready", "False", "Failed", old)
	earlier["observedGeneration"] = int64(1)

	for name, tc := range map[string]judgement{
		"a certificate":    certificate(custom(old, nil, failing), check.OutcomeFire),
		"a cluster issuer": {"cert-manager.not-ready", certManager, "clusterissuers", "ClusterIssuer", custom(old, nil, failing), check.OutcomeFire},
		"a secret store":   {"external-secrets.not-ready", secrets, "secretstores", "SecretStore", custom(old, nil, failing), check.OutcomeFire},

		"failing for a moment":                     certificate(custom(old, nil, conditions(nil, conditionOf("Ready", "False", "Failed", 2*time.Minute))), check.OutcomeClear),
		"ready":                                    certificate(custom(old, nil, conditions(nil, conditionOf("Ready", "True", "Ready", old))), check.OutcomeClear),
		"deleted":                                  certificate(deleted, check.OutcomeClear),
		"a spec that changed since the failure":    certificate(custom(old, nil, conditions(nil, earlier)), check.OutcomeClear),
		"new and not reported yet":                 certificate(custom(fresh, nil, nil), check.OutcomeClear),
		"new with other conditions and no Ready":   certificate(custom(fresh, nil, conditions(nil, conditionOf("Issuing", "True", "DoesNotExist", fresh))), check.OutcomeClear),
		"never reported":                           certificate(custom(old, nil, nil), check.OutcomeUnknown),
		"reports other conditions and no Ready":    certificate(custom(old, nil, conditions(nil, conditionOf("Issuing", "True", "DoesNotExist", old))), check.OutcomeUnknown),
		"False since no one knows when":            certificate(custom(old, nil, conditions(nil, map[string]any{"type": "Ready", "status": "False"})), check.OutcomeUnknown),
		"a request is history, not a fault":        {"cert-manager.not-ready", certManager, "certificaterequests", "CertificateRequest", custom(old, nil, failing), check.OutcomeClear},
		"a chart of a release is left to it":       {"flux-source.not-ready", sources, "helmcharts", "HelmChart", custom(old, nil, failing), check.OutcomeClear},
		"suspended":                                {"flux-source.not-ready", sources, "gitrepositories", "GitRepository", custom(old, map[string]any{"suspend": true}, failing), check.OutcomeClear},
		"an OCI Helm repository reports none":      {"flux-source.not-ready", sources, "helmrepositories", "HelmRepository", custom(old, map[string]any{"type": "oci"}, nil), check.OutcomeClear},
		"a bucket still working":                   {"flux-source.not-ready", sources, "buckets", "Bucket", custom(old, nil, conditions(nil, trying)), check.OutcomeClear},
		"a repository that stays False":            repository(check.OutcomeFire, conditionOf("Ready", "False", "Failed", old)),
		"a fetch that fails, between two tries":    repository(check.OutcomeFire, justFailed, conditionOf("FetchFailed", "True", "GitOperationFailed", old)),
		"a fetch that fails, while it tries again": repository(check.OutcomeFire, trying, conditionOf("FetchFailed", "True", "GitOperationFailed", old)),
		"a fetch that has only just failed":        repository(check.OutcomeClear, justFailed, conditionOf("FetchFailed", "True", "GitOperationFailed", fresh)),

		"a release that stays False":                release(custom(old, nil, failing), check.OutcomeFire),
		"a release retried, between two tries":      release(custom(old, nil, conditions(map[string]any{"failures": int64(2)}, conditionOf("Ready", "False", "RollbackSucceeded", fresh), released, retried)), check.OutcomeFire),
		"a release retried, while it tries again":   release(custom(old, nil, conditions(map[string]any{"failures": int64(3)}, trying, released)), check.OutcomeFire),
		"a release that waits for its chart":        release(custom(old, nil, conditions(nil, conditionOf("Ready", "False", "SourceNotReady", fresh))), check.OutcomeClear),
		"a release that failed once, just now":      release(custom(old, nil, conditions(map[string]any{"failures": int64(1)}, trying, released)), check.OutcomeClear),
		"a release whose one failure stands":        release(custom(old, nil, conditions(map[string]any{"failures": int64(1)}, trying, conditionOf("Released", "False", "InstallFailed", old))), check.OutcomeFire),
		"a healthy release that still counts tries": release(custom(old, nil, conditions(map[string]any{"failures": int64(3)}, conditionOf("Ready", "True", "UpgradeSucceeded", fresh), released)), check.OutcomeClear),
		"a release whose values changed, not tried": release(custom(old, nil, conditions(map[string]any{"failures": int64(3)}, earlier)), check.OutcomeClear),

		"a kustomization that stays False":           kustomization(custom(old, nil, failing), check.OutcomeFire),
		"broken after it applied, between two tries": kustomization(custom(old, nil, conditions(applied, justFailed, retried)), check.OutcomeFire),
		"a routine reconciliation":                   kustomization(custom(old, nil, conditions(applied, trying)), check.OutcomeClear),
		"a new revision that has not applied, tried": kustomization(custom(old, nil, conditions(map[string]any{"lastAppliedRevision": "main@sha1:aaaa", "lastAttemptedRevision": "main@sha1:bbbb", "observedGeneration": int64(2)}, trying)), check.OutcomeUnknown),
		"a new spec that has not applied, trying":    kustomization(custom(old, nil, conditions(map[string]any{"lastAppliedRevision": "main@sha1:aaaa", "observedGeneration": int64(1)}, trying)), check.OutcomeUnknown),
		"never applied, while it tries again":        kustomization(custom(old, nil, conditions(map[string]any{"observedGeneration": int64(-1)}, trying)), check.OutcomeUnknown),
		"never applied, between two tries":           kustomization(custom(old, nil, conditions(nil, justFailed, retried)), check.OutcomeFire),
		"new, between two tries":                     kustomization(custom(fresh, nil, conditions(nil, justFailed, retried)), check.OutcomeClear),
		"new, on its first try":                      kustomization(custom(fresh, nil, conditions(nil, trying)), check.OutcomeClear),
		"waits for another that it depends on":       kustomization(custom(old, nil, conditions(nil, conditionOf("Ready", "False", "DependencyNotReady", fresh))), check.OutcomeClear),
	} {
		t.Run(name, func(t *testing.T) {
			assert.Equal(t, tc.want, judged(t, tc.id, tc.group, tc.resource, tc.kind, tc.object))
		})
	}
}

// What a finding says of a release that is retried stays the same through a retry, whatever Ready says by turns: a snooze of it holds.
func TestARetriedReleaseSaysOneReason(t *testing.T) {
	said := func(ready map[string]any) resource.FactValue {
		object := custom(time.Hour, nil, conditions(map[string]any{"failures": int64(2)}, ready, conditionOf("Released", "False", "UpgradeFailed", 10*time.Minute)))
		native := facts.NewNative("helm.toolkit.fluxcd.io", "helmreleases", "HelmRelease", facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
		return resource.Derive[*unstructured.Unstructured](native, &unstructured.Unstructured{Object: object}).Facts[facts.ReadyCondition]
	}
	between := said(conditionOf("Ready", "False", "RollbackSucceeded", time.Minute))

	assert.Equal(t, between, said(conditionOf("Ready", "False", "UpgradeFailed", 30*time.Second)))
	assert.Equal(t, between, said(conditionOf("Ready", "Unknown", "Progressing", time.Second)))
}
