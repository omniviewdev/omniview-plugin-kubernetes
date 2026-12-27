package kubernetes_test

import (
	"context"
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
		"a readiness gate is unmet": {status: running(readyFalse(10*time.Minute), runs("app", true, old)), want: map[string]string{"pod.not-ready": "The Pod is not ready."}},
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
	} {
		t.Run(name, func(t *testing.T) {
			fired, _ := found(t, brokenPod(old, tc.status))
			want := tc.want
			if want == nil {
				want = map[string]string{}
			}
			assert.Equal(t, want, fired)
		})
	}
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

// A custom resource whose Ready condition stays False is told after five minutes; one that never reported is not known, not healthy and not failing.
func TestACustomResourceThatStaysNotReady(t *testing.T) {
	condition := func(status string, since time.Duration) map[string]any {
		return map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": status, "reason": "Failed", "lastTransitionTime": ago(since)}}}
	}
	object := func(spec, status map[string]any) map[string]any {
		return map[string]any{"metadata": map[string]any{"name": "a", "namespace": "shop"}, "spec": spec, "status": status}
	}
	const certManager, flux = "cert-manager.io", "source.toolkit.fluxcd.io"
	for name, tc := range map[string]struct {
		id, group, resource, kind string
		object                    map[string]any
		want                      check.Outcome
	}{
		"a certificate":                         {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, condition("False", 10*time.Minute)), check.OutcomeFire},
		"a cluster issuer":                      {"cert-manager.not-ready", certManager, "clusterissuers", "ClusterIssuer", object(nil, condition("False", 10*time.Minute)), check.OutcomeFire},
		"a secret store":                        {"external-secrets.not-ready", "external-secrets.io", "secretstores", "SecretStore", object(nil, condition("False", time.Hour)), check.OutcomeFire},
		"a Helm release":                        {"flux-helm.not-ready", "helm.toolkit.fluxcd.io", "helmreleases", "HelmRelease", object(nil, condition("False", time.Hour)), check.OutcomeFire},
		"a kustomization":                       {"flux-kustomize.not-ready", "kustomize.toolkit.fluxcd.io", "kustomizations", "Kustomization", object(nil, condition("False", time.Hour)), check.OutcomeFire},
		"a repository":                          {"flux-source.not-ready", flux, "gitrepositories", "GitRepository", object(nil, condition("False", time.Hour)), check.OutcomeFire},
		"failing for a moment":                  {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, condition("False", 2*time.Minute)), check.OutcomeClear},
		"ready":                                 {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, condition("True", time.Hour)), check.OutcomeClear},
		"still working":                         {"flux-source.not-ready", flux, "buckets", "Bucket", object(nil, condition("Unknown", time.Hour)), check.OutcomeClear},
		"suspended":                             {"flux-source.not-ready", flux, "gitrepositories", "GitRepository", object(map[string]any{"suspend": true}, condition("False", time.Hour)), check.OutcomeClear},
		"an OCI Helm repository reports none":   {"flux-source.not-ready", flux, "helmrepositories", "HelmRepository", object(map[string]any{"type": "oci"}, nil), check.OutcomeClear},
		"a request is history, not a fault":     {"cert-manager.not-ready", certManager, "certificaterequests", "CertificateRequest", object(nil, condition("False", time.Hour)), check.OutcomeClear},
		"a chart of a release is left to it":    {"flux-source.not-ready", flux, "helmcharts", "HelmChart", object(nil, condition("False", time.Hour)), check.OutcomeClear},
		"never reported":                        {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, nil), check.OutcomeUnknown},
		"reports other conditions and no Ready": {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, map[string]any{"conditions": []any{map[string]any{"type": "Issuing", "status": "True"}}}), check.OutcomeUnknown},
		"False since no one knows when":         {"cert-manager.not-ready", certManager, "certificates", "Certificate", object(nil, map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False"}}}), check.OutcomeUnknown},
	} {
		t.Run(name, func(t *testing.T) {
			assert.Equal(t, tc.want, judged(t, tc.id, tc.group, tc.resource, tc.kind, tc.object))
		})
	}
}
