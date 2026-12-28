package kubernetes_test

import (
	"context"
	"os"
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

func clusterPack(t *testing.T) check.Pack {
	t.Helper()
	data, err := os.ReadFile("checks/cluster.yaml")
	require.NoError(t, err)
	pack, err := check.DecodePack(data)
	require.NoError(t, err)
	// A check of this pack explains checks of the others, so they are sound as one set, as a host compiles them.
	require.Empty(t, check.Validate(pluginid.ID, packsOfManifest(t)...))
	return pack
}

// clusterOutcome is what a check of the cluster pack says of an object, from the facts the plugin derives of it.
func clusterOutcome(t *testing.T, id, group, resourceName, kind string, object map[string]any) check.Outcome {
	t.Helper()
	derived := resource.Derive[*unstructured.Unstructured](facts.NewNative(group, resourceName, kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster"), &unstructured.Unstructured{Object: object})
	require.NotNil(t, derived)
	require.NoError(t, resource.ValidateDerivedFacts(resource.ResourceType{Type: "k8s:" + group + "/" + resourceName, Facts: facts.Fields(group, resourceName), Links: facts.Links(group, resourceName)}, *derived))
	library, issues := eval.Compile(pluginid.ID, packsOfManifest(t)...)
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

// madeAgo is the metadata of an object that was made so long ago.
func madeAgo(made time.Duration, more map[string]any) map[string]any {
	metadata := map[string]any{"name": "a", "creationTimestamp": ago(made)}
	for key, value := range more {
		metadata[key] = value
	}
	return metadata
}

// The Nodes, claims, autoscalers and the cluster's own parts: what each check says, and every case that is not a fault.
func TestClusterChecks(t *testing.T) {
	const old = time.Hour
	condition := func(kind, status, reason string, since time.Duration) any {
		return map[string]any{"type": kind, "status": status, "reason": reason, "lastTransitionTime": ago(since)}
	}
	node := func(made time.Duration, metadata, spec map[string]any, conditions ...any) map[string]any {
		return map[string]any{"metadata": madeAgo(made, metadata), "spec": spec, "status": map[string]any{"conditions": conditions}}
	}
	tainted := func(key string) map[string]any {
		return map[string]any{"taints": []any{map[string]any{"key": key, "effect": "NoSchedule"}}}
	}
	deleting := map[string]any{"deletionTimestamp": ago(time.Minute)}
	// A provisioner annotation is written when the volume is asked for: here when the claim was made.
	claim := func(made time.Duration, metadata map[string]any, phase string) map[string]any {
		whole := madeAgo(made, metadata)
		if annotations, ok := whole["annotations"].(map[string]any); ok {
			for name := range annotations {
				whole["managedFields"] = written(made, "metadata", "annotations", name)
			}
		}
		return map[string]any{"metadata": whole, "status": map[string]any{"phase": phase}}
	}
	asked := func(key string) map[string]any {
		return map[string]any{"annotations": map[string]any{key: "rancher.io/local-path"}}
	}
	const provisioner, beta = "volume.kubernetes.io/storage-provisioner", "volume.beta.kubernetes.io/storage-provisioner"
	autoscaler := func(conditions ...any) map[string]any {
		return map[string]any{"metadata": madeAgo(old, nil), "status": map[string]any{"conditions": conditions}}
	}
	namespace := func(deleted string) map[string]any {
		metadata := madeAgo(old, nil)
		if deleted != "" {
			metadata["deletionTimestamp"] = deleted
		}
		return map[string]any{"metadata": metadata, "status": map[string]any{"phase": "Terminating"}}
	}
	apiservice := func(spec map[string]any, conditions ...any) map[string]any {
		return map[string]any{"metadata": madeAgo(old, nil), "spec": spec, "status": map[string]any{"conditions": conditions}}
	}
	served := map[string]any{"service": map[string]any{"name": "metrics-server", "namespace": "kube-system"}}
	service := func(made time.Duration, metadata map[string]any, kind string, ingress ...any) map[string]any {
		whole := madeAgo(made, metadata)
		whole["managedFields"] = written(made, "spec", "type")
		return map[string]any{"metadata": whole, "spec": map[string]any{"type": kind}, "status": map[string]any{"loadBalancer": map[string]any{"ingress": ingress}}}
	}
	noTime := map[string]any{"type": "Ready", "status": "False"}

	type judged struct {
		object map[string]any
		want   check.Outcome
	}
	for _, kind := range []struct {
		id, group, resource, kind string
		cases                     map[string]judged
	}{
		{"node.not-ready", "", "nodes", "Node", map[string]judged{
			"says it is not ready":              {node(old, nil, nil, condition("Ready", "False", "KubeletNotReady", 2*time.Minute)), check.OutcomeFire},
			"does not answer":                   {node(old, nil, nil, condition("Ready", "Unknown", "NodeStatusUnknown", 2*time.Minute)), check.OutcomeFire},
			"ready":                             {node(old, nil, nil, condition("Ready", "True", "KubeletReady", old)), check.OutcomeClear},
			"cordoned and ready":                {node(old, nil, map[string]any{"unschedulable": true}, condition("Ready", "True", "KubeletReady", old)), check.OutcomeClear},
			"not ready for a moment":            {node(old, nil, nil, condition("Ready", "False", "KubeletNotReady", 30*time.Second)), check.OutcomeClear},
			"made three minutes ago":            {node(3*time.Minute, nil, nil, condition("Ready", "False", "KubeletNotReady", 2*time.Minute)), check.OutcomeClear},
			"being deleted":                     {node(old, deleting, nil, condition("Ready", "Unknown", "NodeStatusUnknown", old)), check.OutcomeClear},
			"removed by Karpenter":              {node(old, nil, tainted("karpenter.sh/disrupted"), condition("Ready", "False", "KubeletNotReady", old)), check.OutcomeClear},
			"removed by the cluster autoscaler": {node(old, nil, tainted("ToBeDeletedByClusterAutoscaler"), condition("Ready", "False", "KubeletNotReady", old)), check.OutcomeClear},
			"not ready since no one knows when": {node(old, nil, nil, noTime), check.OutcomeUnknown},
			"cordoned and rebooting":            {node(old, nil, map[string]any{"unschedulable": true}, condition("Ready", "Unknown", "NodeStatusUnknown", 5*time.Minute)), check.OutcomeClear},
			"cordoned and gone for long":        {node(old, nil, map[string]any{"unschedulable": true}, condition("Ready", "Unknown", "NodeStatusUnknown", 20*time.Minute)), check.OutcomeFire},
			"shut down by the cloud":            {node(old, nil, tainted("node.cloudprovider.kubernetes.io/shutdown"), condition("Ready", "Unknown", "NodeStatusUnknown", old)), check.OutcomeClear},
			"removed by Karpenter before v1":    {node(old, nil, tainted("karpenter.sh/disruption"), condition("Ready", "False", "KubeletNotReady", old)), check.OutcomeClear},
			"tainted for another reason":        {node(old, nil, tainted("node.kubernetes.io/unreachable"), condition("Ready", "Unknown", "NodeStatusUnknown", old)), check.OutcomeFire},
		}},
		{"node.pressure", "", "nodes", "Node", map[string]judged{
			"short of disk":            {node(old, nil, nil, condition("Ready", "True", "KubeletReady", old), condition("DiskPressure", "True", "KubeletHasDiskPressure", 3*time.Minute)), check.OutcomeFire},
			"without its network":      {node(old, nil, nil, condition("NetworkUnavailable", "True", "NoRouteCreated", 3*time.Minute)), check.OutcomeFire},
			"short for a minute":       {node(old, nil, nil, condition("MemoryPressure", "True", "KubeletHasInsufficientMemory", time.Minute)), check.OutcomeClear},
			"short of nothing":         {node(old, nil, nil, condition("MemoryPressure", "False", "ok", old), condition("PIDPressure", "False", "ok", old)), check.OutcomeClear},
			"made three minutes ago":   {node(3*time.Minute, nil, nil, condition("DiskPressure", "True", "x", 3*time.Minute)), check.OutcomeClear},
			"removed by Karpenter":     {node(old, nil, tainted("karpenter.sh/disrupted"), condition("DiskPressure", "True", "x", old)), check.OutcomeClear},
			"short since no one knows": {node(old, nil, nil, map[string]any{"type": "DiskPressure", "status": "True"}), check.OutcomeUnknown},
		}},
		{"claim.lost", "", "persistentvolumeclaims", "PersistentVolumeClaim", map[string]judged{
			"its volume is gone": {claim(old, nil, "Lost"), check.OutcomeFire},
			"bound":              {claim(old, nil, "Bound"), check.OutcomeClear},
			"being deleted":      {claim(old, deleting, "Lost"), check.OutcomeClear},
		}},
		{"claim.no-volume", "", "persistentvolumeclaims", "PersistentVolumeClaim", map[string]judged{
			"asked for and not given":            {claim(11*time.Minute, asked(provisioner), "Pending"), check.OutcomeFire},
			"asked the older way":                {claim(11*time.Minute, asked(beta), "Pending"), check.OutcomeFire},
			"asked nine minutes ago":             {claim(9*time.Minute, asked(provisioner), "Pending"), check.OutcomeClear},
			"waits for its first consumer":       {claim(old, nil, "Pending"), check.OutcomeClear},
			"bound":                              {claim(old, asked(provisioner), "Bound"), check.OutcomeClear},
			"being deleted":                      {claim(old, map[string]any{"deletionTimestamp": ago(time.Minute), "annotations": map[string]any{provisioner: "p"}}, "Pending"), check.OutcomeClear},
			"asked a minute ago, made a day ago": {map[string]any{"metadata": madeAgo(24*time.Hour, map[string]any{"annotations": asked(provisioner)["annotations"], "managedFields": written(time.Minute, "metadata", "annotations", provisioner)}), "status": map[string]any{"phase": "Pending"}}, check.OutcomeClear},
			"asked no one knows when":            {map[string]any{"metadata": madeAgo(old, asked(provisioner)), "status": map[string]any{"phase": "Pending"}}, check.OutcomeUnknown},
		}},
		{"autoscaler.cannot-scale", "autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", map[string]judged{
			"no metrics":            {autoscaler(condition("AbleToScale", "True", "SucceededGetScale", old), condition("ScalingActive", "False", "FailedGetResourceMetric", 6*time.Minute)), check.OutcomeFire},
			"no target":             {autoscaler(condition("AbleToScale", "False", "FailedGetScale", 6*time.Minute)), check.OutcomeFire},
			"for four minutes":      {autoscaler(condition("ScalingActive", "False", "FailedGetResourceMetric", 4*time.Minute)), check.OutcomeClear},
			"its target is at zero": {autoscaler(condition("AbleToScale", "True", "SucceededGetScale", old), condition("ScalingActive", "False", "ScalingDisabled", old)), check.OutcomeClear},
			"at work":               {autoscaler(condition("AbleToScale", "True", "ReadyForNewScale", old), condition("ScalingActive", "True", "ValidMetricFound", old), condition("ScalingLimited", "True", "TooManyReplicas", old)), check.OutcomeClear},
			// The API that serves the metrics is down, which apiservice.unavailable says.
			"its metrics API does not answer": {autoscaler(map[string]any{"type": "ScalingActive", "status": "False", "reason": "FailedGetResourceMetric", "lastTransitionTime": ago(old),
				"message": "the HPA was unable to compute the replica count: failed to get cpu utilization: unable to get metrics for resource cpu: unable to fetch metrics from resource metrics API: the server is currently unable to handle the request (get pods.metrics.k8s.io)"}), check.OutcomeClear},
			"since no one knows when": {autoscaler(map[string]any{"type": "ScalingActive", "status": "False", "reason": "FailedGetResourceMetric"}), check.OutcomeUnknown},
		}},
		{"namespace.stuck", "", "namespaces", "Namespace", map[string]judged{
			"deleted eleven minutes ago": {namespace(ago(11 * time.Minute)), check.OutcomeFire},
			"deleted nine minutes ago":   {namespace(ago(9 * time.Minute)), check.OutcomeClear},
			"not deleted":                {namespace(""), check.OutcomeClear},
			"deleted no one knows when":  {namespace("soon"), check.OutcomeUnknown},
		}},
		{"apiservice.unavailable", "apiregistration.k8s.io", "apiservices", "APIService", map[string]judged{
			"an added API that does not answer": {apiservice(served, condition("Available", "False", "MissingEndpoints", 6*time.Minute)), check.OutcomeFire},
			"a built-in API":                    {apiservice(map[string]any{}, condition("Available", "False", "x", old)), check.OutcomeClear},
			"available":                         {apiservice(served, condition("Available", "True", "Passed", old)), check.OutcomeClear},
			"for four minutes":                  {apiservice(served, condition("Available", "False", "MissingEndpoints", 4*time.Minute)), check.OutcomeClear},
			"since no one knows when":           {apiservice(served, map[string]any{"type": "Available", "status": "False"}), check.OutcomeUnknown},
		}},
		{"service.no-address", "", "services", "Service", map[string]judged{
			"no address after ten minutes":                {service(11*time.Minute, nil, "LoadBalancer"), check.OutcomeFire},
			"has an address":                              {service(old, nil, "LoadBalancer", map[string]any{"ip": "10.0.0.1"}), check.OutcomeClear},
			"asks for none":                               {service(old, nil, "ClusterIP"), check.OutcomeClear},
			"made nine minutes ago":                       {service(9*time.Minute, nil, "LoadBalancer"), check.OutcomeClear},
			"being deleted":                               {service(old, deleting, "LoadBalancer"), check.OutcomeClear},
			"a LoadBalancer for a minute, made a day ago": {map[string]any{"metadata": madeAgo(24*time.Hour, map[string]any{"managedFields": written(time.Minute, "spec", "type")}), "spec": map[string]any{"type": "LoadBalancer"}}, check.OutcomeClear},
			"a LoadBalancer no one knows since when":      {map[string]any{"metadata": madeAgo(old, nil), "spec": map[string]any{"type": "LoadBalancer"}}, check.OutcomeUnknown},
		}},
	} {
		for name, tc := range kind.cases {
			t.Run(kind.id+"/"+name, func(t *testing.T) {
				assert.Equal(t, tc.want, clusterOutcome(t, kind.id, kind.group, kind.resource, kind.kind, tc.object))
			})
		}
	}
}

// written is the managedFields of an object whose field at path was last written so long ago.
func written(since time.Duration, path ...string) []any {
	fields := map[string]any{}
	for i := len(path) - 1; i >= 0; i-- {
		fields = map[string]any{"f:" + path[i]: fields}
	}
	return []any{map[string]any{"manager": "kube-controller-manager", "time": ago(since), "fieldsV1": fields}}
}

// What a fact says of several conditions: which reason, since when, and in what words.
func TestClusterFactsSayWhatIsWrong(t *testing.T) {
	said := func(group, resourceName, kind, name string, object map[string]any) map[string]string {
		native := facts.NewNative(group, resourceName, kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
		derived := resource.Derive[*unstructured.Unstructured](native, &unstructured.Unstructured{Object: object})
		return derived.Facts[name].StringMap
	}
	is := func(kind, status, reason string, since time.Duration) any {
		return map[string]any{"type": kind, "status": status, "reason": reason, "lastTransitionTime": ago(since)}
	}
	node := map[string]any{"status": map[string]any{"conditions": []any{is("MemoryPressure", "True", "a", time.Minute), is("DiskPressure", "True", "b", time.Hour), is("NetworkUnavailable", "True", "c", time.Second)}}}
	autoscaler := map[string]any{"status": map[string]any{"conditions": []any{is("AbleToScale", "False", "FailedGetScale", time.Minute), is("ScalingActive", "False", "FailedGetResourceMetric", time.Hour)}}}
	namespace := map[string]any{"metadata": map[string]any{"deletionTimestamp": ago(time.Hour)}, "status": map[string]any{"conditions": []any{is("NamespaceFinalizersRemaining", "True", "x", 0), is("NamespaceContentRemaining", "True", "x", 0), is("NamespaceDeletionContentFailure", "False", "x", 0)}}}

	assert.Equal(t, map[string]string{"detail": "The Node is short of memory and disk and has no network.", "since": ago(time.Hour)}, said("", "nodes", "Node", facts.NodePressure, node))
	assert.Equal(t, map[string]string{"reason": "FailedGetResourceMetric", "since": ago(time.Hour)}, said("autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", facts.AutoscalerStuck, autoscaler))
	assert.Equal(t, "finalizers remain, objects remain in it", said("", "namespaces", "Namespace", facts.NamespaceDeleting, namespace)["held"])
}
