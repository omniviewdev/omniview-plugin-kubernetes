package manifests

import (
	"fmt"
	"strings"
	"testing"
)

// happened is what a real cluster did. The Pods were compared by their UID, the endpoints of the Service were watched,
// and the variables and files were read inside of the running containers.
type happened struct {
	// replaced and stopped are Pods, held the ones that a changed template did not reach.
	replaced, stopped, held int
	// gap says that a Service had no ready Pod for a moment, and empty that it has none for good.
	gap, empty bool
	// old and renewed are workloads that go on with old settings, and that got the new ones without a restart.
	old, renewed int
	lost         int // objects that name something that is not there any more
	scaled, kept int
	// open says that nobody can tell it from the objects, such as settings of which nobody names what changes.
	open bool
}

// kube writes a workload as the API server answers it.
type kube struct {
	kind, name, image, label, spec, pod, container, status string
	replicas                                               int
}

func (k kube) json() string {
	if k.name == "" {
		return ""
	}
	label := k.label
	if label == "" {
		label = "web"
	}
	replicas := fmt.Sprintf(`"replicas":%d,`, k.replicas)
	if k.kind == "DaemonSet" {
		replicas = ""
	}
	status := k.status
	if status == "" {
		status = fmt.Sprintf(`"replicas":%d,"updatedReplicas":%[1]d`, k.replicas)
		if k.kind == "DaemonSet" {
			status = fmt.Sprintf(`"desiredNumberScheduled":%d,"updatedNumberScheduled":%[1]d`, k.replicas)
		}
	}
	return fmt.Sprintf(`{"apiVersion":"apps/v1","metadata":{"name":%q},"spec":{%s"selector":{"matchLabels":{"run":%q}}%s,"template":{"metadata":{"labels":{"run":%q,"app":%q}},"spec":{"containers":[{"name":"app","image":%q%s}]%s}}},"status":{%s}}`,
		k.name, replicas, k.name, k.spec, k.name, label, "web:"+k.image, k.container, k.pod, status)
}

func (k kube) with(change func(*kube)) kube { change(&k); return k }

// pods are the live Pods of a workload.
func (k kube) pods() (out []string) {
	for i := range k.replicas {
		label := k.label
		if label == "" {
			label = "web"
		}
		owner := k.kind
		of := k.name
		if k.kind == "Deployment" {
			owner, of = "ReplicaSet", k.name+"-x"
		}
		out = append(out, fmt.Sprintf(`{"metadata":{"name":"%s-%d","labels":{"run":%q,"app":%q,"pod-template-hash":"x"},"ownerReferences":[{"controller":true,"kind":%q,"name":%q}]},"status":{"phase":"Running"}}`, k.name, i, k.name, label, owner, of))
	}
	return out
}

func TestWhatIsSaidIsWhatTheClusterDid(t *testing.T) {
	deployment := kube{kind: "Deployment", name: "web", image: "1", replicas: 1}
	set := kube{kind: "StatefulSet", name: "db", image: "1", replicas: 1}
	daemon := kube{kind: "DaemonSet", name: "agent", image: "1", replicas: 1}
	image := func(k *kube) { k.image = "2" }
	const byVariable = `,"envFrom":[{"configMapRef":{"name":"conf"}}]`
	const files = `,"volumes":[{"name":"files","configMap":{"name":"conf"}}]`
	conf := touch(t, "ConfigMap", "conf", `{"data":{"A":"1","B":"1"}}`, `{"data":{"A":"2","B":"1"}}`)
	secret := touch(t, "Secret", "login", `{"data":{"A":"1"}}`, `{"data":{"A":"2"}}`)
	const service = `{"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`
	front := touch(t, "Service", "web", service, service)
	step := func(k kube, change func(*kube)) Touched {
		next := k.with(change)
		return touch(t, k.kind, k.name, k.json(), next.json())
	}
	same := func(k kube) Touched { return step(k, func(*kube) {}) }
	gone := func(k kube) Touched { return touch(t, k.kind, k.name, k.json(), "") }
	comes := func(k kube) Touched { return touch(t, k.kind, k.name, "", k.json()) }
	reads := func(k kube, more, pod string) kube {
		return k.with(func(k *kube) { k.container, k.pod = more, pod })
	}
	// Three rollouts that were held, each with one Pod of the version before.
	paused := deployment.with(func(k *kube) { k.image, k.spec, k.status = "2", `,"paused":true`, `"replicas":1,"updatedReplicas":0` })
	onDelete := daemon.with(func(k *kube) {
		k.image, k.spec, k.status = "2", `,"updateStrategy":{"type":"OnDelete"}`, `"desiredNumberScheduled":1,"updatedNumberScheduled":0`
	})
	partition := set.with(func(k *kube) {
		k.image, k.spec, k.status = "2", `,"updateStrategy":{"rollingUpdate":{"partition":1}}`, `"replicas":1,"updatedReplicas":0,"currentRevision":"a","updateRevision":"b"`
	})
	letGo := func(k *kube) { k.spec = "" }
	const byHandPod = `{"metadata":{"name":"alone","labels":{"app":"web"}},"status":{"phase":"Running"}}`
	meshed := func(value string) string {
		return `{"spec":{"selector":{"app":"web","mesh":"` + value + `"},"ports":[{"port":80}]}}`
	}
	marked := strings.Replace(deployment.pods()[0], `"app":"web"`, `"app":"web","mesh":"on"`, 1)

	for name, c := range map[string]struct {
		change []Touched
		live   map[string][]string
		pods   []kube
		more   []string // Pods as they are
		did    happened
	}{
		"image, 2 replicas, default rules": {change: []Touched{step(deployment.with(func(k *kube) { k.replicas = 2 }), image)}, did: happened{replaced: 2}},
		"image, 1 replica with surge":      {change: []Touched{step(deployment, image)}, did: happened{replaced: 1}},
		"image, 1 replica, no surge":       {change: []Touched{step(deployment.with(func(k *kube) { k.spec = `,"strategy":{"rollingUpdate":{"maxSurge":0,"maxUnavailable":1}}` }), image)}, did: happened{replaced: 1, gap: true}},
		"image, Recreate":                  {change: []Touched{step(deployment.with(func(k *kube) { k.spec = `,"strategy":{"type":"Recreate"}` }), image)}, did: happened{replaced: 1, gap: true}},
		"image, 100 % may be down": {change: []Touched{step(deployment.with(func(k *kube) {
			k.replicas, k.spec = 2, `,"strategy":{"rollingUpdate":{"maxSurge":0,"maxUnavailable":"100%"}}`
		}), image)}, did: happened{replaced: 2, gap: true}},
		"settings by envFrom, also of others":   {change: []Touched{conf, same(reads(deployment, byVariable, ""))}, live: map[string][]string{"Deployment": {reads(kube{kind: "Deployment", name: "theirs", replicas: 1}, byVariable, "").json()}}, did: happened{old: 2}},
		"settings of others with 0 replicas":    {change: []Touched{conf}, live: map[string][]string{"Deployment": {reads(kube{kind: "Deployment", name: "theirs"}, byVariable, "").json()}}, did: happened{}},
		"a Secret by variable":                  {change: []Touched{secret, same(reads(deployment, `,"env":[{"name":"X","valueFrom":{"secretKeyRef":{"name":"login","key":"A"}}}]`, ""))}, did: happened{old: 1}},
		"a variable of a key that stays":        {change: []Touched{conf, same(reads(deployment, `,"env":[{"name":"X","valueFrom":{"configMapKeyRef":{"name":"conf","key":"B"}}}]`, ""))}, did: happened{open: true}},
		"settings with a hash in their name":    {change: []Touched{touch(t, "ConfigMap", "conf-1", `{"data":{"A":"1"}}`, ""), touch(t, "ConfigMap", "conf-2", "", `{"data":{"A":"2"}}`), step(reads(deployment, `,"envFrom":[{"configMapRef":{"name":"conf-1"}}]`, ""), func(k *kube) { k.container = `,"envFrom":[{"configMapRef":{"name":"conf-2"}}]` })}, did: happened{replaced: 1}},
		"settings by a volume":                  {change: []Touched{conf, same(reads(deployment, `,"volumeMounts":[{"name":"files","mountPath":"/etc/a"}]`, files))}, did: happened{renewed: 1}},
		"settings by subPath":                   {change: []Touched{conf, same(reads(deployment, `,"volumeMounts":[{"name":"files","mountPath":"/etc/a","subPath":"A"}]`, files))}, did: happened{old: 1}},
		"replicas 1 to 4, autoscaler at most 2": {change: []Touched{step(deployment, func(k *kube) { k.replicas = 4 }), touch(t, "HorizontalPodAutoscaler", "web", `{"spec":{"minReplicas":1,"maxReplicas":2,"scaleTargetRef":{"kind":"Deployment","name":"web"}}}`, `{"spec":{"minReplicas":1,"maxReplicas":2,"scaleTargetRef":{"kind":"Deployment","name":"web"}}}`)}, did: happened{scaled: 1}},
		"replicas 3 to 1":                       {change: []Touched{step(deployment.with(func(k *kube) { k.replicas = 3 }), func(k *kube) { k.replicas = 1 })}, did: happened{stopped: 2}},
		"replicas 2 to 0, with a Service":       {change: []Touched{front, step(deployment.with(func(k *kube) { k.replicas = 2 }), func(k *kube) { k.replicas = 0 })}, pods: []kube{deployment.with(func(k *kube) { k.replicas = 2 })}, did: happened{stopped: 2, empty: true}},
		"a Service goes, and two of another release name it": {change: []Touched{touch(t, "Service", "old", service, "")}, live: map[string][]string{
			"Ingress":    {`{"apiVersion":"networking.k8s.io/v1","metadata":{"name":"front"},"spec":{"rules":[{"http":{"paths":[{"backend":{"service":{"name":"old","port":{"number":80}}}}]}}]}}`},
			"Deployment": {reads(kube{kind: "Deployment", name: "caller", replicas: 1}, `,"env":[{"name":"API_HOST","value":"old"}]`, "").json()},
		}, did: happened{lost: 2}},
		"settings go that another release reads":  {change: []Touched{touch(t, "ConfigMap", "conf", `{"data":{"A":"1"}}`, "")}, live: map[string][]string{"Deployment": {reads(kube{kind: "Deployment", name: "theirs", replicas: 1}, byVariable, "").json()}}, did: happened{lost: 1}},
		"the label of the Pods, not the selector": {change: []Touched{front, step(deployment, func(k *kube) { k.label = "site" })}, pods: []kube{deployment}, did: happened{replaced: 1, empty: true, open: true}},
		"a selector that matches nobody":          {change: []Touched{touch(t, "Service", "web", service, strings.Replace(service, `"web"`, `"wep"`, 1)), same(deployment)}, pods: []kube{deployment}, did: happened{empty: true}},
		"a StatefulSet with 1 replica":            {change: []Touched{step(set, image)}, did: happened{replaced: 1, gap: true}},
		"a StatefulSet, partition 1 of 2":         {change: []Touched{step(set.with(func(k *kube) { k.replicas, k.spec = 2, `,"updateStrategy":{"rollingUpdate":{"partition":1}}` }), image)}, did: happened{replaced: 1, held: 1}},
		"a DaemonSet on one node":                 {change: []Touched{step(daemon, image)}, did: happened{replaced: 1, gap: true}},
		"OnDelete, both kinds":                    {change: []Touched{step(daemon.with(func(k *kube) { k.spec = onDelete.spec }), image), step(set.with(func(k *kube) { k.spec = onDelete.spec }), image)}, did: happened{held: 2}},
		"image and paused together":               {change: []Touched{step(deployment, func(k *kube) { k.image, k.spec = "2", paused.spec })}, did: happened{held: 1}},
		"three held rollouts are let go":          {change: []Touched{step(paused, letGo), step(onDelete, letGo), step(partition, letGo)}, did: happened{replaced: 3, gap: true}},
		"a Deployment gets another name":          {change: []Touched{front, gone(deployment), comes(deployment.with(func(k *kube) { k.name = "web-2" }))}, pods: []kube{deployment}, did: happened{stopped: 1, gap: true}},
		"a rollback that brings objects back":     {change: []Touched{comes(kube{kind: "Deployment", name: "again", image: "1", label: "again", replicas: 1}), touch(t, "ConfigMap", "again", "", `{"data":{"A":"1"}}`), step(deployment, image)}, did: happened{replaced: 1, open: true}},
		"an uninstall": {change: []Touched{gone(deployment), gone(set.with(func(k *kube) { k.spec = `,"volumeClaimTemplates":[{"metadata":{"name":"data"}}]` })), touch(t, "ConfigMap", "conf", `{"data":{"A":"1"}}`, "")},
			live: map[string][]string{"Deployment": {reads(kube{kind: "Deployment", name: "theirs", replicas: 1}, byVariable, "").json()}}, did: happened{stopped: 2, kept: 1, lost: 1}},
		"an uninstall with a Job that is over": {change: []Touched{touch(t, "Job", "once", `{"spec":{"template":{}},"status":{"succeeded":1,"completionTime":"2026-01-01T00:00:00Z","conditions":[{"type":"Complete","status":"True"}]}}`, "")}, did: happened{}},
		// The second round: Pods made by hand, labels of a real admission webhook, and requests to each Service.
		"a hand-made Pod stays, relabelled workload":     {change: []Touched{front, step(deployment, func(k *kube) { k.label = "site" })}, pods: []kube{deployment}, more: []string{byHandPod}, did: happened{replaced: 1, open: true}},
		"a hand-made Pod stays, workload at 0":           {change: []Touched{front, step(deployment, func(k *kube) { k.replicas = 0 })}, pods: []kube{deployment}, more: []string{byHandPod}, did: happened{stopped: 1}},
		"a hand-made Pod stays, workload goes":           {change: []Touched{front, gone(deployment)}, pods: []kube{deployment}, more: []string{byHandPod}, did: happened{stopped: 1}},
		"a Service moves to a hand-made Pod":             {change: []Touched{touch(t, "Service", "web", strings.Replace(service, `"web"`, `"db"`, 1), service)}, more: []string{byHandPod, strings.Replace(byHandPod, `"web"`, `"db"`, 1)}, did: happened{}},
		"a selector takes a webhook's label":             {change: []Touched{touch(t, "Service", "web", service, meshed("on")), same(deployment)}, more: []string{marked}, did: happened{}},
		"and the label of the Pods changes too":          {change: []Touched{touch(t, "Service", "web", `{"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`, `{"spec":{"selector":{"mesh":"on"},"ports":[{"port":80}]}}`), step(deployment, func(k *kube) { k.label = "site" })}, more: []string{marked}, did: happened{replaced: 1, open: true}},
		"a selector takes a value that no webhook gives": {change: []Touched{touch(t, "Service", "web", service, meshed("off")), same(deployment)}, more: []string{marked}, did: happened{empty: true}},
		"a webhook's label, Recreate":                    {change: []Touched{touch(t, "Service", "web", meshed("on"), meshed("on")), step(deployment.with(func(k *kube) { k.spec = `,"strategy":{"type":"Recreate"}` }), image)}, more: []string{marked}, did: happened{replaced: 1, gap: true}},
		"a container leaves the number of a Service":     {change: []Touched{front, step(deployment.with(func(k *kube) { k.container = `,"ports":[{"containerPort":80}]` }), func(k *kube) { k.container = `,"ports":[{"containerPort":8080}]` })}, pods: []kube{deployment}, did: happened{replaced: 1, open: true}},
		"a named port gets another name": {change: []Touched{touch(t, "Service", "web", strings.Replace(service, `"port":80`, `"port":80,"targetPort":"http"`, 1), strings.Replace(service, `"port":80`, `"port":80,"targetPort":"http"`, 1)),
			step(deployment.with(func(k *kube) { k.container = `,"ports":[{"name":"http","containerPort":80}]` }), func(k *kube) { k.container = `,"ports":[{"name":"web","containerPort":80}]` })}, pods: []kube{deployment}, did: happened{replaced: 1, empty: true}},
		"a policy comes": {change: []Touched{func() Touched {
			it := touch(t, "NetworkPolicy", "none", "", `{"spec":{"podSelector":{}}}`)
			it.APIVersion = "networking.k8s.io/v1"
			return it
		}()}, did: happened{open: true}},
	} {
		t.Run(name, func(t *testing.T) {
			live := map[string][]string{"Pod": nil}
			for kind, items := range c.live {
				live[kind] = items
			}
			for _, k := range c.pods {
				live["Pod"] = append(live["Pod"], k.pods()...)
			}
			live["Pod"] = append(live["Pod"], c.more...)
			if live["Pod"] == nil {
				delete(live, "Pod")
			}
			effects, open := toldOf(t, live, c.change...)
			said := happened{open: len(open) != 0}
			for _, text := range effects {
				var kind, object, rest string
				var n int
				if _, err := fmt.Sscanf(text, "%s %s %d %s", &kind, &object, &n, &rest); err != nil {
					t.Fatal(text, err)
				}
				switch EffectKind(kind) {
				case Restarts:
					said.replaced += n
				case Stops:
					said.stopped += n
				case Waits:
					said.held += n
				case NoSpare:
					said.gap = true
				case LosesPods:
					said.empty = true
				case KeepsOld:
					said.old++
				case Renews:
					said.renewed++
				case LosesTarget:
					said.lost++
				case Autoscaled:
					said.scaled++
				case VolumesRemain:
					said.kept += n
				default:
					t.Errorf("%s is not in the table", text)
				}
			}
			if said != c.did {
				t.Errorf("said     %+v\nhappened %+v\n%s", said, c.did, strings.Join(effects, "\n"))
			}
		})
	}
	// Somebody paused it by hand with another image, and the change undoes both. Its Pod ran the old one all the time and
	// stayed. Only its ReplicaSet could tell, so nothing sure is said.
	byHand := step(paused, func(k *kube) { k.image, k.spec = "1", "" })
	if effects, _ := toldOf(t, nil, byHand); len(effects) != 1 || !strings.HasPrefix(effects[0], "may Deployment/web 1 spec.paused") {
		t.Errorf("%q", effects)
	}
}
