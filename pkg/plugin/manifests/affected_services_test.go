package manifests

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// told answers the effects of a change, and what nobody judges, with what the cluster has beside it. A kind of asks
// that is not in there is an empty list, and one whose text is empty is refused.
func toldOf(t *testing.T, live map[string][]string, change ...Touched) (effects, open []string) {
	t.Helper()
	a := AffectsOf(change)
	listed := make([]Listed, len(a.Queries()))
	for i, q := range a.Queries() {
		texts, some := live[kindNames[q.Kind]]
		if some && len(texts) == 0 {
			listed[i].Needs = "list " + q.Kind.String()
		}
		for _, text := range texts {
			listed[i].Objects = append(listed[i].Objects, unstructured.Unstructured{Object: fieldsOf(t, text)})
		}
	}
	answer := a.Answer(listed, noOwner)
	items, _ := answer["notJudged"].([]any)
	for _, item := range items {
		one := item.(map[string]any)
		open = append(open, fmt.Sprintf("%s %s", one["id"], one["why"]))
	}
	effects = effectsIn(answer)
	for i, item := range answer["effects"].([]any) {
		var by []string
		for _, id := range item.(map[string]any)["by"].([]any) {
			by = append(by, fmt.Sprint(id))
		}
		effects[i] += " by=" + strings.Join(by, "+")
	}
	return effects, open
}

func serviceOf(selector, port string) string {
	return `{"spec":{"selector":{"app":"` + selector + `"},"ports":[{"name":"http",` + port + `}]}}`
}

func runs(labels, port string, replicas int) string {
	return fmt.Sprintf(`{"spec":{"replicas":%d,"selector":{"matchLabels":{"app":"web"}},"template":{"metadata":{"labels":{%s}},"spec":{"containers":[{"name":"app","image":"web:1","ports":[{"name":%q,"containerPort":8080}]}]}}}}`, replicas, labels, port)
}

func podNamed(name, app, port string) string {
	return fmt.Sprintf(`{"metadata":{"name":%q,"labels":{"app":%q,"pod-template-hash":"x"},"ownerReferences":[{"controller":true,"kind":"ReplicaSet","name":"%[2]s-x"}]},"spec":{"containers":[{"name":"app","ports":[{"name":%q}]}]},"status":{"phase":"Running"}}`, name, app, port)
}

func TestAServiceThatLosesItsPodsIsTold(t *testing.T) {
	const same = `"port":80,"targetPort":"http"`
	web := runs(`"app":"web"`, "http", 2)
	pods := []string{podNamed("web-1", "web", "http"), podNamed("web-2", "web", "http")}
	lost := func(by, field string) []string { return []string{"pods Service/web 1 " + field + " by=" + by} }
	for name, c := range map[string]struct {
		service, serviceNext, web, webNext string
		pods                               []string
		want                               []string
		open                               string
	}{
		"its selector names nobody":                           {serviceOf("web", same), serviceOf("wep", same), web, web, pods, lost("Service/web", "spec.selector"), ""},
		"its selector goes to a Pod of others":                {serviceOf("web", same), serviceOf("db", same), web, web, append([]string{podNamed("db-1", "db", "http")}, pods...), nil, ""},
		"the Pods get other labels":                           {serviceOf("web", same), serviceOf("web", same), web, runs(`"app":"site"`, "http", 2), pods, lost("Deployment/web", "spec.selector"), ""},
		"both get the same other labels":                      {serviceOf("web", same), serviceOf("site", same), web, runs(`"app":"site"`, "http", 2), pods, nil, ""},
		"the workload goes":                                   {serviceOf("web", same), serviceOf("web", same), web, "", pods, lost("Deployment/web", "spec.selector"), ""},
		"the workload goes to zero":                           {serviceOf("web", same), serviceOf("web", same), web, runs(`"app":"web"`, "http", 0), pods, lost("Deployment/web", "spec.selector"), ""},
		"it had none before":                                  {serviceOf("none", same), serviceOf("nobody", same), web, web, pods, nil, ""},
		"the container calls its port otherwise":              {serviceOf("web", same), serviceOf("web", same), web, runs(`"app":"web"`, "web", 2), pods, lost("Deployment/web", "spec.ports[http].targetPort"), ""},
		"both call the port otherwise":                        {serviceOf("web", same), serviceOf("web", `"port":80,"targetPort":"web"`), web, runs(`"app":"web"`, "web", 2), pods, nil, ""},
		"it asks for a port that nobody has":                  {serviceOf("web", same), serviceOf("web", `"port":80,"targetPort":"htpp"`), web, web, pods, lost("Service/web", "spec.ports[http].targetPort"), ""},
		"it asks for a port that somebody puts into the Pods": {serviceOf("web", same), serviceOf("web", `"port":80,"targetPort":"proxy"`), web, web, []string{podNamed("web-1", "web", "proxy")}, nil, ""},
		"it goes to a number that a container names":          {serviceOf("web", `"port":80,"targetPort":9`), serviceOf("web", `"port":80,"targetPort":8080`), web, web, pods, nil, ""},
		"it goes to a number that nobody names":               {serviceOf("web", same), serviceOf("web", `"port":80,"targetPort":9090`), web, web, pods, nil, "Service/web rule"},
		"nobody may list the Pods":                            {serviceOf("web", same), serviceOf("wep", same), web, web, []string{}, nil, "Service/web list"},
	} {
		t.Run(name, func(t *testing.T) {
			got, open := toldOf(t, map[string][]string{"Pod": c.pods}, touch(t, "Service", "web", c.service, c.serviceNext), touch(t, "Deployment", "web", c.web, c.webNext))
			got = slices.DeleteFunc(got, func(e string) bool { return !strings.HasPrefix(e, "pods ") })
			if !slices.Equal(got, c.want) || strings.Join(open, ",") != c.open {
				t.Errorf("%q\nwant %q\nnot judged %q", got, c.want, open)
			}
		})
	}
}

// A Service of somebody else can lead to the Pods too.
func TestAServiceOfOthersLosesItsPods(t *testing.T) {
	theirs := `{"apiVersion":"v1","metadata":{"name":"theirs","annotations":{"of":"edge/front"}},"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`
	got, _ := toldOf(t, map[string][]string{"Pod": {podNamed("web-1", "web", "http")}, "Service": {theirs}}, touch(t, "Deployment", "web", runs(`"app":"web"`, "http", 1), ""))
	if !slices.Contains(got, "pods Service/theirs 1 spec.selector by=Deployment/web") {
		t.Errorf("%q", got)
	}
}

// A Pod of a StatefulSet has labels that its template does not name.
func TestAServiceOfOnePodOfAStatefulSetKeepsIt(t *testing.T) {
	set := func(image string) string {
		return `{"spec":{"replicas":1,"selector":{"matchLabels":{"app":"db"}},"template":{"metadata":{"labels":{"app":"` + image + `"}},"spec":{}}}}`
	}
	one := `{"spec":{"selector":{"statefulset.kubernetes.io/pod-name":"db-0"},"ports":[{"port":80}]}}`
	pod := `{"metadata":{"name":"db-0","labels":{"app":"db","statefulset.kubernetes.io/pod-name":"db-0"}},"status":{"phase":"Running"}}`
	if got, _ := toldOf(t, map[string][]string{"Pod": {pod}}, touch(t, "Service", "db-0", one, one), touch(t, "StatefulSet", "db", set("db"), set("base"))); slices.ContainsFunc(got, func(e string) bool { return strings.HasPrefix(e, "pods ") }) {
		t.Errorf("%q", got)
	}
}

func TestWhoNamesWhatGoesIsFound(t *testing.T) {
	const old = `{"spec":{"selector":{"app":"web"},"ports":[{"name":"http","port":80},{"name":"admin","port":81}]}}`
	less := `{"spec":{"selector":{"app":"web"},"ports":[{"name":"web","port":8080}]}}`
	ingress := func(port string) string {
		return `{"apiVersion":"networking.k8s.io/v1","metadata":{"name":"front"},"spec":{"rules":[{"http":{"paths":[{"backend":{"service":{"name":"web","port":{` + port + `}}}}]}}]}}`
	}
	route := `{"apiVersion":"gateway.networking.k8s.io/v1","metadata":{"name":"route"},"spec":{"rules":[{"backendRefs":[{"name":"web","port":80}]}]}}`
	alias := `{"apiVersion":"v1","metadata":{"name":"alias"},"spec":{"type":"ExternalName","externalName":"web.shop.svc.cluster.local"}}`
	tls := `{"apiVersion":"networking.k8s.io/v1","metadata":{"name":"front"},"spec":{"tls":[{"secretName":"cert"}]}}`
	for name, c := range map[string]struct {
		change Touched
		live   map[string][]string
		want   []string
		open   string
	}{
		"an HTTPRoute of a Service":            {touch(t, "Service", "web", old, ""), map[string][]string{"HTTPRoute": {route}}, []string{"target HTTPRoute/route 1 spec.rules[0]"}, ""},
		"a name of a Service":                  {touch(t, "Service", "web", old, ""), map[string][]string{"Service": {alias}}, []string{"target Service/alias 1 spec.externalName"}, ""},
		"an Ingress of a certificate":          {touch(t, "Secret", "cert", `{"data":{}}`, ""), map[string][]string{"Ingress": {tls}}, []string{"target Ingress/front 1 spec.tls"}, ""},
		"an Ingress of a port by its number":   {touch(t, "Service", "web", old, less), map[string][]string{"Ingress": {ingress(`"number":80`)}}, []string{"target Ingress/front 1 spec.rules[0]"}, ""},
		"an Ingress of a port by its name":     {touch(t, "Service", "web", old, less), map[string][]string{"Ingress": {ingress(`"name":"admin"`)}}, []string{"target Ingress/front 1 spec.rules[0]"}, ""},
		"an Ingress of a port that stays":      {touch(t, "Service", "web", old, less), map[string][]string{"Ingress": {ingress(`"number":8080`)}}, nil, "Service/web beyond"},
		"nobody, as far as somebody looked":    {touch(t, "Service", "web", old, ""), nil, nil, "Service/web beyond"},
		"nobody, and the Ingresses are secret": {touch(t, "Secret", "cert", `{"data":{}}`, ""), map[string][]string{"Ingress": {}}, nil, "Secret/cert list"},
	} {
		t.Run(name, func(t *testing.T) {
			got, open := toldOf(t, c.live, c.change)
			for i := range got {
				got[i], _, _ = strings.Cut(got[i], " by=")
			}
			if !slices.Equal(got, c.want) || strings.Join(open, ",") != c.open {
				t.Errorf("%q\nwant %q\nnot judged %q", got, c.want, open)
			}
		})
	}
}

// Of a kind that no rule knows nobody says that nothing happens.
func TestWhatNoRuleKnowsIsNotJudged(t *testing.T) {
	of := func(apiVersion, kind, before, after string) Touched {
		it := touch(t, kind, "one", before, after)
		it.APIVersion = apiVersion
		return it
	}
	const labels = `{"metadata":{"labels":{"helm.sh/chart":"web-%d"}},"%s":[1]}`
	for name, c := range map[string]struct {
		change Touched
		open   bool
	}{
		"a custom object":               {of("db.example.com/v1", "Postgres", `{"spec":{"size":1}}`, `{"spec":{"size":2}}`), true},
		"a new custom object":           {of("db.example.com/v1", "Postgres", ``, `{"spec":{"size":2}}`), true},
		"a policy of another version":   {of("networking.k8s.io/v1", "NetworkPolicy", fmt.Sprintf(labels, 1, "x"), fmt.Sprintf(labels, 2, "x")), false},
		"a role that gets other rules":  {of("rbac.authorization.k8s.io/v1", "Role", `{"rules":[1]}`, `{"rules":[2]}`), true},
		"a role with another label":     {of("rbac.authorization.k8s.io/v1", "Role", fmt.Sprintf(labels, 1, "rules"), fmt.Sprintf(labels, 2, "rules")), false},
		"a ReplicaSet":                  {of("apps/v1", "ReplicaSet", `{"spec":{"replicas":1}}`, `{"spec":{"replicas":2}}`), true},
		"a budget":                      {of("policy/v1", "PodDisruptionBudget", `{"spec":{"minAvailable":1}}`, `{"spec":{"minAvailable":2}}`), false},
		"a Service that goes elsewhere": {of("v1", "Service", `{"spec":{"type":"LoadBalancer"}}`, `{"spec":{"type":"ClusterIP"}}`), true},
		"an account with another login": {of("v1", "ServiceAccount", `{"metadata":{"annotations":{"role":"a"}}}`, `{"metadata":{"annotations":{"role":"b"}}}`), true},
		"settings that nobody names":    {of("v1", "ConfigMap", `{"data":{"a":"1"}}`, `{"data":{"a":"2"}}`), true},
	} {
		t.Run(name, func(t *testing.T) {
			if _, open := toldOf(t, nil, c.change); (len(open) != 0) != c.open {
				t.Errorf("not judged: %q", open)
			}
		})
	}
}

func TestOldSettingsAreKeptOnlyByAPodThatRuns(t *testing.T) {
	config := touch(t, "ConfigMap", "conf", `{"data":{"a":"1","b":"1"}}`, `{"data":{"a":"2","b":"1"}}`)
	user := func(replicas int, marks, volume, mount string) string {
		env := `"envFrom":[{"configMapRef":{"name":"conf"}}]`
		if mount != "" {
			env = `"volumeMounts":[{"name":"files",` + mount + `}]`
		}
		return fmt.Sprintf(`{"apiVersion":"apps/v1","metadata":{"name":"user","annotations":{%s}},"spec":{"replicas":%d,"template":{"spec":{"volumes":[{"name":"files",%s}],"containers":[{"name":"app",%s}]}}}}`, marks, replicas, volume, env)
	}
	const volume = `"configMap":{"name":"conf"}`
	items := `"configMap":{"name":"conf","items":[{"key":"a","path":"etc/a.yaml"},{"key":"b","path":"b.yaml"}]}`
	for name, c := range map[string]struct {
		user string
		want string
	}{
		"a variable":                       {user(1, "", volume, ""), "old"},
		"no Pod runs":                      {user(0, "", volume, ""), ""},
		"a whole volume renews itself":     {user(1, "", volume, `"mountPath":"/etc"`), "renews"},
		"one file does not":                {user(1, "", volume, `"mountPath":"/etc/a","subPath":"a"`), "old"},
		"one file of another item":         {user(1, "", volume, `"mountPath":"/etc/b","subPath":"b"`), ""},
		"one file by its path":             {user(1, "", items, `"mountPath":"/etc/a","subPath":"etc/a.yaml"`), "old"},
		"a folder of it":                   {user(1, "", items, `"mountPath":"/etc/a","subPath":"etc"`), "old"},
		"another file by its path":         {user(1, "", items, `"mountPath":"/etc/b","subPath":"b.yaml"`), ""},
		"a path that a Pod makes":          {user(1, "", volume, `"mountPath":"/etc/b","subPathExpr":"$(NAME)"`), "old"},
		"a projected one":                  {user(1, "", `"projected":{"sources":[{`+volume+`}]}`, `"mountPath":"/etc/a","subPath":"a"`), "old"},
		"a mark that asks for a restart":   {user(1, `"reloader.stakater.com/auto":"true"`, volume, ""), "may"},
		"a mark that names it":             {user(1, `"configmap.reloader.stakater.com/reload":"other, conf"`, volume, ""), "may"},
		"a mark that names something else": {user(1, `"configmap.reloader.stakater.com/reload":"other"`, volume, ""), "old"},
	} {
		t.Run(name, func(t *testing.T) {
			got, _ := toldOf(t, map[string][]string{"Deployment": {c.user}}, config)
			if kind, _, _ := strings.Cut(strings.Join(got, ","), " "); kind != c.want || len(got) > 1 {
				t.Errorf("%q, want %q", got, c.want)
			}
		})
	}
}

func TestWhatIsHeldOrOverStopsNothing(t *testing.T) {
	set := func(image, partition string) string {
		return `{"spec":{"replicas":3,"updateStrategy":{"rollingUpdate":{"partition":` + partition + `}},"template":{"spec":{"containers":[{"image":"` + image + `"}]}}}}`
	}
	got, _ := toldOf(t, nil, touch(t, "StatefulSet", "db", set("1", "3"), set("2", "3")))
	if want := []string{"waits StatefulSet/db 3 spec.updateStrategy.rollingUpdate.partition by=StatefulSet/db"}; !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
	got, _ = toldOf(t, nil, touch(t, "StatefulSet", "db", set("1", "2"), set("2", "2")))
	if len(got) != 2 || !strings.HasPrefix(got[0], "waits StatefulSet/db 2 ") || !strings.HasPrefix(got[1], "restart StatefulSet/db 1 ") {
		t.Errorf("%q", got)
	}
	for status, want := range map[string]int{`{"completionTime":"2026-01-01T00:00:00Z"}`: 0, `{"conditions":[{"type":"Failed","status":"True"}]}`: 0, `{"active":1}`: 1} {
		if got, _ := toldOf(t, nil, touch(t, "Job", "once", `{"spec":{"template":{}},"status":`+status+`}`, "")); len(got) != want {
			t.Errorf("%s: %q", status, got)
		}
	}
}

// Everything begins as not judged. Here is what no rule knows: a kind, or a field of one that has rules for others. Each
// alone in a change has to be told.
func TestWhatNoRuleHasLookedAtIsTold(t *testing.T) {
	const ingress = `"rules":[{"host":"a.example","http":{"paths":[{"path":"/","backend":{"service":{"name":"web","port":{"number":80}}}}]}}]`
	for name, c := range map[string]struct{ apiVersion, kind, before, after string }{
		"a kind that nobody invented yet":   {"future.example.com/v9", "Teleporter", `{"spec":{"to":"a"}}`, `{"spec":{"to":"b"}}`},
		"a new one of it":                   {"future.example.com/v9", "Teleporter", ``, `{"spec":{"to":"b"}}`},
		"one of it that goes":               {"future.example.com/v9", "Teleporter", `{"spec":{"to":"a"}}`, ``},
		"a field outside of spec":           {"future.example.com/v9", "Teleporter", `{"to":"a"}`, `{"to":"b"}`},
		"a label that somebody can select":  {"apps/v1", "Deployment", `{"metadata":{"labels":{"team":"a"}}}`, `{"metadata":{"labels":{"team":"b"}}}`},
		"a note at a Deployment":            {"apps/v1", "Deployment", `{"metadata":{}}`, `{"metadata":{"annotations":{"example.com/x":"y"}}}`},
		"claims of a StatefulSet":           {"apps/v1", "StatefulSet", `{"spec":{"persistentVolumeClaimRetentionPolicy":{"whenScaled":"Retain"}}}`, `{"spec":{"persistentVolumeClaimRetentionPolicy":{"whenScaled":"Delete"}}}`},
		"a policy":                          {"networking.k8s.io/v1", "NetworkPolicy", `{"spec":{"podSelector":{}}}`, `{"spec":{"podSelector":{"matchLabels":{"a":"b"}}}}`},
		"a policy that goes":                {"networking.k8s.io/v1", "NetworkPolicy", `{"spec":{}}`, ``},
		"a note at an Ingress":              {"networking.k8s.io/v1", "Ingress", `{"spec":{` + ingress + `}}`, `{"metadata":{"annotations":{"nginx.ingress.kubernetes.io/whitelist-source-range":"10.0.0.0/8"}},"spec":{` + ingress + `}}`},
		"the class of an Ingress":           {"networking.k8s.io/v1", "Ingress", `{"spec":{"ingressClassName":"a",` + ingress + `}}`, `{"spec":{"ingressClassName":"b",` + ingress + `}}`},
		"the certificate of an Ingress":     {"networking.k8s.io/v1", "Ingress", `{"spec":{"tls":[{"secretName":"a"}],` + ingress + `}}`, `{"spec":{"tls":[{"secretName":"b"}],` + ingress + `}}`},
		"another path of an Ingress":        {"networking.k8s.io/v1", "Ingress", `{"spec":{` + ingress + `}}`, `{"spec":{` + strings.Replace(ingress, `"/"`, `"/b"`, 1) + `}}`},
		"a new Ingress":                     {"networking.k8s.io/v1", "Ingress", ``, `{"spec":{` + ingress + `}}`},
		"the gateway of an HTTPRoute":       {"gateway.networking.k8s.io/v1", "HTTPRoute", `{"spec":{"parentRefs":[{"name":"a"}]}}`, `{"spec":{"parentRefs":[{"name":"b"}]}}`},
		"a filter of an HTTPRoute":          {"gateway.networking.k8s.io/v1", "HTTPRoute", `{"spec":{"rules":[{"backendRefs":[{"name":"web"}]}]}}`, `{"spec":{"rules":[{"filters":[{"type":"URLRewrite"}],"backendRefs":[{"name":"web"}]}]}}`},
		"a note at a Service":               {"v1", "Service", `{"spec":{}}`, `{"metadata":{"annotations":{"example.com/internal":"true"}},"spec":{}}`},
		"the type of a Service":             {"v1", "Service", `{"spec":{"type":"LoadBalancer"}}`, `{"spec":{"type":"ClusterIP"}}`},
		"a new balancer":                    {"v1", "Service", ``, `{"spec":{"type":"LoadBalancer"}}`},
		"what an autoscaler measures":       {"autoscaling/v2", "HorizontalPodAutoscaler", `{"spec":{"metrics":[1]}}`, `{"spec":{"metrics":[2]}}`},
		"an autoscaler of something else":   {"autoscaling/v2", "HorizontalPodAutoscaler", `{"spec":{"maxReplicas":1,"scaleTargetRef":{"kind":"Rollout","name":"x"}}}`, `{"spec":{"maxReplicas":2,"scaleTargetRef":{"kind":"Rollout","name":"x"}}}`},
		"a schedule that runs again":        {"batch/v1", "CronJob", `{"spec":{"suspend":true}}`, `{"spec":{"suspend":false}}`},
		"a Job that is let go":              {"batch/v1", "Job", `{"spec":{"suspend":true}}`, `{"spec":{"suspend":false}}`},
		"settings that nobody names":        {"v1", "ConfigMap", `{"data":{"a":"1"}}`, `{"data":{"a":"2"}}`},
		"settings that go, and nobody knew": {"v1", "ConfigMap", `{"data":{"a":"1"}}`, ``},
		"new settings that nobody names":    {"v1", "ConfigMap", ``, `{"data":{"a":"1"}}`},
		"a label at settings":               {"v1", "ConfigMap", `{"data":{}}`, `{"metadata":{"labels":{"grafana_dashboard":"1"}},"data":{}}`},
		"a Secret that is locked":           {"v1", "Secret", `{"data":{}}`, `{"data":{},"immutable":true}`},
		"a larger claim":                    {"v1", "PersistentVolumeClaim", `{"spec":{"resources":{"requests":{"storage":"1Gi"}}}}`, `{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}`},
		"a claim that goes with its data":   {"v1", "PersistentVolumeClaim", `{"spec":{}}`, ``},
		"an account with another login":     {"v1", "ServiceAccount", `{"metadata":{"annotations":{"eks.amazonaws.com/role-arn":"a"}}}`, `{"metadata":{"annotations":{"eks.amazonaws.com/role-arn":"b"}}}`},
		"other rights":                      {"rbac.authorization.k8s.io/v1", "ClusterRole", `{"rules":[1]}`, `{"rules":[2]}`},
		"another holder of rights":          {"rbac.authorization.k8s.io/v1", "RoleBinding", `{"subjects":[1]}`, `{"subjects":[2]}`},
		"a Namespace that goes":             {"v1", "Namespace", `{"spec":{}}`, ``},
		"a webhook":                         {"admissionregistration.k8s.io/v1", "ValidatingWebhookConfiguration", `{"webhooks":[1]}`, `{"webhooks":[2]}`},
	} {
		t.Run(name, func(t *testing.T) {
			it := touch(t, c.kind, "one", c.before, c.after)
			it.APIVersion = c.apiVersion
			if _, open := toldOf(t, nil, it); len(open) != 1 {
				t.Errorf("not judged: %q", open)
			}
		})
	}
	// A hook can do anything, and what the API server did not try is a guess.
	a := AffectsOf(nil)
	a.Hook("batch/Job//migrate")
	if got := fmt.Sprint(a.Answer(nil, noOwner)["notJudged"]); got != "[map[id:batch/Job//migrate more:0 why:hook]]" {
		t.Error(got)
	}
	guess := touch(t, "Deployment", "web", `{"spec":{"replicas":1,"template":{}}}`, `{"spec":{"replicas":1,"template":{},"revisionHistoryLimit":2}}`)
	if _, open := toldOf(t, nil, guess); len(open) != 0 {
		t.Errorf("%q", open)
	}
	guess.Sure = false
	if _, open := toldOf(t, nil, guess); len(open) != 1 || open[0] != "Deployment/web tried" {
		t.Errorf("%q", open)
	}
}

// One part that has an effect does not make another one judged.
func TestEachPartIsJudgedAlone(t *testing.T) {
	got, open := toldOf(t, map[string][]string{"Pod": {podNamed("web-1", "web", "http")}},
		touch(t, "Service", "web", `{"spec":{"selector":{"app":"web"}}}`, `{"spec":{"selector":{"app":"wep"},"sessionAffinity":"ClientIP"}}`))
	if len(got) != 1 || !strings.HasPrefix(got[0], "pods ") || !slices.Equal(open, []string{"Service/web rule"}) {
		t.Errorf("%q %q", got, open)
	}
}

func TestWhatStopsWorkingIsTold(t *testing.T) {
	const service = `{"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`
	ingress := func(hosts ...string) string {
		var rules []string
		for _, host := range hosts {
			rules = append(rules, `{"host":"`+host+`","http":{"paths":[{"path":"/","backend":{"service":{"name":"web","port":{"number":80}}}}]}}`)
		}
		return `{"apiVersion":"networking.k8s.io/v1","metadata":{"name":"theirs"},"spec":{"rules":[` + strings.Join(rules, ",") + `]}}`
	}
	route := `{"spec":{"hostnames":["a.example"],"rules":[{"backendRefs":[{"name":"web","port":80}]}]}}`
	front := touch(t, "Service", "web", service, service)
	scaler := `{"spec":{"maxReplicas":3,"scaleTargetRef":{"apiVersion":"apps/v1","kind":"Deployment","name":"web"}}}`
	web := webOf("1", `,"replicas":2`)
	routes := touch(t, "HTTPRoute", "web", route, "")
	routes.APIVersion = "gateway.networking.k8s.io/v1"
	for name, c := range map[string]struct {
		change []Touched
		live   map[string][]string
		want   []string
		open   string
	}{
		"the only Ingress goes":            {[]Touched{front, touch(t, "Ingress", "web", ingress("a.example"), "")}, nil, []string{"unreached Service/web 1 spec.rules[0] by=Ingress/web"}, ""},
		"one of its hosts goes":            {[]Touched{front, touch(t, "Ingress", "web", ingress("a.example", "b.example"), ingress("a.example"))}, nil, []string{"unreached Service/web 1 spec.rules[1] by=Ingress/web"}, ""},
		"another Ingress has the host":     {[]Touched{front, touch(t, "Ingress", "web", ingress("a.example"), "")}, map[string][]string{"Ingress": {ingress("a.example")}}, nil, ""},
		"another Ingress has another host": {[]Touched{front, touch(t, "Ingress", "web", ingress("a.example"), "")}, map[string][]string{"Ingress": {ingress("b.example")}}, []string{"unreached Service/web 1 spec.rules[0] by=Ingress/web"}, ""},
		"nobody may list the others":       {[]Touched{front, touch(t, "Ingress", "web", ingress("a.example"), "")}, map[string][]string{"Ingress": {}}, nil, "Ingress/web list"},
		"its Service goes too":             {[]Touched{touch(t, "Ingress", "web", ingress("a.example"), ""), touch(t, "Service", "web", service, "")}, nil, nil, "Service/web beyond"},
		"the only HTTPRoute goes":          {[]Touched{front, routes}, nil, []string{"unreached Service/web 1 spec.rules[0] by=HTTPRoute/web"}, ""},
		"an autoscaler goes":               {[]Touched{touch(t, "Deployment", "web", web, web), touch(t, "HorizontalPodAutoscaler", "web", scaler, "")}, nil, []string{"unscaled Deployment/web 1 spec.scaleTargetRef by=HorizontalPodAutoscaler/web"}, ""},
		"an autoscaler goes with its work": {[]Touched{touch(t, "Deployment", "web", web, ""), touch(t, "HorizontalPodAutoscaler", "web", scaler, "")}, nil, []string{"stop Deployment/web 2 metadata.ownerReferences by=Deployment/web"}, ""},
		"a schedule goes":                  {[]Touched{touch(t, "CronJob", "report", `{"spec":{}}`, "")}, nil, []string{"idle CronJob/report 1 metadata.ownerReferences by=CronJob/report"}, ""},
		"a schedule is suspended":          {[]Touched{touch(t, "CronJob", "report", `{"spec":{"suspend":false}}`, `{"spec":{"suspend":true}}`)}, nil, []string{"idle CronJob/report 1 spec.suspend by=CronJob/report"}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			got, open := toldOf(t, c.live, c.change...)
			if !slices.Equal(got, c.want) || strings.Join(open, ",") != c.open {
				t.Errorf("%q\nwant %q\nnot judged %q", got, c.want, open)
			}
		})
	}
}

// Settings that somebody reads are judged by who reads them.
func TestSettingsAreJudgedByTheirReaders(t *testing.T) {
	conf := touch(t, "ConfigMap", "conf", `{"data":{"a":"1"}}`, `{"data":{"a":"2"}}`)
	tls := touch(t, "Secret", "cert", `{"data":{"tls.crt":"1"}}`, `{"data":{"tls.crt":"2"}}`)
	shows := `{"spec":{"tls":[{"secretName":"cert"}]}}`
	hashed := func(name string) string {
		return `{"spec":{"template":{"spec":{"containers":[{"name":"app","envFrom":[{"configMapRef":{"name":"` + name + `"}}]}]}}}}`
	}
	for name, c := range map[string]struct {
		change []Touched
		open   string
	}{
		"a workload that restarts with them": {[]Touched{conf, touch(t, "Deployment", "web", webOf("1", ""), webOf("2", ""))}, ""},
		"a certificate that visitors see":    {[]Touched{tls, touch(t, "Ingress", "web", shows, shows)}, "Secret/cert rule"},
		"a name with a hash":                 {[]Touched{touch(t, "ConfigMap", "c-1", `{"data":{"a":"1"}}`, ""), touch(t, "ConfigMap", "c-2", "", `{"data":{"a":"2"}}`), touch(t, "Deployment", "web", hashed("c-1"), hashed("c-2"))}, ""},
	} {
		if _, open := toldOf(t, nil, c.change...); strings.Join(open, ",") != c.open {
			t.Errorf("%s: %q", name, open)
		}
	}
}

// The labels of a live Pod can be more than its template says, and the same as those of somebody else.
func TestAPodIsOneOfAWorkloadByItsOwner(t *testing.T) {
	mesh := func(value string) string {
		return `{"spec":{"selector":{"app":"web","mesh":"on"},"ports":[{"port":` + value + `}]}}`
	}
	marked := strings.Replace(podNamed("web-1", "web", "http"), `"app":"web"`, `"app":"web","mesh":"on"`, 1)
	plain := `{"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`
	alone := `{"metadata":{"name":"alone","labels":{"app":"web","run":"web"}},"status":{"phase":"Running"}}`
	web, other := runs(`"app":"web"`, "http", 1), strings.Replace(runs(`"app":"web"`, "http", 1), `"web:1"`, `"web:2"`, 1)
	for name, c := range map[string]struct {
		service, serviceNext, next string
		pods                       []string
		want, open                 string
	}{
		"the Service selects a label that a webhook adds, and the workload goes": {mesh("80"), mesh("80"), "", []string{marked}, "pods", ""},
		"the Service begins to select it":                                        {plain, mesh("80"), other, []string{marked}, "", ""},
		"and the Pods get other labels":                                          {mesh("80"), mesh("80"), strings.Replace(other, `{"app":"web"}}`, `{"app":"web","new":"1"}}`, 1), []string{marked}, "", "Deployment/web rule"},
		"a Pod made by hand stays":                                               {plain, plain, "", []string{podNamed("web-1", "web", "http"), alone}, "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			got, open := toldOf(t, map[string][]string{"Pod": c.pods}, touch(t, "Service", "web", c.service, c.serviceNext), touch(t, "Deployment", "web", web, c.next))
			said := ""
			for _, text := range got {
				if kind, rest, _ := strings.Cut(text, " "); strings.HasPrefix(rest, "Service/") {
					said = kind
				}
			}
			if said != c.want || strings.Join(open, ",") != c.open {
				t.Errorf("%q, want %q, not judged %q", got, c.want, open)
			}
		})
	}
	// The container leaves the number that the Service leads to.
	_, open := toldOf(t, map[string][]string{"Pod": {podNamed("web-1", "web", "http")}}, touch(t, "Service", "web", `{"spec":{"selector":{"app":"web"},"ports":[{"port":80,"targetPort":8080}]}}`, `{"spec":{"selector":{"app":"web"},"ports":[{"port":80,"targetPort":8080}]}}`),
		touch(t, "Deployment", "web", web, strings.Replace(web, "8080", "9090", 1)))
	if !slices.Equal(open, []string{"Deployment/web rule"}) {
		t.Errorf("%q", open)
	}
}

// A label that only names the chart touches nobody, unless a selector uses it.
func TestTheLabelOfAChartCountsWhereASelectorNamesIt(t *testing.T) {
	const label = `"app":"web","helm.sh/chart":"web-%d"`
	one, two := fmt.Sprintf(label, 1), fmt.Sprintf(label, 2)
	pod := strings.Replace(podNamed("web-1", "web", "http"), `"app":"web"`, one, 1)
	web := touch(t, "Deployment", "web", runs(one, "http", 1), runs(two, "http", 1))
	by := func(labels string) string { return `{"spec":{"selector":{` + labels + `},"ports":[{"port":80}]}}` }
	picks := `{"apiVersion":"policy/v1","metadata":{"name":"theirs"},"spec":{"selector":{"matchLabels":{"helm.sh/chart":"web-1"}}}}`
	lets := `{"apiVersion":"networking.k8s.io/v1","metadata":{"name":"theirs"},"spec":{"ingress":[{"from":[{"podSelector":{"matchExpressions":[{"key":"helm.sh/chart","operator":"Exists"}]}}]}]}}`
	monitor := touch(t, "ServiceMonitor", "web", `{"spec":{"selector":{"matchLabels":{"helm.sh/chart":"web-1"}}}}`, `{"spec":{"selector":{"matchLabels":{"helm.sh/chart":"web-1"}}}}`)
	monitor.APIVersion = "monitoring.coreos.com/v1"
	named := touch(t, "Service", "web", `{"metadata":{"labels":{"helm.sh/chart":"web-1"}},"spec":{"type":"ClusterIP"}}`, `{"metadata":{"labels":{"helm.sh/chart":"web-2"}},"spec":{"type":"ClusterIP"}}`)
	for name, c := range map[string]struct {
		change []Touched
		live   map[string][]string
		want   string
		open   string
	}{
		"nobody names it":                   {[]Touched{web, touch(t, "Service", "web", by(`"app":"web"`), by(`"app":"web"`))}, nil, "", ""},
		"a Service names the old one":       {[]Touched{web, touch(t, "Service", "web", by(one), by(one))}, nil, "pods", ""},
		"a Service goes with it":            {[]Touched{web, touch(t, "Service", "web", by(one), by(two))}, nil, "spare", ""},
		"a budget of somebody else":         {[]Touched{web}, map[string][]string{"PodDisruptionBudget": {picks}}, "", "Deployment/web rule"},
		"a policy of somebody else":         {[]Touched{web}, map[string][]string{"NetworkPolicy": {lets}}, "", "Deployment/web rule"},
		"a custom object, and its Services": {[]Touched{named, monitor}, nil, "", "Service/web rule"},
		"the label of a Service alone":      {[]Touched{named}, nil, "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			live := map[string][]string{"Pod": {pod}}
			for kind, items := range c.live {
				live[kind] = items
			}
			got, open := toldOf(t, live, c.change...)
			said := ""
			for _, text := range got {
				if kind, rest, _ := strings.Cut(text, " "); strings.HasPrefix(rest, "Service/") {
					said = kind
				}
			}
			if said != c.want || strings.Join(open, ",") != c.open {
				t.Errorf("%q, want %q, not judged %q", got, c.want, open)
			}
		})
	}
}
