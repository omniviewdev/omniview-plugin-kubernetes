package resource

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

// What an API server rewrites when it stores it: quantities, defaults, ports without a protocol, text of a Secret.
const rewritten = `apiVersion: apps/v1
kind: Deployment
metadata: {name: full}
spec:
  replicas: 1
  selector: {matchLabels: {app: full}}
  template:
    metadata: {labels: {app: full}, annotations: {}}
    spec:
      securityContext: {}
      volumes: [{name: v, configMap: {name: web}}, {name: s, secret: {secretName: login}}, {name: e, emptyDir: {sizeLimit: 1024Mi}}]
      containers:
        - name: full
          image: registry.k8s.io/pause:3.10
          env: [{name: PLAIN, value: one}, {name: LOGIN, valueFrom: {secretKeyRef: {name: login, key: password}}}]
          ports: [{containerPort: 8080}]
          resources: {requests: {cpu: 0.001, memory: 1024Ki}, limits: {cpu: 1000m, memory: 1.0Gi}}
          volumeMounts: [{name: v, mountPath: /v}]
---
apiVersion: v1
kind: Service
metadata: {name: full}
spec: {selector: {app: full}, ports: [{port: 80, targetPort: 8080}]}
---
apiVersion: v1
kind: Secret
metadata: {name: login}
stringData: {password: PRIVATE}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: text}
data: {a: b}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: full}
spec: {scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: full}, minReplicas: 2, maxReplicas: 3, metrics: [{type: Resource, resource: {name: cpu, target: {type: Utilization, averageUtilization: 80}}}]}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: full}
spec: {podSelector: {}, policyTypes: [Ingress], ingress: [{ports: [{port: 80}]}]}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: full}
spec: {minAvailable: 0, selector: {matchLabels: {app: full}}}
---
apiVersion: batch/v1
kind: CronJob
metadata: {name: full}
spec: {schedule: "0 0 1 1 *", jobTemplate: {spec: {template: {spec: {restartPolicy: Never, containers: [{name: c, image: registry.k8s.io/pause:3.10}]}}}}}
---
apiVersion: batch/v1
kind: Job
metadata: {name: full}
spec: {template: {spec: {restartPolicy: Never, volumes: [{name: d, persistentVolumeClaim: {claimName: full}}], containers: [{name: c, image: registry.k8s.io/pause:3.10, volumeMounts: [{name: d, mountPath: /d}]}]}}}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: full}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1024Ki}}}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: full}
spec:
  serviceName: full
  selector: {matchLabels: {app: set}}
  template: {metadata: {labels: {app: set}}, spec: {containers: [{name: c, image: registry.k8s.io/pause:3.10}]}}
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}]
---
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: full}
spec: {selector: {matchLabels: {app: d}}, template: {metadata: {labels: {app: d}}, spec: {containers: [{name: c, image: registry.k8s.io/pause:3.10}]}}}
---
apiVersion: v1
kind: Service
metadata: {name: balanced}
spec: {type: LoadBalancer, selector: {app: full}, ports: [{port: 80}]}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: full}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: full}
rules: [{apiGroups: [""], resources: [pods], verbs: [get]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: full}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: full}
subjects: [{kind: ServiceAccount, name: full}]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: full}
spec: {rules: [{host: full.test, http: {paths: [{path: /, pathType: Prefix, backend: {service: {name: full, port: {number: 80}}}}]}}]}
`

// beside answers what differs from the cluster, in words.
func (l *installLab) beside() (map[string]any, []string) {
	l.t.Helper()
	answer, err := l.call(helm.ReleaseType, "helm.release.compare-live", map[string]any{"revision": 1, "storage": "secret"})
	require.NoError(l.t, err)
	require.NotContains(l.t, mustJSON(l.t, answer), "PRIVATE")
	var out []string
	for _, it := range answer["objects"].([]any) {
		o := it.(map[string]any)
		for _, it := range o["fields"].([]any) {
			f := it.(map[string]any)
			out = append(out, fmt.Sprint(o["kind"], " ", f["path"], " ", f["stored"], " > ", f["live"], " by ", f["by"], " ", o["dry"]))
		}
		if len(o["fields"].([]any)) == 0 {
			out = append(out, fmt.Sprint(o["kind"], " ", o["name"], " ", o["state"]))
		}
	}
	return answer, out
}

func TestKindCompareWithLive(t *testing.T) {
	for name, client := range map[string]string{"helm3": "helm", "helm4": os.Getenv("HELM_ROLLBACK_HELM4")} {
		t.Run(name, func(t *testing.T) {
			if client == "" {
				t.Skip("set HELM_ROLLBACK_HELM4 to a client of Helm 4")
			}
			l := newInstallLab(t, "live-"+name)
			l.adds(map[string]string{"templates/full.yaml": rewritten})
			l.client(client, "install", "web", filepath.Join(l.dir, "chart"))
			l.until("the autoscaler", func() bool {
				return l.in("get", "deployment", "full", "-o", "jsonpath={.spec.replicas}") == "2"
			})
			require.Eventually(t, func() bool { return l.in("get", "pvc", "full", "-o", "jsonpath={.status.phase}") == "Bound" }, time.Minute, time.Second)
			answer, got := l.beside()
			require.Empty(t, got, "what a cluster does by itself is no difference")
			require.Contains(t, mustJSON(t, answer["cluster"]), `"spec.replicas"`)
			var scaled []any
			for _, it := range l.rollbackLab.plan(1, nil)["objects"].([]any) {
				if o := it.(map[string]any); o["scaled"] == "sets" {
					scaled = append(scaled, o["name"])
				}
			}
			require.Equal(t, []any{"full"}, scaled, "a rollback writes the number of the chart over the one of the autoscaler")

			l.in("patch", "configmap", "text", "-p", `{"data":{"extra":"PRIVATE"}}`, "--field-manager=kube-controller-manager")
			l.in("label", "ingress", "full", "team=shop")
			l.in("patch", "statefulset", "full", "-p", `{"spec":{"template":{"spec":{"hostNetwork":true,"containers":[{"name":"extra","image":"busybox","securityContext":{"privileged":true}}]}}}}`, "--field-manager=helm")
			_, got = l.beside()
			slices.Sort(got)
			require.Equal(t, []string{
				"ConfigMap data.extra <nil> > <nil> by kube-controller-manager tried",
				"Ingress metadata.labels.team <nil> > <nil> by kubectl-label tried",
				"StatefulSet spec.template.spec.containers[extra].image <nil> > busybox by helm tried",
				"StatefulSet spec.template.spec.containers[extra].securityContext.privileged <nil> > true by helm tried",
				"StatefulSet spec.template.spec.hostNetwork <nil> > true by helm tried",
			}, got)
			l.in("patch", "configmap", "text", "--type=json", "-p", `[{"op":"remove","path":"/data/extra"}]`)
			l.in("label", "ingress", "full", "team-")
			l.in("patch", "statefulset", "full", "--type=json", "-p", `[{"op":"remove","path":"/spec/template/spec/hostNetwork"},{"op":"remove","path":"/spec/template/spec/containers/0"}]`)
			_, got = l.beside()
			require.Empty(t, got)

			l.in("set", "image", "deployment/full", "full=registry.k8s.io/pause:3.9")
			l.in("patch", "secret", "login", "-p", `{"stringData":{"password":"OTHER"}}`, "--field-manager=somebody")
			l.in("scale", "deployment", "web", "--replicas=2")
			l.in("delete", "service", "full")
			_, got = l.beside()
			slices.Sort(got)
			dry := map[string]string{"helm3": "tried", "helm4": "owned"}[name] // Helm 4 applies on the server, which gives it no field that another program took.
			require.Equal(t, []string{
				"Deployment spec.replicas 1 > 2 by kubectl " + dry,
				"Deployment spec.template.spec.containers[full].image registry.k8s.io/pause:3.10 > registry.k8s.io/pause:3.9 by kubectl-set " + dry,
				"Secret data.password <nil> > <nil> by somebody tried",
				"Service full missing",
			}, got)

			plan := l.rollbackLab.plan(1, nil) // The way to repair it is the review of a rollback to the revision that is deployed.
			require.Equal(t, dry == "tried", plan["ready"], mustJSON(t, plan["checks"]))
		})
	}
}

// What a repair does with each thing that somebody added, and whether its review says so.
func TestKindRepairLeavesWhatWasAdded(t *testing.T) {
	const manifest = `apiVersion: apps/v1
kind: Deployment
metadata: {name: shop}
spec:
  replicas: 1
  selector: {matchLabels: {app: shop}}
  template:
    metadata: {labels: {app: shop}}
    spec:
      terminationGracePeriodSeconds: 0
      containers: [{name: app, image: registry.k8s.io/pause:3.10, args: [one], env: [{name: A, value: a}]}]
---
apiVersion: v1
kind: ConfigMap
metadata: {name: text}
data: {a: b}
---
apiVersion: v1
kind: Service
metadata: {name: shop}
spec: {selector: {app: shop}, ports: [{name: http, port: 80}]}
`
	for name, client := range map[string]string{"helm3": "helm", "helm4": os.Getenv("HELM_ROLLBACK_HELM4")} {
		t.Run(name, func(t *testing.T) {
			if client == "" {
				t.Skip("set HELM_ROLLBACK_HELM4 to a client of Helm 4")
			}
			l := newInstallLab(t, "stays-"+name)
			l.adds(map[string]string{"templates/full.yaml": manifest})
			l.client(client, "install", "web", filepath.Join(l.dir, "chart"))
			pod := func(text string) string { return `{"spec":{"template":{"spec":` + text + `}}}` }
			for _, patch := range [][]string{
				{"deployment", "shop", pod(`{"containers":[{"name":"debug","image":"registry.k8s.io/pause:3.10","securityContext":{"privileged":true}}]}`)},
				{"deployment", "shop", pod(`{"hostNetwork":true}`)},
				{"deployment", "shop", pod(`{"containers":[{"name":"app","env":[{"name":"B","value":"PRIVATE"}]}]}`)},
				{"deployment", "shop", pod(`{"containers":[{"name":"app","command":["/pause"]}]}`)},
				{"deployment", "shop", pod(`{"volumes":[{"name":"host","hostPath":{"path":"/"}}]}`)},
				{"configmap", "text", `{"data":{"more":"PRIVATE"}}`},
				{"service", "shop", `{"spec":{"ports":[{"name":"admin","port":81}]}}`},
				{"service", "shop", `{"metadata":{"annotations":{"team":"x"}}}`},
			} {
				l.in("patch", patch[0], patch[1], "-p", patch[2], "--field-manager=kubectl-edit")
			}
			stays := func(answer map[string]any, field string) (out []string) {
				for _, it := range answer["objects"].([]any) {
					o := it.(map[string]any)
					places, _ := o[field].([]any)
					for _, place := range places {
						out = append(out, fmt.Sprint(o["kind"], " ", place.(map[string]any)["path"]))
					}
				}
				slices.Sort(out)
				return out
			}
			plan := l.rollbackLab.plan(1, map[string]any{"repair": true, "wait": "hooks"})
			said := stays(plan, "stays")
			require.NotContains(t, mustJSON(t, plan), "PRIVATE")
			require.NoError(t, <-l.start(plan))
			answer, err := l.call(helm.ReleaseType, "helm.release.compare-live", map[string]any{"revision": 2, "storage": "secret"})
			require.NoError(t, err)
			require.Equal(t, said, stays(answer, "fields"), "the review said what is there afterwards")
			require.Len(t, said, 11)
		})
	}
}

// Of these kinds nothing is told but that they changed. That has to be told, by every version of Helm, before a repair and after it.
func TestKindRepairOfKindsThatAreToldAsAWhole(t *testing.T) {
	const definition = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: widgets.GROUP}
spec:
  group: GROUP
  scope: Namespaced
  names: {plural: widgets, singular: widget, kind: Widget}
  versions: [{name: v1, served: true, storage: true, subresources: {status: {}}, schema: {openAPIV3Schema: {type: object, properties: {status: {type: object}, spec: {type: object, x-kubernetes-preserve-unknown-fields: true, properties: {mode: {type: string, default: slow}}}}}}}]
`
	const manifest = `apiVersion: GROUP/v1
kind: Widget
metadata: {name: stated}
spec: {size: 1}
status: {}
UNKNOWN
---
apiVersion: GROUP/v1
kind: Widget
metadata: {name: added}
spec: {size: 1}
---
apiVersion: v1
kind: ResourceQuota
metadata: {name: quota}
spec: {hard: {pods: 50}}
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: {name: "NAME"}
webhooks: [{name: a.GROUP, sideEffects: None, failurePolicy: Ignore, admissionReviewVersions: [v1], clientConfig: {url: "https://none.test/"}, rules: [{apiGroups: [GROUP], apiVersions: [v1], operations: [DELETE], resources: [nothing]}]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: "NAME-part", labels: {"NAME": "yes"}}
rules: [{apiGroups: [GROUP], resources: [widgets], verbs: [get]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: "NAME-all"}
aggregationRule: {clusterRoleSelectors: [{matchLabels: {"NAME": "yes"}}]}
rules: []
`
	for name, client := range map[string]string{"helm3": "helm", "helm4": os.Getenv("HELM_ROLLBACK_HELM4")} {
		t.Run(name, func(t *testing.T) {
			if client == "" {
				t.Skip("set HELM_ROLLBACK_HELM4 to a client of Helm 4")
			}
			l := newInstallLab(t, "whole-"+name)
			text := func(in string) string {
				return strings.NewReplacer("GROUP", name+".whole-lab.test", "NAME", l.namespace, "UNKNOWN", map[string]string{"helm3": "unknown: {}"}[name]).Replace(in)
			}
			group := text("widgets.GROUP")
			t.Cleanup(func() {
				l.kubectl("delete", "crd", group, "--ignore-not-found")
				l.kubectl("delete", "clusterrole", l.namespace+"-all", l.namespace+"-part", "--ignore-not-found")
				l.kubectl("delete", "validatingwebhookconfiguration", l.namespace, "--ignore-not-found")
			})
			l.adds(map[string]string{"crds/widget.yaml": text(definition), "templates/whole.yaml": text(manifest)})
			l.client(client, "install", "web", filepath.Join(l.dir, "chart"))
			l.until("the rules are gathered", func() bool {
				return l.kubectl("get", "clusterrole", l.namespace+"-all", "-o", "jsonpath={.rules}") != "[]"
			})
			answer, got := l.beside()
			require.Empty(t, got)
			require.Contains(t, mustJSON(t, answer["cluster"]), "ClusterRole")
			fresh := mustJSON(t, l.rollbackLab.plan(1, map[string]any{"wait": "hooks"})["warnings"])
			require.NotContains(t, fresh, "Widget", "the server drops the status and what the definition does not know")

			l.in("patch", group, "stated", "--type=merge", "-p", `{"spec":{"size":9}}`, "--field-manager=kubectl-edit")
			l.in("patch", group, "added", "--type=merge", "-p", `{"spec":{"more":"PRIVATE"}}`, "--field-manager=kubectl-edit")
			l.in("patch", "resourcequota", "quota", "-p", `{"spec":{"hard":{"services":"9"}}}`, "--field-manager=kubectl-edit")
			l.kubectl("patch", "validatingwebhookconfiguration", l.namespace, "-p", text(`{"webhooks":[{"name":"a.GROUP","timeoutSeconds":3}]}`), "--field-manager=kubectl-edit")
			answer, got = l.beside()
			require.Len(t, answer["objects"], 4, strings.Join(got, "\n"))
			require.NotContains(t, mustJSON(t, answer), "PRIVATE")
			names := func(answer map[string]any, differs func(map[string]any) bool) (out []string) {
				for _, it := range answer["objects"].([]any) {
					if o := it.(map[string]any); differs(o) {
						out = append(out, o["id"].(string))
					}
				}
				slices.Sort(out)
				return out
			}
			plan := l.rollbackLab.plan(1, map[string]any{"repair": true, "wait": "hooks"})
			if name == "helm4" { // The server refuses what another program took, and the comparison said so.
				require.Equal(t, false, plan["ready"])
				require.Subset(t, answer["held"], []any{"clusterrole-aggregation-controller", "kubectl-edit"})
				return
			}
			leaves := names(plan, func(o map[string]any) bool {
				return o["stays"] != nil || strings.Contains(mustJSON(t, o["fields"]), `"drift"`)
			})
			require.Len(t, leaves, 4)
			require.NoError(t, <-l.start(plan))
			answer, err := l.call(helm.ReleaseType, "helm.release.compare-live", map[string]any{"revision": 2, "storage": "secret"})
			require.NoError(t, err)
			require.Equal(t, leaves, names(answer, func(map[string]any) bool { return true }), "the review said what is there afterwards")
			require.Contains(t, l.in("get", group, "stated", "-o", "jsonpath={.spec}"), `"size":9`, "Helm 3 leaves what is changed in a custom object")
		})
	}
}

// An empty selector selects everything, so adding one opens a policy to every namespace.
func TestKindAnEmptyValueIsAChange(t *testing.T) {
	const manifest = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: inside}
spec: {podSelector: {}, policyTypes: [Ingress], ingress: [{from: [{podSelector: {}}]}], egress: []}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: everywhere}
spec: {podSelector: {}, policyTypes: [Ingress], ingress: [{from: [{podSelector: {}, namespaceSelector: {}}]}]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: none}
rules: []
---
apiVersion: v1
kind: ConfigMap
metadata: {name: text, labels: {}, annotations: {}}
data: {a: ""}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: shop}
spec:
  replicas: 0
  selector: {matchLabels: {app: shop}}
  template:
    metadata: {labels: {app: shop}, annotations: {}}
    spec:
      hostNetwork: false
      nodeSelector: {}
      tolerations: []
      affinity: {}
      securityContext: {}
      volumes: [{name: v, emptyDir: {}}]
      containers: [{name: app, image: registry.k8s.io/pause:3.10, resources: {}, env: [{name: A, value: ""}], command: []}]
`
	for name, client := range map[string]string{"helm3": "helm", "helm4": os.Getenv("HELM_ROLLBACK_HELM4")} {
		t.Run(name, func(t *testing.T) {
			if client == "" {
				t.Skip("set HELM_ROLLBACK_HELM4 to a client of Helm 4")
			}
			l := newInstallLab(t, "empty-"+name)
			l.adds(map[string]string{"templates/empty.yaml": manifest})
			l.client(client, "install", "web", filepath.Join(l.dir, "chart"))
			_, got := l.beside()
			require.Empty(t, got, "what a manifest states as empty is no difference")
			plan := l.rollbackLab.plan(1, map[string]any{"wait": "hooks"})
			require.NotContains(t, mustJSON(t, plan["warnings"]), "\"drift\"", mustJSON(t, plan["objects"]))

			l.in("patch", "networkpolicy", "inside", "--type=json", "-p", `[{"op":"add","path":"/spec/ingress/0/from/0/namespaceSelector","value":{}}]`)
			l.in("patch", "networkpolicy", "everywhere", "--type=json", "-p", `[{"op":"remove","path":"/spec/ingress/0/from/0/namespaceSelector"}]`)
			l.in("patch", "deployment", "shop", "-p", `{"spec":{"template":{"spec":{"containers":[{"name":"app","securityContext":{}}]}}}}`)
			answer, got := l.beside()
			t.Log(strings.Join(got, "\n"))
			require.Len(t, answer["objects"], 3)
			require.Equal(t, map[string]any{"helm3": "changes", "helm4": ""}[name], answer["repair"])
			require.Equal(t, map[string]string{"helm3": "[]", "helm4": `["kubectl-patch"]`}[name], mustJSON(t, answer["held"]))

			plan = l.rollbackLab.plan(1, map[string]any{"wait": "hooks"})
			for _, it := range plan["objects"].([]any) {
				if o := it.(map[string]any); o["kind"] == "NetworkPolicy" {
					require.Equal(t, "change", o["action"], mustJSON(t, o))
				}
			}
			require.Contains(t, mustJSON(t, plan["warnings"]), "NetworkPolicy/inside")
			require.Equal(t, name == "helm3", plan["ready"])
			if name == "helm4" {
				return
			}
			require.NoError(t, <-l.start(plan))
			answer, err := l.call(helm.ReleaseType, "helm.release.compare-live", map[string]any{"revision": 2, "storage": "secret"})
			require.NoError(t, err)
			require.Len(t, answer["objects"], 1, "only what was added to the container stays")
			require.Contains(t, mustJSON(t, plan["objects"]), `"stays"`)
		})
	}
}

// How long a comparison of many objects takes, and how many requests it sends.
func TestKindCompareManyWithLive(t *testing.T) {
	l := newInstallLab(t, "live-many")
	var all strings.Builder
	for i := range 100 {
		fmt.Fprintf(&all, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: m-%d}\ndata: {a: b}\n---\napiVersion: v1\nkind: Service\nmetadata: {name: s-%d}\nspec: {selector: {app: s}, ports: [{port: 80}]}\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d-%d}\nspec: {replicas: 0, selector: {matchLabels: {app: d}}, template: {metadata: {labels: {app: d}}, spec: {containers: [{name: c, image: x}]}}}\n", i, i, i)
	}
	l.adds(map[string]string{"templates/many.yaml": all.String()})
	l.client("helm", "install", "web", filepath.Join(l.dir, "chart"))
	measure := func(what string, want int) {
		p := l.taped()
		var took []time.Duration
		requests := 0
		for range 5 {
			p.take()
			before := time.Now()
			_, got := l.beside()
			took, requests = append(took, time.Since(before)), len(p.take())
			require.Len(t, got, want)
		}
		slices.Sort(took)
		t.Logf("%s: %d requests, %s in the middle, %s to %s", what, requests, took[2].Round(time.Millisecond), took[0].Round(time.Millisecond), took[4].Round(time.Millisecond))
	}
	measure("nothing differs", 0)
	l.in("set", "image", "deployment", "--all", "*=y")
	measure("each Deployment differs", 101)
}
