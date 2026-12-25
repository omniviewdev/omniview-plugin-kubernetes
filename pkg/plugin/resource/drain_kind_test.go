package resource

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

const drainWorkloads = `
apiVersion: apps/v1
kind: Deployment
metadata: {name: db}
spec:
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec: {terminationGracePeriodSeconds: 0, containers: [{name: x, image: "registry.k8s.io/pause:3.10"}]}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: 3
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec: {terminationGracePeriodSeconds: 0, containers: [{name: x, image: "registry.k8s.io/pause:3.10"}]}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: slow}
spec:
  replicas: 0
  selector: {matchLabels: {app: slow}}
  template:
    metadata: {labels: {app: slow}}
    spec:
      terminationGracePeriodSeconds: 60
      containers: [{name: x, image: "busybox:1.36", imagePullPolicy: Never, command: [sh, -c, "trap 'sleep 35; exit 0' TERM; while :; do sleep 1; done"]}]
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: db-budget}
spec: {minAvailable: 1, selector: {matchLabels: {app: db}}}
`

type drainEvent = sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]

// TestKindDrainWaits cordons a worker of a cluster that is there for nothing else, with two workers.
func TestKindDrainWaits(t *testing.T) {
	path := os.Getenv("DRAIN_KUBECONFIG")
	if path == "" {
		t.Skip("set DRAIN_KUBECONFIG to the kubeconfig of a kind cluster with two workers that nobody else uses")
	}
	raw, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(raw.CurrentContext, "kind-"), "expected a kind context")
	l := &rollbackLab{t: t, config: path, namespace: "drain-waits", dir: t.TempDir()}
	workers := strings.Fields(l.kubectl("get", "nodes", "-l", "!node-role.kubernetes.io/control-plane", "-o", "name"))
	require.Len(t, workers, 2)
	first, second := strings.TrimPrefix(workers[0], "node/"), strings.TrimPrefix(workers[1], "node/")
	l.helmFixture = l.connect(path)

	// Everything runs on the first worker, and can move to the second.
	begins := func(t *testing.T, given map[string]any, more ...func()) (<-chan drainEvent, func()) {
		l.kubectl("create", "namespace", l.namespace)
		t.Cleanup(func() {
			l.kubectl("delete", "namespace", l.namespace, "--ignore-not-found")
			l.kubectl("uncordon", first, second)
		})
		l.kubectl("cordon", second)
		l.kubectl("-n", l.namespace, "apply", "-f", writeDrainFile(t, l.dir))
		l.in("rollout", "status", "deployment/db", "--timeout=60s")
		l.in("rollout", "status", "deployment/web", "--timeout=60s")
		for _, f := range more {
			f()
		}
		l.kubectl("uncordon", second)
		require.Eventually(t, func() bool {
			return l.in("get", "pdb", "db-budget", "-o", "jsonpath={.status.currentHealthy}") == "1"
		}, 30*time.Second, 200*time.Millisecond)

		client := nativeBoundaryGRPCClient(t, l.provider)
		client.Announce(resourcev2.FeatureActivityRun)
		catalog, err := client.Catalog(t.Context(), resourcev2.CatalogRequest{Route: l.route})
		require.NoError(t, err)
		input, err := resourcev2.ValueFromNative(given)
		require.NoError(t, err)
		out := make(chan drainEvent, 10_000)
		go func() {
			defer close(out)
			_ = client.StreamAction(resourcev2.WithCatalogRevisionForRoute(t.Context(), catalog.Provider, l.route, catalog.Revision), resourcev2.ActionRequest{
				Route: l.route, Action: "drain", Input: input, OperationID: "drain",
				Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "host", Type: "k8s:/nodes", ID: first}},
			}, out)
		}()
		return out, func() {
			found, err := client.CancelAction(t.Context(), "drain")
			require.NoError(t, err)
			require.True(t, found)
		}
	}
	// held reads until nothing but the budget is in the way.
	held := func(t *testing.T, events <-chan drainEvent) *resourcev2.ActivityPresentation {
		for limit := time.After(30 * time.Second); ; {
			select {
			case e, ok := <-events:
				require.True(t, ok, "it ended")
				if e.Activity != nil && e.Activity.Run != nil && e.Activity.Run.Phases[1].State == resourcev2.ActivityBlocked {
					return e.Activity
				}
			case <-limit:
				t.Fatal("no budget is in the way")
			}
		}
	}
	last := func(events <-chan drainEvent) (out drainEvent) {
		for e := range events {
			out = e
		}
		return out
	}
	db := func(field string) string {
		return l.in("get", "pods", "-l", "app=db", "-o", "jsonpath={.items[0]"+field+"}")
	}

	t.Run("until the budget allows it", func(t *testing.T) {
		events, _ := begins(t, map[string]any{"timeoutSeconds": int64(120)})
		told := held(t, events)
		require.Equal(t, []string{"indeterminate", db(".metadata.name") + " waits for budget db-budget"}, []string{told.Progress.Kind, told.Message})
		run := told.Run
		budget := run.Groups[len(run.Groups)-1]
		require.Equal(t, []string{"PodDisruptionBudget", "db-budget"}, []string{budget.Kind, budget.Resource.Address.ID}, mustJSON(t, run))
		at := 0
		for i, it := range run.Items {
			if it.State == resourcev2.ActivityBlocked {
				at = i
			}
		}
		require.Equal(t, []string{"db-budget", "The disruption budget db-budget needs 1 healthy pods and has 1 currently."}, []string{run.Items[at].Reason, run.Items[at].Message})
		require.NotEmpty(t, run.Phases[1].Until)
		l.in("patch", "pdb", "db-budget", "--type=merge", "-p", `{"spec":{"minAvailable":0}}`)
		end := last(events)
		require.Equal(t, sdkaction.EventComplete, end.Type, "%+v", end.Error)
		require.Equal(t, "4", end.Data.Map["drained"].Int)
		l.in("rollout", "status", "deployment/db", "--timeout=60s")
		require.Equal(t, second, db(".spec.nodeName"))
		t.Log(end.Activity.Message, mustJSON(t, end.Activity.Run.Phases))
	})
	t.Run("until its timeout", func(t *testing.T) {
		events, _ := begins(t, map[string]any{"timeoutSeconds": int64(12)})
		uid := db(".metadata.uid")
		started := time.Now()
		end := last(events)
		require.Equal(t, sdkaction.EventError, end.Type)
		require.Equal(t, "Timed out after 12 seconds. 3 of 4 Pods were evicted. Left: drain-waits/"+db(".metadata.name")+". Node "+first+" stays cordoned.", end.Error.Message)
		require.InDelta(t, 12, time.Since(started).Seconds(), 3)
		require.Equal(t, uid, db(".metadata.uid"))
		require.Equal(t, "true", l.kubectl("get", "node", first, "-o", "jsonpath={.spec.unschedulable}"))
	})
	allows := func() {
		l.in("patch", "pdb", "db-budget", "--type=merge", "-p", `{"spec":{"minAvailable":0}}`)
	}
	t.Run("with the time that a Pod states for itself", func(t *testing.T) {
		started := time.Now()
		events, _ := begins(t, map[string]any{"timeoutSeconds": int64(120)}, allows, func() {
			l.in("scale", "deployment/slow", "--replicas=1")
			l.in("rollout", "status", "deployment/slow", "--timeout=60s")
			started = time.Now()
		})
		end := last(events)
		require.Equal(t, sdkaction.EventComplete, end.Type, "%+v", end.Error)
		require.InDelta(t, 40, time.Since(started).Seconds(), 8, "it needs 35 seconds of its 60, and 30 would be too few")
	})
	t.Run("without an owner, as kubectl", func(t *testing.T) {
		alone := func() {
			l.in("run", "debug", "--image=registry.k8s.io/pause:3.10", "--restart=Never", "--overrides", `{"spec":{"nodeName":"`+first+`","terminationGracePeriodSeconds":0}}`)
			l.in("wait", "pod/debug", "--for=condition=Ready", "--timeout=60s")
		}
		cordoned := func() string { return l.kubectl("get", "node", first, "-o", "jsonpath={.spec.unschedulable}") }
		events, _ := begins(t, nil, allows, alone)
		require.NotEqual(t, sdkaction.EventComplete, last(events).Type)
		require.Empty(t, cordoned(), "nothing was changed")
		require.Len(t, strings.Fields(l.in("get", "pods", "--field-selector", "spec.nodeName="+first, "-o", "name")), 5)
		out, err := exec.Command("kubectl", "--kubeconfig", path, "drain", first, "--ignore-daemonsets", "--delete-emptydir-data", "--dry-run=server").CombinedOutput()
		require.Error(t, err)
		require.Contains(t, string(out), "drain-waits/debug")
	})
	t.Run("without an owner, when that is chosen", func(t *testing.T) {
		events, _ := begins(t, map[string]any{"evictUnowned": true}, allows, func() {
			l.in("run", "debug", "--image=registry.k8s.io/pause:3.10", "--restart=Never", "--overrides", `{"spec":{"nodeName":"`+first+`","terminationGracePeriodSeconds":0}}`)
			l.in("wait", "pod/debug", "--for=condition=Ready", "--timeout=60s")
		})
		end := last(events)
		require.Equal(t, sdkaction.EventComplete, end.Type, "%+v", end.Error)
		require.Equal(t, "5", end.Data.Map["drained"].Int)
	})
	t.Run("until somebody stops it", func(t *testing.T) {
		events, stop := begins(t, nil)
		held(t, events)
		asked := time.Now()
		stop()
		end := last(events)
		require.Less(t, time.Since(asked), 2*time.Second)
		require.Equal(t, sdkaction.EventCancelled, end.Type)
		require.NotNil(t, end.Activity)
		require.Equal(t, "Stopped. 3 of 4 Pods were evicted. Left: drain-waits/"+db(".metadata.name")+". Node "+first+" stays cordoned.", end.Activity.Message)
		require.Equal(t, []any{resourcev2.ActivitySkipped, "Stopped"}, []any{end.Activity.Run.Phases[1].State, end.Activity.Run.Phases[1].Reason})
	})
}

func writeDrainFile(t *testing.T, dir string) string {
	t.Helper()
	file := dir + "/drain.yaml"
	require.NoError(t, os.WriteFile(file, []byte(drainWorkloads), 0o600))
	return file
}
