package resource

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const waitingChart = `apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  serviceName: db
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      containers: [{name: c, image: "registry.k8s.io/pause:3.10", envFrom: [{secretRef: {name: login}}], volumeMounts: [{name: data, mountPath: /d}]}]
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], {{ with .Values.class }}storageClassName: {{ . }}, {{ end }}resources: {requests: {storage: 1Mi}}}}]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: web}
spec: {ingressClassName: no-such-edge, defaultBackend: {service: {name: web, port: {number: 80}}}}
`

func missingIn(plan map[string]any, id string) any {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c["missing"]
		}
	}
	return nil
}

// A cluster where the workloads are taken, and where no Pod of them would come.
func TestKindInstallSaysWhatWouldNotStart(t *testing.T) {
	l := newInstallLab(t, "starts")
	l.adds(map[string]string{"templates/db.yaml": waitingChart})
	p := l.taped()
	l.kubectl("label", "namespace", l.namespace, "pod-security.kubernetes.io/enforce=restricted")
	plan := l.onlyAsks(p, "install", func() map[string]any { return l.plan("class: no-such-class\n", nil) })
	l.keep("plan-starts", plan)
	require.Contains(t, checkOf(plan, "dryRun"), "pass", "the workloads are taken all the same")
	require.Equal(t, "fail: Storage class no-such-class is missing, so the volumes of StatefulSet/db stay pending.", checkOf(plan, "storageClass"))
	require.Equal(t, "fail: Ingress class no-such-edge is missing, so nothing serves Ingress/web.", checkOf(plan, "ingressClass"))
	require.Equal(t, []any{"/Secret/" + l.namespace + "/login"}, missingIn(plan, "named"))
	admitted := checkOf(plan, "pods")
	for _, what := range []string{"fail: ", "Pod Security restricted does not admit the Pods of Deployment/web: allowPrivilegeEscalation, capabilities, runAsNonRoot, seccompProfile.", "StatefulSet/db"} {
		require.Contains(t, admitted, what)
	}
	require.Equal(t, true, plan["ready"], "it is said, and nothing is refused")
	require.Empty(t, l.in("get", "pods,replicasets", "-o", "name"))

	l.kubectl("label", "namespace", l.namespace, "pod-security.kubernetes.io/enforce-")
	l.in("create", "secret", "generic", "login", "--from-literal=password=canary-login")
	plan = l.onlyAsks(p, "install", func() map[string]any { return l.plan("", nil) })
	require.Equal(t, true, plan["ready"], mustJSON(t, plan["checks"]))
	require.Equal(t, "1", mustJSON(t, plan["room"].(map[string]any)["nodes"]))
	require.Equal(t, "1048576", mustJSON(t, plan["room"].(map[string]any)["storage"]))
	require.Equal(t, "1000", mustJSON(t, plan["room"].(map[string]any)["cpu"].(map[string]any)["asks"]))
	for _, id := range []string{"storageClass", "named", "pods", "room"} {
		require.Contains(t, checkOf(plan, id), "pass: ", id)
	}
}

// A volume that the chart brings needs no class of its name, and Kubernetes binds the claim to it.
func TestKindInstallThatBringsItsVolume(t *testing.T) {
	l := newInstallLab(t, "volume")
	l.adds(map[string]string{"templates/volume.yaml": "apiVersion: v1\nkind: PersistentVolume\nmetadata: {name: '{{ .Release.Namespace }}'}\nspec: {storageClassName: by-hand, capacity: {storage: 1Mi}, accessModes: [ReadWriteOnce], hostPath: {path: /tmp/none}}\n---\n" +
		"apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\nspec: {storageClassName: by-hand, accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}\n"})
	t.Cleanup(func() { l.in("delete", "persistentvolume", l.namespace, "--ignore-not-found", "--wait=false") })
	require.Contains(t, checkOf(l.plan("", nil), "storageClass"), "pass")
}

// A node of the cluster has less than this.
func TestKindInstallThatNoNodeCanHold(t *testing.T) {
	l := newInstallLab(t, "large")
	l.adds(map[string]string{"templates/large.yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: large}\nspec: {selector: {matchLabels: {app: l}}, template: {metadata: {labels: {app: l}}, spec: {containers: [{name: c, image: x, resources: {requests: {memory: 64Ti}}}]}}}\n"})
	plan := l.plan("", nil)
	require.Contains(t, checkOf(plan, "room"), "fail: A Pod of Deployment/large asks for 65536 Gi of memory, and one node has ")
	require.Equal(t, true, plan["ready"], "a larger node can come")
	t.Log(mustJSON(t, plan["room"]))
}

// How long a plan of many objects takes, and how many requests it sends.
func TestKindPlanOfManyObjects(t *testing.T) {
	l := newInstallLab(t, "many")
	var all strings.Builder
	for i := range 100 {
		fmt.Fprintf(&all, "---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d-%d}\nspec: {selector: {matchLabels: {app: d}}, template: {metadata: {labels: {app: d}}, spec: {containers: [{name: c, image: x, envFrom: [{secretRef: {name: other-%d}}]}]}}}\n", i, i)
		fmt.Fprintf(&all, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: c-%d}\n---\napiVersion: v1\nkind: Service\nmetadata: {name: s-%d}\nspec: {ports: [{port: 80}]}\n", i, i)
	}
	l.adds(map[string]string{"templates/many.yaml": all.String()})
	p := l.taped()
	var took []time.Duration
	var sent int
	for range 7 {
		p.take()
		from := time.Now()
		plan := l.plan("", nil)
		took = append(took, time.Since(from))
		require.Equal(t, true, plan["ready"])
		sent = len(p.take())
	}
	slices.Sort(took)
	t.Logf("%d requests, %s in the middle, %s to %s", sent, took[3].Round(time.Millisecond), took[0].Round(time.Millisecond), took[6].Round(time.Millisecond))
}
