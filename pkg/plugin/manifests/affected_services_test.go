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
	return fmt.Sprintf(`{"metadata":{"name":%q,"labels":{"app":%q,"pod-template-hash":"x"}},"spec":{"containers":[{"name":"app","ports":[{"name":%q}]}]},"status":{"phase":"Running"}}`, name, app, port)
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
		"a policy, whatever changes":    {of("networking.k8s.io/v1", "NetworkPolicy", fmt.Sprintf(labels, 1, "x"), fmt.Sprintf(labels, 2, "x")), true},
		"a role that gets other rules":  {of("rbac.authorization.k8s.io/v1", "Role", `{"rules":[1]}`, `{"rules":[2]}`), true},
		"a role with another label":     {of("rbac.authorization.k8s.io/v1", "Role", fmt.Sprintf(labels, 1, "rules"), fmt.Sprintf(labels, 2, "rules")), false},
		"a ReplicaSet":                  {of("apps/v1", "ReplicaSet", `{"spec":{"replicas":1}}`, `{"spec":{"replicas":2}}`), true},
		"a budget":                      {of("policy/v1", "PodDisruptionBudget", `{"spec":{"minAvailable":1}}`, `{"spec":{"minAvailable":2}}`), false},
		"a Service that goes elsewhere": {of("v1", "Service", `{"spec":{"type":"LoadBalancer"}}`, `{"spec":{"type":"ClusterIP"}}`), true},
		"an account with another login": {of("v1", "ServiceAccount", `{"metadata":{"annotations":{"role":"a"}}}`, `{"metadata":{"annotations":{"role":"b"}}}`), true},
		"settings that nobody uses":     {of("v1", "ConfigMap", `{"data":{"a":"1"}}`, `{"data":{"a":"2"}}`), false},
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
