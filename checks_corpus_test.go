package kubernetes_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/check/eval"
	"github.com/omniviewdev/plugin-sdk/pkg/config"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/severity"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/yaml"
)

// packsOfManifest are the packs that plugin.yaml names.
func packsOfManifest(t *testing.T) []check.Pack {
	t.Helper()
	manifest, err := os.Open("plugin.yaml")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, manifest.Close()) })
	var meta config.PluginMeta
	require.NoError(t, meta.Load(manifest))
	require.NotNil(t, meta.Checks)
	packs := make([]check.Pack, 0, len(meta.Checks.Packs))
	for _, path := range meta.Checks.Packs {
		data, err := os.ReadFile(path)
		require.NoError(t, err)
		pack, err := check.DecodePack(data)
		require.NoError(t, err)
		packs = append(packs, pack)
	}
	return packs
}

// The kinds that the corpus holds, by the resource that serves them.
var corpusKinds = map[string]struct{ group, resource string }{
	"Deployment":         {"apps", "deployments"},
	"StatefulSet":        {"apps", "statefulsets"},
	"DaemonSet":          {"apps", "daemonsets"},
	"ReplicaSet":         {"apps", "replicasets"},
	"Job":                {"batch", "jobs"},
	"CronJob":            {"batch", "cronjobs"},
	"Pod":                {"", "pods"},
	"ClusterRole":        {"rbac.authorization.k8s.io", "clusterroles"},
	"ClusterRoleBinding": {"rbac.authorization.k8s.io", "clusterrolebindings"},
	"RoleBinding":        {"rbac.authorization.k8s.io", "rolebindings"},
}

// A cluster fresh out of the box shows no note storm: every check that is on by default, over what ten public charts make with their default values
// (hack/checks-corpus.sh), judged on the plugin's own facts. The one note is velero's, which makes its server a cluster administrator.
func TestDefaultChecksOverPublicCharts(t *testing.T) {
	notes, problems := overCorpus(t, "", func(c check.Check) bool { return c.Maturity != check.MaturityIncubating })

	assert.Empty(t, problems)
	assert.Equal(t, []string{"access.account-is-admin velero-12.2.6 velero-server"}, notes)
}

// Why Pod Security and the memory limits are off until a person turns them on: over the same charts they tell this much.
func TestPostureChecksOverPublicCharts(t *testing.T) {
	ending := func(suffix string) func(check.Check) bool {
		return func(c check.Check) bool { return strings.HasSuffix(c.ID, suffix) }
	}
	for _, row := range []struct {
		name, level, checks string
		want                int
	}{
		{name: "Pod Security at baseline", checks: ".pod-security", want: 7},
		{name: "Pod Security at restricted", level: "restricted", checks: ".pod-security", want: 8},
		{name: "memory limits", checks: ".no-memory-limit", want: 24},
	} {
		t.Run(row.name, func(t *testing.T) {
			notes, problems := overCorpus(t, row.level, ending(row.checks))
			assert.Empty(t, problems)
			assert.Len(t, notes, row.want, strings.Join(notes, "\n"))
		})
	}
}

// overCorpus is what the checks that are taken say of the corpus: the notes and the rest, each as check, chart and object. A level sets the param of that name.
func overCorpus(t *testing.T, level string, taken func(check.Check) bool) (notes, problems []string) {
	t.Helper()
	type compiled struct {
		check   check.Check
		program *eval.Program
		params  eval.Params
		matches func(objectType string) bool
	}
	var checks []compiled
	library, issues := eval.Compile(pluginid.ID, packsOfManifest(t)...)
	require.Empty(t, issues)
	for _, pack := range packsOfManifest(t) {
		for _, declared := range pack.Checks {
			if !taken(declared) {
				continue
			}
			one, ok := library.Check(declared.ID)
			require.True(t, ok, declared.ID)
			program, refused := one.Program(eval.Env{})
			require.Empty(t, refused, declared.ID)
			var overrides map[string]json.RawMessage
			if level != "" {
				overrides = map[string]json.RawMessage{"level": json.RawMessage(`"` + level + `"`)}
			}
			params, err := one.BindParams(overrides)
			require.NoError(t, err)
			checks = append(checks, compiled{declared, program, params, func(objectType string) bool { return one.Matches(pluginid.ResourceProvider, objectType) }})
		}
	}

	files, err := filepath.Glob("checks/corpus/*.yaml")
	require.NoError(t, err)
	require.Len(t, files, 10, "one file of each chart")
	workloads := 0
	for _, file := range files {
		chart := strings.TrimSuffix(filepath.Base(file), ".yaml")
		data, err := os.ReadFile(file)
		require.NoError(t, err)
		documents := yaml.NewYAMLOrJSONDecoder(bytes.NewReader(data), 4096)
		for {
			object := &unstructured.Unstructured{}
			if err := documents.Decode(object); errors.Is(err, io.EOF) {
				break
			} else {
				require.NoError(t, err, file)
			}
			if len(object.Object) == 0 {
				continue
			}
			kind, ok := corpusKinds[object.GetKind()]
			require.True(t, ok, "%s: a %s", file, object.GetKind())
			if slices.Contains([]string{"Deployment", "StatefulSet", "DaemonSet"}, object.GetKind()) {
				workloads++
			}
			native := facts.NewNative(kind.group, kind.resource, object.GetKind(), facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
			derived := resource.Derive[*unstructured.Unstructured](native, object)
			require.NotNil(t, derived)
			body, err := resource.ValueFromNative(object.Object)
			require.NoError(t, err)
			for _, one := range checks {
				if !one.matches("k8s:" + kind.group + "/" + kind.resource) {
					continue
				}
				evaluator := eval.NewEvaluator(shown{})
				evaluator.Reset(eval.Subject{Facts: derivedFacts(derived.Facts), Body: func(context.Context) (resource.Value, error) { return body, nil }})
				out, _, err := evaluator.Evaluate(context.Background(), one.program, eval.Request{Now: checkedAt, Params: one.params}, nil)
				require.NoError(t, err)
				for _, result := range out {
					if result.Result.Outcome != check.OutcomeFire {
						continue
					}
					found := strings.TrimPrefix(one.check.ID, pluginid.ID+"/") + " " + chart + " " + object.GetName()
					if one.check.Severity == severity.Info {
						notes = append(notes, found)
					} else {
						problems = append(problems, found)
					}
				}
			}
		}
	}

	require.Equal(t, 27, workloads, "the workloads of the ten charts")
	return notes, problems
}
