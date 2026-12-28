package operate

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

const (
	classesAt = "/apis/storage.k8s.io/v1/storageclasses/"
	routesAt  = "/apis/networking.k8s.io/v1/ingressclasses/"
)

// workloadOf is a Deployment whose Pod has these fields beside its container.
func workloadOf(name, pod string) string {
	return "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: " + name + "}\nspec: {selector: {matchLabels: {app: x}}, template: {metadata: {labels: {app: x}}, spec: {" + pod + "containers: [{name: c, image: x}]}}}\n"
}

func setOf(class string) string {
	return "apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec: {serviceName: db, selector: {matchLabels: {app: db}}, template: {metadata: {labels: {app: db}}, spec: {containers: [{name: c, image: x, volumeMounts: [{name: data, mountPath: /d}]}]}}, volumeClaimTemplates: [{metadata: {name: data}, spec: {" + class + "accessModes: [ReadWriteOnce]}}]}\n"
}

func class(l lab, path string, standard bool) {
	l.put(path, func(o map[string]any) {
		o["apiVersion"], o["kind"] = "storage.k8s.io/v1", "StorageClass"
		mark := "storageclass.kubernetes.io/is-default-class"
		if strings.HasPrefix(path, routesAt) {
			o["apiVersion"], o["kind"], mark = "networking.k8s.io/v1", "IngressClass", "ingressclass.kubernetes.io/is-default-class"
		}
		metadataOf(o)["name"] = path[strings.LastIndex(path, "/")+1:]
		metadataOf(o)["annotations"] = map[string]any{mark: fmt.Sprint(standard)}
	})
}

const operator = "---\napiVersion: db.test/v1\nkind: Database\nmetadata: {name: pg}\nspec: {instances: 1}\n"

// started is what an install says of one of these checks: its state, whether nothing starts without it, and what is missing.
func started(plan map[string]any, id string) []any {
	it := checkIn(plan, id)
	if it == nil {
		return nil
	}
	needs := it["needs"]
	if needs == nil {
		needs = []any{}
	}
	return []any{it["state"], it["grave"], it["missing"], needs}
}

func TestTheClassesThatAClusterHas(t *testing.T) {
	const fast = "storageClassName: fast, "
	claim := func(class string) string {
		return "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\nspec: {" + class + "accessModes: [ReadWriteOnce]}\n"
	}
	route := func(class string) string {
		return "apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata: {name: web}\nspec: {" + class + "defaultBackend: {service: {name: web, port: {number: 80}}}}\n"
	}
	volume := func(phase string) func(lab) {
		return func(l lab) {
			l.put("/api/v1/persistentvolumes/disk", func(o map[string]any) {
				o["apiVersion"], o["kind"], o["spec"], o["status"] = "v1", "PersistentVolume", map[string]any{"storageClassName": "fast", "accessModes": []any{"ReadWriteOnce"}, "capacity": map[string]any{"storage": "5Gi"}}, map[string]any{"phase": phase}
				metadataOf(o)["name"] = "disk"
			})
		}
	}
	disk := func(class, access, more string) string {
		return "---\napiVersion: v1\nkind: PersistentVolume\nmetadata: {name: disk}\nspec: {" + more + "storageClassName: " + class + ", capacity: {storage: 5Gi}, accessModes: [" + access + "], hostPath: {path: /d}}\n"
	}
	missing := []any{"storage.k8s.io/StorageClass//fast"}
	none, no := []any{}, func(lab) {}
	for name, c := range map[string]struct {
		id, body string
		cluster  func(lab)
		want     []any
	}{
		"no claim":                                   {"storageClass", workloadOf("web", ""), no, nil},
		"a named class":                              {"storageClass", claim(fast), func(l lab) { class(l, classesAt+"fast", false) }, []any{pass, false, none, none}},
		"a named class that is missing":              {"storageClass", claim(fast), no, []any{fail, true, missing, none}},
		"of a set":                                   {"storageClass", setOf(fast), no, []any{fail, true, missing, none}},
		"of an ephemeral volume":                     {"storageClass", workloadOf("web", "volumes: [{name: v, ephemeral: {volumeClaimTemplate: {spec: {"+fast+"accessModes: [ReadWriteOnce]}}}}], "), no, []any{fail, true, missing, none}},
		"that the chart makes":                       {"storageClass", claim(fast) + "---\napiVersion: storage.k8s.io/v1\nkind: StorageClass\nmetadata: {name: fast}\nprovisioner: x\n", no, []any{pass, false, none, none}},
		"that a free volume has":                     {"storageClass", claim(fast), volume("Available"), []any{pass, false, none, none}},
		"that only a taken volume has":               {"storageClass", claim(fast), volume("Bound"), []any{fail, true, missing, none}},
		"that a volume of the chart has":             {"storageClass", claim(fast) + disk("fast", "ReadWriteOnce", ""), no, []any{pass, false, none, none}},
		"no default class, and a volume without one": {"storageClass", claim("") + disk("''", "ReadWriteOnce", ""), no, []any{pass, false, none, none}},
		"that a volume for others has":               {"storageClass", claim(fast) + disk("fast", "ReadOnlyMany", ""), no, []any{fail, true, missing, none}},
		"that a volume of another claim has":         {"storageClass", claim(fast) + disk("fast", "ReadWriteOnce", "claimRef: {namespace: shop, name: other}, "), no, []any{fail, true, missing, none}},
		"that a volume of this claim has":            {"storageClass", claim(fast) + disk("fast", "ReadWriteOnce", "claimRef: {namespace: shop, name: data}, "), no, []any{pass, false, none, none}},
		"that only a smaller volume has":             {"storageClass", claim("resources: {requests: {storage: 9Gi}}, " + fast), volume("Available"), []any{fail, true, missing, none}},
		"that an operator can make":                  {"storageClass", claim(fast) + operator, no, []any{unknown, false, none, none}},
		"no default class, and a claim from before": {"storageClass", setOf(""), func(l lab) {
			l.put(claimsAt+"data-db-0", func(o map[string]any) { o["apiVersion"], o["kind"] = "v1", "PersistentVolumeClaim" })
		}, []any{pass, false, none, none}},
		"whose claim is there from before": {"storageClass", setOf(fast), func(l lab) {
			l.put(claimsAt+"data-db-0", func(o map[string]any) { o["apiVersion"], o["kind"] = "v1", "PersistentVolumeClaim" })
		}, []any{pass, false, none, none}},
		"that this login may not read":         {"storageClass", claim(fast), func(l lab) { l.deny = func(_, resource, _ string) bool { return resource == "storageclasses" } }, []any{unknown, false, none, []any{"get storageclasses.storage.k8s.io"}}},
		"and volumes that it may not read":     {"storageClass", claim(fast), func(l lab) { l.deny = func(_, resource, _ string) bool { return resource == "persistentvolumes" } }, []any{unknown, false, none, []any{"list persistentvolumes"}}},
		"the default class":                    {"storageClass", claim(""), func(l lab) { class(l, classesAt+"plain", true) }, []any{pass, false, none, none}},
		"no default class":                     {"storageClass", claim(""), func(l lab) { class(l, classesAt+"plain", false) }, []any{fail, false, none, none}},
		"a claim on a volume of its own":       {"storageClass", claim("volumeName: disk, "), no, nil},
		"a claim that wants no class":          {"storageClass", claim("storageClassName: '', "), no, nil},
		"an ingress class":                     {"ingressClass", route("ingressClassName: edge, "), func(l lab) { class(l, routesAt+"edge", false) }, []any{pass, false, none, none}},
		"an ingress class that is missing":     {"ingressClass", route("ingressClassName: edge, "), no, []any{fail, false, []any{"networking.k8s.io/IngressClass//edge"}, none}},
		"no ingress class, and a default":      {"ingressClass", route(""), func(l lab) { class(l, routesAt+"edge", true) }, []any{pass, false, none, none}},
		"no ingress class, which some take":    {"ingressClass", route(""), no, []any{unknown, false, none, none}},
		"an ingress class of an old kind only": {"ingressClass", strings.Replace(route(""), "{name: web}", "{name: web, annotations: {kubernetes.io/ingress.class: edge}}", 1), no, nil},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/it.yaml": c.body})
			c.cluster(l.lab)
			plan := l.plans(installOptions(), "")
			expect(t, started(plan, c.id), c.want)
			expect(t, plan["ready"], true) // None of it stops anything.
		})
	}
}

func TestTheSecretsAndConfigMapsThatAChartNames(t *testing.T) {
	const all = "imagePullSecrets: [{name: pull}], volumes: [{name: v, projected: {sources: [{secret: {name: projected}}, {configMap: {name: settings}}]}}, {name: w, secret: {secretName: mounted}}, {name: r, configMap: {name: kube-root-ca.crt}}, {name: o, secret: {secretName: maybe, optional: true}}], initContainers: [{name: i, image: x, env: [{name: A, valueFrom: {secretKeyRef: {name: key, key: k}}}], envFrom: [{configMapRef: {name: env}}]}], "
	secret := func(l lab, name string) {
		l.put("/api/v1/namespaces/shop/secrets/"+name, func(o map[string]any) {
			o["apiVersion"], o["kind"], o["data"] = "v1", "Secret", map[string]any{"password": "PRIVATE"}
			metadataOf(o)["name"] = name
		})
	}
	ids := func(names ...string) []any {
		out := []any{}
		for _, name := range names {
			kind, name, _ := strings.Cut(name, " ")
			out = append(out, "/"+kind+"/shop/"+name)
		}
		return out
	}
	t.Run("each place, and none that is optional", func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", all)})
		secret(l.lab, "pull")
		plan := l.plans(installOptions(), "")
		expect(t, started(plan, "named"), []any{fail, false, ids("ConfigMap env", "ConfigMap settings", "Secret key", "Secret mounted", "Secret projected"), []any{}})
		expect(t, plan["ready"], true)
		for _, name := range []string{"key", "mounted", "projected"} {
			secret(l.lab, name)
		}
		l.puts(objectsAt+"env", "")
		l.puts(objectsAt+"settings", "")
		expect(t, started(l.plans(installOptions(), ""), "named"), []any{pass, false, []any{}, []any{}})
		for _, it := range l.tape { // Its content never leaves the cluster.
			if strings.HasPrefix(it.what, "GET /api/v1/namespaces/shop/secrets/pull") && it.accept != "" && !strings.Contains(it.accept, "PartialObjectMetadata") {
				t.Error(it)
			}
		}
	})
	const named = "volumes: [{name: w, secret: {secretName: tls}}], "
	const missing = "/Secret/shop/tls"
	job := strings.Replace(freshHook, "image: x", "image: x, args: ['--secret-name=tls']", 1)
	told := strings.Replace(workloadOf("web", named), "image: x", "image: x, args: ['--cert=tls']", 1)
	for name, c := range map[string]struct {
		body string
		want []any
	}{
		"that the chart makes":            {workloadOf("web", named) + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: tls}\n", nil},
		"beside an object of an operator": {workloadOf("web", named) + operator, []any{unknown, false, []any{}, []any{}}},
		"that a hook makes":               {workloadOf("web", named) + "---\n" + job, []any{unknown, false, []any{}, []any{}}},
		"that a program is told":          {told, []any{unknown, false, []any{}, []any{}}},
		"in a note for a program":         {workloadOf("web", named) + "---\napiVersion: v1\nkind: Service\nmetadata: {name: web, annotations: {certificates.test/name: tls}}\nspec: {ports: [{port: 80}]}\n", []any{unknown, false, []any{}, []any{}}},
		"of a longer name":                {strings.Replace(told, "=tls", "=my-tls", 1), []any{fail, false, []any{missing}, []any{}}},
		"of a hook, that comes later":     {strings.Replace(freshHook, "spec: {containers", "spec: {"+named+"containers", 1) + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: tls}\n", []any{fail, false, []any{missing}, []any{}}},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/it.yaml": c.body})
			expect(t, started(l.plans(installOptions(), ""), "named"), c.want)
		})
	}
	t.Run("a login for images", func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", "imagePullSecrets: [{name: tls}], ")})
		expect(t, checkIn(l.plans(installOptions(), ""), "named")["text"], "Secret/tls with a login for images is missing in shop. A public image starts without it.")
	})
	t.Run("that this login may not read", func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", named)})
		l.on = refuse("get secrets tls", 403, problem(403, "Forbidden", `secrets "tls" is forbidden: User "x" cannot get resource "secrets": PRIVATE`))
		expect(t, started(l.plans(installOptions(), ""), "named"), []any{unknown, false, []any{}, []any{"get secrets"}})
	})
	t.Run("in a namespace that comes with it", func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", named)})
		l.homeless()
		o := installOptions()
		o.New.CreateNamespace = true
		plan := l.plans(o, "")
		expect(t, started(plan, "named"), []any{fail, false, []any{missing}, []any{}})
		expect(t, started(plan, "pods"), []any{unknown, false, []any{}, []any{}})
	})
}

// podRefused has the API server answer the dry run of a Pod.
func podRefused(code int, reason, message string) func(http.ResponseWriter, *http.Request, call) bool {
	return func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if c.resource != "pods" || c.verb != "create" {
			return false
		}
		answer(w, code, problem(code, reason, message))
		return true
	}
}

func TestAPodIsTriedOfEachTemplate(t *testing.T) {
	for name, c := range map[string]struct {
		on    func(http.ResponseWriter, *http.Request, call) bool
		state string
		text  string
		needs []any
	}{
		"admitted":              {nil, pass, "The cluster admits a Pod of every template.", []any{}},
		"by Pod Security":       {podRefused(403, "Forbidden", `pods "web-x" is forbidden: violates PodSecurity "restricted:latest": runAsNonRoot != true (pod or container "PRIVATE" must set securityContext.runAsNonRoot=true), seccompProfile (PRIVATE)`), fail, "Pod Security restricted does not admit the Pods of Deployment/web: runAsNonRoot, seccompProfile.", []any{}},
		"by a webhook":          {podRefused(400, "BadRequest", `admission webhook "guard.test" denied the request: PRIVATE`), fail, "Pods of Deployment/web are refused. The admission webhook guard.test refuses it.", []any{}},
		"by a policy":           {podRefused(422, "Invalid", `pods "web-x" is forbidden: ValidatingAdmissionPolicy 'only-ours' with binding 'b' denied request: PRIVATE`), fail, "Pods of Deployment/web are refused. The admission policy only-ours refuses it.", []any{}},
		"without a dry run":     {podRefused(400, "BadRequest", `admission webhook "side.test" does not support dry run`), unknown, "", []any{}},
		"a webhook that is off": {podRefused(500, "InternalError", `Internal error occurred: failed calling webhook "guard.test": PRIVATE`), unknown, "", []any{}},
		"no right to ask":       {podRefused(403, "Forbidden", `pods is forbidden: User "x" cannot create resource "pods" in API group "" in the namespace "shop"`), unknown, "", []any{"create pods"}},
		"an answer to nothing":  {podRefused(422, "Invalid", "PRIVATE"), unknown, "", []any{}},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", "")})
			l.on = c.on
			plan := l.plans(installOptions(), "")
			it := checkIn(plan, "pods")
			expect(t, []any{it["state"], it["blocks"], it["objects"], started(plan, "pods")[3], plan["ready"]}, []any{c.state, false, map[bool][]any{false: {"apps/Deployment//web"}, true: {}}[c.state == pass], c.needs, true})
			if c.text != "" {
				expect(t, it["text"], c.text)
			}
		})
	}
}

// tries are the Pods that the API server was asked about, by the beginning of their names.
func (l lab) tries() map[string]map[string]any {
	sent := map[string]map[string]any{}
	for _, it := range l.tape {
		if !strings.HasPrefix(it.what, "POST ") || !strings.Contains(it.what, "/pods") {
			continue
		}
		expect(l.t, []any{it.what, it.writes}, []any{"POST /api/v1/namespaces/shop/pods?dryRun=All", false})
		var pod map[string]any
		if err := json.Unmarshal(it.body, &pod); err != nil {
			l.t.Fatal(err)
		}
		sent[metadataOf(pod)["generateName"].(string)] = pod
	}
	return sent
}

// The server of these tests keeps what it is sent without the mark of a dry run, and says so.
func TestNoPodIsEverMade(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", "serviceAccountName: here, priorityClassName: high, ") + "---\n" + setOf("") + "---\n" + freshHook})
	expect(t, checked(l.plans(installOptions(), ""), "pods"), pass)
	sent := l.tries()
	expect(t, []any{len(sent), l.get(podsAt + "web-"), l.wrote()}, []any{3, map[string]any(nil), []string(nil)})
	web, db := sent["web-"]["spec"].(map[string]any), sent["db-"]["spec"].(map[string]any)
	expect(t, []any{web["serviceAccountName"], web["priorityClassName"]}, []any{"here", "high"})
	expect(t, printed(db["volumes"]), `[{"name":"data","persistentVolumeClaim":{"claimName":"data-db-0"}}]`)
	owner := metadataOf(sent["web-"])["ownerReferences"].([]any)[0].(map[string]any)
	expect(t, []any{owner["controller"], metadataOf(sent["web-"])["labels"]}, []any{true, map[string]any{"app": "x"}})
}

// With another account the answer would be about another Pod.
func TestAPodIsNotTriedBeforeItsAccountIsThere(t *testing.T) {
	account := "---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: web}\n"
	body := workloadOf("web", "serviceAccountName: web, ")
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": body + account})
	l.on = podRefused(400, "BadRequest", `admission webhook "guard.test" denied the request: PRIVATE`)
	plan := l.plans(installOptions(), "")
	expect(t, []any{checked(plan, "pods"), checkIn(plan, "pods")["text"], len(l.tries())}, []any{unknown, "The API server did not try a Pod of 1 template. Its service account comes with this change.", 0})

	up := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": body + account})
	up.does(up.plans(upgradeOptions(), ofRepository("")))
	up.serve(next(map[string]string{"web/templates/it.yaml": strings.Replace(body, "image: x", "image: y", 1) + account}))
	up.reset()
	expect(t, checked(up.plans(upgradeOptions(), ofRepository("")), "pods"), pass)
	expect(t, up.tries()["web-"]["spec"].(map[string]any)["serviceAccountName"], "web")
}

func TestEqualTemplatesAreTriedOnce(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": workloadOf("one", "") + "---\n" + workloadOf("two", "") + "---\n" + workloadOf("three", "hostNetwork: true, ")})
	l.on = podRefused(400, "BadRequest", `admission webhook "guard.test" denied the request: PRIVATE`)
	it := checkIn(l.plans(installOptions(), ""), "pods")
	expect(t, []any{len(l.tries()), it["objects"]}, []any{2, []any{"apps/Deployment//one", "apps/Deployment//three", "apps/Deployment//two"}})
	expect(t, it["text"], "Pods of Deployment/one and 1 other are refused. The admission webhook guard.test refuses it. Pods of Deployment/three are refused. The admission webhook guard.test refuses it.")
}

// A server that takes no notice of the mark of a dry run gets no second Pod.
func TestAServerThatKeepsAPodIsAskedOnce(t *testing.T) {
	var body strings.Builder
	for i := range 20 {
		fmt.Fprintf(&body, "---\n%s", workloadOf(fmt.Sprint("web-", i), fmt.Sprintf("hostname: h%d, ", i)))
	}
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": body.String()})
	l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if c.resource != "pods" || c.verb != "create" {
			return false
		}
		answer(w, 201, map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "web-abc", "resourceVersion": "77"}})
		return true
	}
	plan := l.plans(installOptions(), "")
	expect(t, []any{len(l.tries()), checked(plan, "pods"), checkIn(plan, "pods")["text"]}, []any{1, unknown, "The API server did not try a Pod of 20 templates. The API server kept a Pod in shop that it was only asked about."})
}

// What this change deletes is not there for its Pods.
func TestAnUpgradeCountsWhatItDeletesAsMissing(t *testing.T) {
	const named = "volumes: [{name: w, secret: {secretName: tls}}], "
	l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", named) + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: tls}\n"})
	expect(t, l.does(l.plans(upgradeOptions(), ofRepository("")))["state"], succeeded)
	l.serve(next(map[string]string{"web/templates/it.yaml": strings.Replace(workloadOf("web", named), "image: x", "image: y", 1)}))
	it := checkIn(l.plans(upgradeOptions(), ofRepository("")), "named")
	expect(t, []any{it["state"], it["missing"], it["text"]}, []any{fail, []any{"/Secret/shop/tls"}, "This change deletes Secret/tls, and Deployment/web still names it."})
}

// None of these checks can stop a change, whatever a later one says of itself.
func TestWhatTheClusterHasStopsNothing(t *testing.T) {
	c := check{id: "x", state: fail, blocks: true, insists: true, live: true}
	expect(t, []any{c.stops(), c.answer()["blocks"]}, []any{false, false})
}

// What does not change runs already, and nothing is asked of it.
func TestAnUpgradeAsksOnlyOfWhatChanges(t *testing.T) {
	const named = "volumes: [{name: w, secret: {secretName: tls}}], "
	l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": workloadOf("web", named) + "---\n" + setOf("storageClassName: fast, ")})
	plan := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{checked(plan, "named"), checked(plan, "storageClass"), checked(plan, "pods"), plan["ready"]}, []any{fail, fail, pass, true})
	class(l.lab, classesAt+"fast", false)
	expect(t, l.does(l.plans(upgradeOptions(), ofRepository("")))["state"], succeeded)
	l.reset()
	plan = l.plans(upgradeOptions(), ofRepository(""))
	for _, id := range []string{"named", "storageClass", "pods"} {
		if it := checkIn(plan, id); it != nil {
			t.Error(it)
		}
	}
}

// Free room and classes come and go. A plan that a person approved stands all the same.
func TestWhatTheClusterHasIsNoOtherPlan(t *testing.T) {
	files := map[string]string{"web/templates/it.yaml": workloadOf("web", "volumes: [{name: w, secret: {secretName: tls}}], ") + "---\n" + setOf("")}
	l := newUpgradeLab(t, files)
	first := l.plans(upgradeOptions(), ofRepository(""))
	given := input(t, first)
	expect(t, []any{checked(first, "named"), checked(first, "storageClass"), checked(first, "pods")}, []any{fail, fail, pass})
	class(l.lab, classesAt+"plain", true)
	l.put("/api/v1/namespaces/shop/secrets/tls", func(o map[string]any) { o["apiVersion"], o["kind"] = "v1", "Secret" })
	l.on = podRefused(403, "Forbidden", `violates PodSecurity "baseline:latest": hostPath`)
	second := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{checked(second, "named"), checked(second, "storageClass"), checked(second, "pods")}, []any{pass, pass, fail})
	expect(t, second["basis"], first["basis"])
	if _, err := l.Upgrade(t.Context(), l.api, shop, given); err != nil {
		t.Error("the first plan does not hold any more: ", err)
	}
}

// One time limit is for all of it, and the plan comes without the answers.
func TestAClusterThatDoesNotAnswerHoldsNoPlanUp(t *testing.T) {
	var body strings.Builder
	for i := range 40 {
		fmt.Fprintf(&body, "---\n%s", workloadOf(fmt.Sprint("web-", i), fmt.Sprintf("volumes: [{name: w, secret: {secretName: tls-%d}}], ", i)))
	}
	hangs := func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.resource != "storageclasses" && c.resource != "pods" && !strings.HasPrefix(c.name, "tls-") {
			return false
		}
		<-r.Context().Done()
		return true
	}
	synctest.Test(t, func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": body.String() + "---\n" + setOf("")})
		l.on = hangs
		before := time.Now()
		plan := l.plans(installOptions(), "")
		expect(t, []any{time.Since(before), checked(plan, "storageClass"), checked(plan, "named"), checked(plan, "pods"), plan["ready"]}, []any{answersWithin, unknown, unknown, unknown, true})
	})
	synctest.Test(t, func(t *testing.T) { // Who leaves takes all of it along.
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": body.String()})
		l.on = hangs
		ctx, leave := context.WithTimeout(t.Context(), time.Second)
		defer leave()
		before := time.Now()
		if _, err := l.PlanInstall(ctx, l.api, shop, installOptions(), ofRepository("")); err == nil {
			t.Error("a plan came all the same")
		}
		expect(t, time.Since(before), time.Second)
	})
}

// A chart can have hundreds of templates. No more than so many are asked for.
func TestTheQuestionsAreBounded(t *testing.T) {
	var body strings.Builder
	for i := range maxStarts + 20 {
		fmt.Fprintf(&body, "---\n%s", workloadOf(fmt.Sprint("web-", i), fmt.Sprintf("hostname: h%d, ", i)))
	}
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": body.String()})
	plan := l.plans(installOptions(), "")
	asked := 0
	for _, it := range l.tape {
		if strings.HasPrefix(it.what, "POST /api/v1/namespaces/shop/pods?") {
			asked++
		}
	}
	expect(t, []any{asked, checked(plan, "pods"), len(checkIn(plan, "pods")["objects"].([]any))}, []any{maxStarts, unknown, 20})
}
