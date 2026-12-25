package operate

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/release/common"
)

func roleOf(kind, name, rules string) string {
	return "---\napiVersion: rbac.authorization.k8s.io/v1\nkind: " + kind + "\nmetadata: {name: " + name + "}\nrules: [" + rules + "]\n"
}

func binds(kind, name, to, subjects string) string {
	return "---\napiVersion: rbac.authorization.k8s.io/v1\nkind: " + kind + "\nmetadata: {name: " + name + "}\nroleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: " + to + "}\nsubjects: [" + subjects + "]\n"
}

func podOf(spec string) string {
	return "---\napiVersion: v1\nkind: Pod\nmetadata: {name: x}\nspec: {" + spec + "}\n"
}

const (
	rolesAt = "/apis/rbac.authorization.k8s.io/v1/clusterroles/"
	account = "{kind: ServiceAccount, name: sa}"
)

func (l lab) role(name string, rules ...map[string]any) {
	l.put(rolesAt+name, func(o map[string]any) {
		o["apiVersion"], o["kind"], o["metadata"] = rbac+"/v1", "ClusterRole", map[string]any{"name": name, "uid": name}
		all := make([]any, len(rules))
		for i, r := range rules {
			all[i] = r
		}
		o["rules"] = all
	})
}

func (l lab) hides(resource, name string) {
	l.deny = func(verb, of, which string) bool { return verb == "get" && of == resource && which == name }
}

func ruleOf(group, resource string, verbs ...any) map[string]any {
	return map[string]any{"apiGroups": []any{group}, "resources": []any{resource}, "verbs": verbs}
}

// told_ is what a plan says of the rights of its objects, in one line.
func told_(plan map[string]any) string {
	reach := plan["reach"].(map[string]any)
	var out []string
	for _, r := range reach["rights"].([]any) {
		r := r.(map[string]any)
		out = append(out, fmt.Sprintf("%v %v %v%v", r["name"], r["clusterWide"], r["grants"], r["to"]))
	}
	for _, u := range reach["unknown"].([]any) {
		u := u.(map[string]any)
		out = append(out, fmt.Sprint(u["name"], " unknown ", u["why"]))
	}
	for _, id := range reach["otherNamespaces"].([]any) {
		out = append(out, "elsewhere "+id.(string))
	}
	return strings.Join(out, "; ")
}

func TestEveryRightIsTold(t *testing.T) {
	for name, c := range map[string]struct{ text, want string }{
		"admin everywhere":        {binds("ClusterRoleBinding", "x", "admin", account), "ClusterRoleBinding/x true [admin secrets workloads][ServiceAccount/shop/sa]"},
		"edit everywhere":         {binds("ClusterRoleBinding", "x", "edit", account), "ClusterRoleBinding/x true [edit workloads][ServiceAccount/shop/sa]"},
		"edit in the namespace":   {binds("RoleBinding", "x", "edit", account), "RoleBinding/x false [edit workloads][ServiceAccount/shop/sa]"},
		"a role of the cluster":   {binds("ClusterRoleBinding", "x", "operator", account), "ClusterRoleBinding/x true [secrets][ServiceAccount/shop/sa]"},
		"a system role":           {binds("ClusterRoleBinding", "x", "system:aggregator", account), "ClusterRoleBinding/x true [escalate][ServiceAccount/shop/sa]"},
		"a harmless role":         {binds("ClusterRoleBinding", "x", "modest", account), ""},
		"a role that is missing":  {binds("ClusterRoleBinding", "x", "nowhere", account), "ClusterRoleBinding/x unknown role"},
		"a role nobody may read":  {binds("ClusterRoleBinding", "x", "hidden", account), "ClusterRoleBinding/x unknown role"},
		"everybody is admin":      {binds("ClusterRoleBinding", "x", "cluster-admin", "{kind: Group, name: 'system:unauthenticated'}"), "ClusterRoleBinding/x true [admin][Group/system:unauthenticated]"},
		"adds to a built-in role": {strings.Replace(roleOf("ClusterRole", "x", "{apiGroups: [x.test], resources: [keys], verbs: [get]}"), "{name: x}", "{name: x, labels: {rbac.authorization.k8s.io/aggregate-to-view: 'true'}}", 1), "ClusterRole/x true [aggregated][]"},
		"all verbs on accounts":   {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [serviceaccounts, users, groups], verbs: ['*']}"), "ClusterRole/x true [impersonate][]"},
		"impersonates":            {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [users], verbs: [impersonate]}"), "ClusterRole/x true [impersonate][]"},
		"makes tokens":            {roleOf("Role", "x", "{apiGroups: [''], resources: [serviceaccounts/token], verbs: [create]}"), "Role/x false [tokens][]"},
		"all of the core group":   {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: ['*'], verbs: ['*']}"), "ClusterRole/x true [write secrets writesSecrets workloads exec proxy tokens impersonate nodes configMaps namespaces volumes][]"},
		"a named Secret":          {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [secrets], resourceNames: [root], verbs: [get]}"), "ClusterRole/x true [namedSecret][]"},
		"writes Secrets":          {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [secrets], verbs: [patch]}"), "ClusterRole/x true [writesSecrets][]"},
		"ephemeral containers":    {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [pods/ephemeralcontainers], verbs: [patch]}"), "ClusterRole/x true [exec][]"},
		"approves certificates":   {roleOf("ClusterRole", "x", "{apiGroups: [certificates.k8s.io], resources: [certificatesigningrequests/approval, signers], verbs: [update, approve]}"), "ClusterRole/x true [certificates][]"},
		"makes volumes":           {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [persistentvolumes], verbs: [create]}"), "ClusterRole/x true [volumes][]"},
		"admission policies":      {roleOf("ClusterRole", "x", "{apiGroups: [admissionregistration.k8s.io], resources: [mutatingadmissionpolicies], verbs: [create]}"), "ClusterRole/x true [webhooks][]"},
		"role for API services":   {roleOf("ClusterRole", "x", "{apiGroups: [apiregistration.k8s.io], resources: [apiservices], verbs: [update]}"), "ClusterRole/x true [apiServices][]"},
		"role for definitions":    {roleOf("ClusterRole", "x", "{apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [update]}"), "ClusterRole/x true [definitions][]"},
		"binds":                   {roleOf("ClusterRole", "x", "{apiGroups: [rbac.authorization.k8s.io], resources: [clusterroles], verbs: [bind]}"), "ClusterRole/x true [escalate][]"},
		"everything":              {roleOf("ClusterRole", "x", "{apiGroups: ['*'], resources: ['*'], verbs: ['*']}"), "ClusterRole/x true [everything][]"},
		"filled by labels":        {strings.Replace(roleOf("ClusterRole", "x", ""), "rules:", "aggregationRule: {clusterRoleSelectors: [{matchLabels: {a: b}}]}\nrules:", 1), "ClusterRole/x true [escalate][]"},
		"execs":                   {roleOf("Role", "x", "{apiGroups: [''], resources: [pods/exec], verbs: [create]}"), "Role/x false [exec][]"},
		"reaches nodes":           {roleOf("ClusterRole", "x", "{apiGroups: [''], resources: [nodes/proxy], verbs: [get]}"), "ClusterRole/x true [nodes][]"},
		"a webhook":               {"---\napiVersion: admissionregistration.k8s.io/v1\nkind: ValidatingWebhookConfiguration\nmetadata: {name: x}\nwebhooks: []\n", "ValidatingWebhookConfiguration/x true [webhooks][]"},
		"a volume of the node":    {"---\napiVersion: v1\nkind: PersistentVolume\nmetadata: {name: x}\nspec: {hostPath: {path: /}}\n", "PersistentVolume/x true [hostPath][]"},
		"owns the node":           {podOf("hostPID: true, containers: [{name: x, image: x, securityContext: {privileged: true, capabilities: {add: [SYS_ADMIN]}}}], volumes: [{name: h, hostPath: {path: /}}]"), "Pod/x false [privileged hostNamespaces hostPath capabilities][]"},
		"modest capabilities":     {podOf("containers: [{name: x, image: x, securityContext: {capabilities: {add: [NET_BIND_SERVICE], drop: [ALL]}}}]"), ""},
		"in a first container":    {podOf("initContainers: [{name: i, image: x, securityContext: {privileged: true}}], containers: [{name: x, image: x}]"), "Pod/x false [privileged][]"},
		"another account":         {podOf("serviceAccountName: operator, containers: [{name: x, image: x}]"), "Pod/x false [otherAccount][]"},
		"an account of the chart": {podOf("serviceAccountName: sa, containers: [{name: x, image: x}]") + "---\napiVersion: v1\nkind: ServiceAccount\nmetadata: {name: sa}\n", ""},
		"another Secret":          {podOf("containers: [{name: x, image: x}], volumes: [{name: h, secret: {secretName: root}}]"), "Pod/x false [otherSecret][]"},
		"another Secret in env":   {podOf("containers: [{name: x, image: x, env: [{name: A, valueFrom: {secretKeyRef: {name: root, key: k}}}]}]"), "Pod/x false [otherSecret][]"},
		"another Secret as env":   {podOf("containers: [{name: x, image: x, envFrom: [{secretRef: {name: root}}]}]"), "Pod/x false [otherSecret][]"},
		"another projected one":   {podOf("containers: [{name: x, image: x}], volumes: [{name: h, projected: {sources: [{secret: {name: root}}]}}]"), "Pod/x false [otherSecret][]"},
		"a Secret of the chart":   {podOf("containers: [{name: x, image: x}], volumes: [{name: h, secret: {secretName: own}}]") + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: own}\n", ""},
		"a token of somebody":     {"---\napiVersion: v1\nkind: Secret\nmetadata: {name: x, annotations: {kubernetes.io/service-account.name: operator}}\ntype: kubernetes.io/service-account-token\n", "Secret/x false [tokens][]"},
		"in a CronJob":            {"---\napiVersion: batch/v1\nkind: CronJob\nmetadata: {name: x}\nspec: {schedule: '* * * * *', jobTemplate: {spec: {template: {spec: {hostNetwork: true, containers: [{name: x, image: x}]}}}}}\n", "CronJob/x false [hostNamespaces][]"},
		"another namespace":       {"---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: x, namespace: kube-system}\n", "elsewhere /ConfigMap/kube-system/x"},
		"a hook":                  {"---\napiVersion: v1\nkind: Pod\nmetadata: {name: x, annotations: {helm.sh/hook: post-install}}\nspec: {hostPID: true, containers: [{name: x, image: x}]}\n", "Pod/x false [hostNamespaces][]"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newInstallLab(t, map[string]string{"web/templates/x.yaml": c.text})
			l.role("admin", ruleOf("", "secrets", "get"), ruleOf("apps", "deployments", "create"))
			l.role("edit", ruleOf("apps", "deployments", "create"))
			l.role("operator", ruleOf("", "secrets", "list"))
			l.role("modest", ruleOf("apps", "deployments", "get"))
			l.role("hidden", ruleOf("*", "*", "*"))
			l.role("system:aggregator", ruleOf(rbac, "clusterroles", "escalate"))
			l.hides("clusterroles", "hidden")
			plan := l.plans(installOptions(), "")
			expect(t, told_(plan), c.want)
			for id, word := range map[string]string{"wideRights": " [", "notJudged": " unknown ", "otherNamespaces": "elsewhere "} {
				if slices.Contains(warned(plan), id) != strings.Contains(c.want, word) {
					t.Errorf("%s: %v", id, warned(plan))
				}
			}
		})
	}
}

func TestWhatAnOperatorMakesIsNotKnown(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/crds/w.yaml": widgets, "web/templates/x.yaml": "apiVersion: x.test/v1\nkind: Widget\nmetadata: {name: x}\n"})
	expect(t, told_(l.plans(installOptions(), "")), "Widget/x unknown operator")
}

// An upgrade and a rollback tell what is new, and not what the release could do before.
func TestRightsThatGrow(t *testing.T) {
	reads := roleOf("ClusterRole", "reads", "{apiGroups: [''], resources: [secrets], verbs: [get]}")
	bound := reads + binds("ClusterRoleBinding", "x", "reads", account)
	for name, c := range map[string]struct{ from, to, want string }{
		"the same":           {bound, bound, ""},
		"fewer":              {bound, reads, ""},
		"a new role":         {"", reads, "ClusterRole/reads true [secrets][]"},
		"more verbs":         {bound, strings.Replace(bound, "[get]", "[get, patch]", 1), "ClusterRole/reads true [secrets writesSecrets][ServiceAccount/shop/sa]"},
		"other rules":        {bound, strings.Replace(bound, "[get]", "[get, list]", 1), "ClusterRole/reads true [secrets][ServiceAccount/shop/sa]"},
		"another subject":    {bound, strings.Replace(bound, account, account+", {kind: User, name: eve}", 1), "ClusterRole/reads true [secrets][ServiceAccount/shop/sa User/eve]"},
		"from one namespace": {reads + binds("RoleBinding", "one", "reads", account), reads + binds("RoleBinding", "one", "reads", account) + binds("ClusterRoleBinding", "x", "reads", account), "ClusterRole/reads true [secrets][ServiceAccount/shop/sa]"},
		"a Pod that grows":   {podOf("hostPID: true, containers: [{name: x, image: x}]"), podOf("hostPID: true, containers: [{name: x, image: x, securityContext: {privileged: true}}]"), "Pod/x false [privileged hostNamespaces][]"},
		"another image":      {podOf("hostPID: true, containers: [{name: x, image: x}]"), podOf("hostPID: true, containers: [{name: x, image: y}]"), ""},
		"another namespace":  {"", "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: x, namespace: kube-system}\n", "elsewhere /ConfigMap/kube-system/x"},
	} {
		t.Run(name, func(t *testing.T) {
			back := lab{newAPI(t), New()}
			back.record(1, common.StatusSuperseded, first+c.to)
			back.record(2, common.StatusDeployed, second+c.from)
			back.install(second + c.from)
			plan := back.planned(options())
			expect(t, told_(plan), c.want)
			if given, ok := plan["execute"].(map[string]any); ok {
				said, _ := given["input"].(map[string]any)["rights"].(string)
				expect(t, said != "", c.want != "")
			}
		})
	}
	up := newUpgradeLab(t, map[string]string{"web/templates/x.yaml": reads})
	plan := up.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{told_(plan), input(t, plan)["rights"]}, []any{"ClusterRole/reads true [secrets][]", "More rights with ClusterRole/reads"})
}
