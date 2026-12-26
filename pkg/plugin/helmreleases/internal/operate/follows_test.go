package operate

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// What an upgrade does with what holds data, in one line for each pair of versions.
func TestAnUpgradeSaysWhatItDoesWithData(t *testing.T) {
	object := func(api, kind, name, notes, rest string) string {
		return "---\napiVersion: " + api + "\nkind: " + kind + "\nmetadata: {name: " + name + ", annotations: {" + notes + "}}\n" + rest + "\n"
	}
	claim := func(name, notes, more, size string) string {
		return object("v1", "PersistentVolumeClaim", name, notes, "spec: {accessModes: [ReadWriteOnce], "+more+"resources: {requests: {storage: "+size+"}}}")
	}
	set := func(name, more, size string) string {
		return object("apps/v1", "StatefulSet", name, "", "spec: {"+more+"serviceName: a, selector: {matchLabels: {a: b}}, template: {spec: {containers: [{name: a, image: a}]}}, volumeClaimTemplates: [{metadata: {name: data}, spec: {resources: {requests: {storage: "+size+"}}}}]}")
	}
	hook := func(on string) string { return "helm.sh/hook: '" + on + "'" }
	policy := func(when string) string { return "persistentVolumeClaimRetentionPolicy: {" + when + ": Delete}, " }
	const keep = "helm.sh/resource-policy: keep"
	plain := claim("f", "", "", "1Gi")
	definition := "spec: {group: x.test, scope: Namespaced, names: {kind: DB}, versions: [{name: v1, served: true}]}"
	unless := func(kind, name, body string) string {
		return "{{ if not (lookup \"v1\" \"" + kind + "\" .Release.Namespace \"" + name + "\") }}\n" + body + "{{ end }}"
	}
	config := object("v1", "ConfigMap", "c", "", "data: {a: b}")
	secret := object("v1", "Secret", "key", "", "stringData: {a: b}")
	closed := func(value string) string {
		return object("v1", "Secret", "key", "", "immutable: true\nstringData: {a: "+value+"}")
	}
	definitions := "crds:" + object("apiextensions.k8s.io/v1", "CustomResourceDefinition", "dbs.x.test", "", definition)
	job := func(more, image string) string {
		return object("batch/v1", "Job", "j", "", "spec: {"+more+"template: {spec: {containers: [{name: a, image: "+image+"}]}}}")
	}
	binding := func(role string) string {
		return object("rbac.authorization.k8s.io/v1", "RoleBinding", "b", "", "roleRef: {kind: Role, name: "+role+"}")
	}
	for name, one := range map[string]struct{ from, to, want string }{
		"goes":                                 {plain, "", "deleted PersistentVolumeClaim f"},
		"kept":                                 {claim("f", keep, "", "1Gi"), "", "left PersistentVolumeClaim f"},
		"marked too late":                      {plain, claim("f", keep, "", "1Gi"), ""},
		"to another namespace":                 {plain, strings.Replace(plain, "{name:", "{namespace: other, name:", 1), "deleted PersistentVolumeClaim f"},
		"to a StatefulSet with its name":       {claim("data-db", "", "", "1Gi"), set("db", "", "1Gi"), "deleted PersistentVolumeClaim data-db"},
		"to a hook of the install":             {plain, claim("f", hook("pre-install"), "", "1Gi"), "deleted PersistentVolumeClaim f"},
		"only with an install":                 {plain, "{{ if .Release.IsInstall }}\n" + plain + "{{ end }}", "deleted PersistentVolumeClaim f"},
		"only with an upgrade":                 {"", "{{ if .Release.IsUpgrade }}\n" + plain + "{{ end }}", ""},
		"only when the cluster has none":       {plain, unless("PersistentVolumeClaim", "f", plain), "deleted PersistentVolumeClaim f"},
		"both only when the cluster has none":  {unless("PersistentVolumeClaim", "f", plain), unless("PersistentVolumeClaim", "f", plain), "deleted PersistentVolumeClaim f"},
		"what another claim decides":           {plain, unless("PersistentVolumeClaim", "other", plain), "unknown PersistentVolumeClaim other asks"},
		"what its own Secret decides":          {secret + plain, secret + "{{ if lookup \"v1\" \"Secret\" .Release.Namespace \"key\" }}\n" + plain + "{{ end }}", ""},
		"what its own ConfigMap says by then":  {config + plain, config + "{{ if not (dig \"data\" \"moved\" \"\" (lookup \"v1\" \"ConfigMap\" .Release.Namespace \"c\")) }}\n" + plain + "{{ end }}", "unknown  templates/a.yaml asks"},
		"a claim in a List":                    {plain, "{{ if not (lookup \"v1\" \"Secret\" \"x\" \"y\") }}\napiVersion: v1\nkind: List\nitems:\n- kind: PersistentVolumeClaim\n  apiVersion: v1\n  metadata: {name: f}\n  spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}\n{{ end }}", "unknown  templates/a.yaml asks"},
		"what a Secret of others decides":      {plain, unless("Secret", "other", plain), "unknown  templates/a.yaml asks"},
		"the namespace of the release":         {plain, "{{ if lookup \"v1\" \"Namespace\" \"\" .Release.Namespace }}\n" + plain + "{{ end }}", ""},
		"a Secret that goes":                   {secret, "", "unknown Secret key"},
		"what only an upgrade made":            {"{{ if .Release.IsUpgrade }}\n" + plain + "{{ end }}", "", "deleted PersistentVolumeClaim f"},
		"unless it is bound":                   {plain, "{{ $c := lookup \"v1\" \"PersistentVolumeClaim\" .Release.Namespace \"f\" }}{{ if ne (dig \"status\" \"phase\" \"\" $c) \"Bound\" }}\n" + plain + "{{ end }}", "unknown PersistentVolumeClaim f asks"},
		"unless another namespace has it":      {plain, "{{ if not (lookup \"v1\" \"PersistentVolumeClaim\" \"backup\" \"f\") }}\n" + plain + "{{ end }}", "unknown PersistentVolumeClaim backup/f asks"},
		"of the second revision only":          {secret + "{{ if lookup \"v1\" \"Secret\" .Release.Namespace \"key\" }}\n" + plain + "{{ end }}", secret, "deleted PersistentVolumeClaim f"},
		"when none is there or it is its own":  {plain, "{{ $c := lookup \"v1\" \"PersistentVolumeClaim\" .Release.Namespace \"f\" }}{{ if or (not $c) (eq (index $c.metadata.annotations \"meta.helm.sh/release-name\") .Release.Name) }}\n" + plain + "{{ end }}", "unknown PersistentVolumeClaim f asks"},
		"by the number of copies":              {set("db", "replicas: 3, ", "1Gi"), "{{ $s := lookup \"apps/v1\" \"StatefulSet\" .Release.Namespace \"db\" }}{{ if gt (int $s.spec.replicas) 2 }}\n" + set("db", "replicas: 3, ", "1Gi") + "{{ end }}", "unknown StatefulSet db asks"},
		"a definition that becomes a template": {definitions, object("apiextensions.k8s.io/v1", "CustomResourceDefinition", "dbs.x.test", "", definition), "new CustomResourceDefinition dbs.x.test owner"},
		"a hook that becomes a template":       {claim("f", hook("pre-install"), "", "1Gi"), plain, "new PersistentVolumeClaim f owner"},
		"a closed Secret":                      {closed("a"), closed("b"), "new Secret key stringData"},
		"a Secret that is closed now":          {secret, closed("b"), ""},
		"a hook of each upgrade":               {claim("f", hook("pre-install,pre-upgrade"), "", "1Gi"), claim("f", hook("pre-install,pre-upgrade"), "", "1Gi"), "deleted PersistentVolumeClaim f"},
		"a hook that is not made anew":         {claim("f", hook("pre-install"), "", "1Gi"), claim("f", hook("pre-install"), "", "1Gi"), ""},
		"a hook that goes":                     {claim("f", hook("pre-install"), "", "1Gi"), "", "left PersistentVolumeClaim f"},
		"a hook that is gone already":          {claim("f", hook("pre-install")+", helm.sh/hook-delete-policy: hook-succeeded", "", "1Gi"), "", ""},
		"another class":                        {claim("f", "", "storageClassName: a, ", "1Gi"), claim("f", "", "storageClassName: b, ", "1Gi"), "new PersistentVolumeClaim f storageClassName"},
		"smaller":                              {claim("f", "", "", "2Gi"), plain, "new PersistentVolumeClaim f size"},
		"larger":                               {plain, claim("f", "", "", "2Gi"), ""},
		"a namespace":                          {object("v1", "Namespace", "ns", "", ""), "", "deleted Namespace ns"},
		"a definition of a template":           {object("apiextensions.k8s.io/v1", "CustomResourceDefinition", "dbs.x.test", "", definition), "", "deleted CustomResourceDefinition dbs.x.test"},
		"a database of an operator":            {object("postgresql.cnpg.io/v1", "Cluster", "db", "", ""), "", "unknown Cluster db"},
		"a rule of Prometheus":                 {object("monitoring.coreos.com/v1", "PrometheusRule", "r", "", ""), "", ""},
		"a volume":                             {object("v1", "PersistentVolume", "v", "", ""), "", "unknown PersistentVolume v"},
		"a ConfigMap":                          {object("v1", "ConfigMap", "c", "", ""), "", ""},
		"a StatefulSet renamed":                {set("db", "", "1Gi"), set("main", "", "1Gi"), "left StatefulSet db"},
		"a StatefulSet that takes its claims":  {set("db", policy("whenDeleted"), "1Gi"), "", "deleted StatefulSet db"},
		"to be made anew":                      {set("db", "", "1Gi"), set("db", "podManagementPolicy: Parallel, ", "1Gi"), "new StatefulSet db podManagementPolicy"},
		"to be made anew, with its claims":     {set("db", policy("whenDeleted"), "1Gi"), set("db", "podManagementPolicy: Parallel, "+policy("whenDeleted"), "1Gi"), "new StatefulSet db podManagementPolicy, loses its claims"},
		"what Kubernetes fills in":             {set("db", "", "1Gi"), set("db", "podManagementPolicy: OrderedReady, ", "1Gi"), ""},
		"a size written another way":           {set("db", "", "1Gi"), set("db", "", "1024Mi"), ""},
		"another size":                         {set("db", "", "1Gi"), set("db", "", "2Gi"), "new StatefulSet db volumeClaimTemplates"},
		"fewer copies":                         {set("db", "replicas: 3, ", "1Gi"), set("db", "replicas: 1, ", "1Gi"), "left StatefulSet db 2"},
		"fewer copies that take their claims":  {set("db", "replicas: 3, "+policy("whenScaled"), "1Gi"), set("db", "replicas: 1, "+policy("whenScaled"), "1Gi"), "deleted StatefulSet db 2"},
		"a Job with another image":             {job("", "a"), job("", "b"), "new Job j template"},
		"a Job that ends":                      {job("ttlSecondsAfterFinished: 9, ", "a"), job("", "b"), ""},
		"a binding to another role":            {binding("a"), binding("b"), "new RoleBinding b roleRef"},
	} {
		c := followed(t, one.from, one.to)
		var got []string
		for word, losses := range map[string][]OutlineLoss{"deleted": c.Deleted, "unknown": c.Unknown, "left": c.Left} {
			for _, l := range losses {
				line := word + " " + l.Kind + " " + l.Name
				if l.Claims != 0 {
					line += fmt.Sprint(" ", l.Claims)
				}
				if l.Asks {
					line += " asks"
				}
				got = append(got, line)
			}
		}
		for _, f := range c.Fixed {
			line := "new " + f.Kind + " " + f.Name + " " + strings.Join(f.Parts, ",")
			if f.Loses {
				line += ", loses its claims"
			}
			got = append(got, line)
		}
		slices.Sort(got)
		if strings.Join(got, "; ") != one.want {
			t.Errorf("%s: %q, not %q", name, got, one.want)
		}
	}
}

func versioned(files map[string]string) OutlinePackage {
	return OutlinePackage{inWeb("", files), "1.0.0"}
}

func followed(t *testing.T, from, to string) *OutlineChange {
	t.Helper()
	side := func(text string) OutlinePackage {
		if definitions, ok := strings.CutPrefix(text, "crds:"); ok {
			return versioned(map[string]string{"crds/a.yaml": definitions, "templates/a.yaml": "apiVersion: v1\nkind: Service\nmetadata: {name: s}\n"})
		}
		return versioned(map[string]string{"templates/a.yaml": text + "\n---\napiVersion: v1\nkind: Service\nmetadata: {name: s}\n"})
	}
	out, change, _, err := OutlineUpgrade(t.Context(), side(from), side(to), "web", "", OutlineRelease{"r", "home"})
	if err != nil || change == nil {
		t.Fatal(err, out.State, out.Where)
	}
	return change
}

// What is called the same is the same as a whole, and known.
func TestAnUpgradeCallsNothingTheSameThatIsNot(t *testing.T) {
	role := func(kind, name, resource string) string {
		return "---\napiVersion: rbac.authorization.k8s.io/v1\nkind: " + kind + "\nmetadata: {name: " + name + "}\nrules: [{apiGroups: [''], resources: [" + resource + "], verbs: [get, list]}]\n"
	}
	pod := func(cpu, other, volume string) string {
		return "---\napiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {containers: [{name: a, image: a, volumeMounts: [{name: d}], resources: {requests: {cpu: " + cpu + "}}}], volumes: [{name: d, " + volume + "}]}\n" +
			"---\napiVersion: v1\nkind: Pod\nmetadata: {name: q}\nspec: {containers: [{name: a, image: a, resources: {requests: {cpu: " + other + "}}}]}\n"
	}
	many := func(name string) string {
		return "{{ range until 2100 }}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: " + name + "-{{ . }}}\n{{ end }}\n"
	}
	const password = "{{ $p := randAlphaNum 20 }}{{ with lookup \"v1\" \"Secret\" .Release.Namespace \"key\" }}{{ $p = .data.password | b64dec }}{{ end }}\napiVersion: v1\nkind: Secret\nmetadata: {name: key}\nstringData: {password: '{{ $p }}'}\n"
	pods := func(last string) string {
		return "{{ range until 201 }}\n---\napiVersion: v1\nkind: Pod\nmetadata: {name: 'p{{ . }}'}\nspec: {hostNetwork: true, containers: [{name: a, image: a}]}\n{{ end }}\n---\napiVersion: v1\nkind: Pod\nmetadata: {name: z}\nspec: {containers: [{name: a, image: a" + last + "}]}\n"
	}
	const all = "Objects Data Requests Reach Images"
	folder, other := "hostPath: {path: /a}", "hostPath: {path: /b}"
	for name, one := range map[string]struct{ from, to, want string }{
		"nothing changed":                       {pod("1", "2", folder), pod("1", "2", folder), all},
		"only a mark of the version":            {"metadata: {name: a, labels: {helm.sh/chart: a-1}}\napiVersion: v1\nkind: Secret\n", "metadata: {name: a, labels: {helm.sh/chart: a-2}}\napiVersion: v1\nkind: Secret\n", all},
		"the content of an object":              {"metadata: {name: a}\napiVersion: v1\nkind: ConfigMap\ndata: {a: b}\n", "metadata: {name: a}\napiVersion: v1\nkind: ConfigMap\ndata: {a: c}\n", "Data Requests Reach Images"},
		"requests that change places":           {pod("1", "2", folder), pod("2", "1", folder), "Data Reach Images"},
		"another folder of the node":            {pod("1", "2", folder), pod("1", "2", other), "Requests Reach Images"},
		"secrets of a namespace, then of all":   {role("ClusterRole", "a", "pods") + role("Role", "b", "secrets"), role("ClusterRole", "a", "pods, secrets") + role("Role", "b", "secrets"), "Data Requests Images"},
		"a right that has no word":              {role("Role", "a", "pods"), role("Role", "a", "pods, services"), "Data Requests Images"},
		"more objects than anybody can compare": {many("a"), many("b"), "Requests Reach Images"},
		"a Secret that keeps its password":      {password, password, all},
		"what others have decides over objects": {"", "{{ if lookup \"v1\" \"ConfigMap\" \"x\" \"y\" }}{{ end }}", "Data Requests Reach Images"},
		"what others have decides over data":    {"", "{{ if lookup \"v1\" \"PersistentVolumeClaim\" \"x\" \"y\" }}{{ end }}", "Requests Reach Images"},
		"the last of many Pods":                 {pods(""), pods(", securityContext: {privileged: true}"), "Data Requests Images"},
		"what nobody knows":                     {"apiVersion: x.test/v1\nkind: DB\nmetadata: {name: a}\n", "apiVersion: x.test/v1\nkind: DB\nmetadata: {name: a}\n", "Objects Requests Images"},
	} {
		if got := strings.Join(followed(t, one.from, one.to).Same, " "); got != one.want {
			t.Errorf("%s: %q, not %q", name, got, one.want)
		}
	}
	expect(t, followed(t, many("a"), many("b")).Partial, true)
	expect(t, followed(t, role("Role", "b", "secrets"), role("ClusterRole", "b", "secrets")).Rights, []OutlineRight{{"secrets", "", "ClusterRole/b"}})
}

// The definitions of a chart outside of its templates are never touched by an upgrade.
func TestAnUpgradeLeavesDefinitions(t *testing.T) {
	const text = "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: dbs.x.test}\nspec: {group: x.test, scope: Namespaced, names: {kind: DB}, versions: [{name: v1, served: true}]}\n"
	_, c, _, err := OutlineUpgrade(t.Context(), versioned(map[string]string{"crds/a.yaml": text}), versioned(map[string]string{"templates/a.yaml": ""}), "web", "", OutlineRelease{})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, []any{len(c.Kinds), len(c.Deleted), c.Left}, []any{0, 0, []OutlineLoss{{Kind: "CustomResourceDefinition", Name: "dbs.x.test"}}})
}

// Helm makes the definitions of crds/ with an install alone.
func TestAnUpgradeInstallsNoDefinitions(t *testing.T) {
	of := func(names ...string) OutlinePackage {
		text := ""
		for _, name := range names {
			kind, group, _ := strings.Cut(name, ".")
			text += "---\napiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: as." + group + "}\nspec: {group: " + group + ", scope: Namespaced, names: {kind: " + kind + "}, versions: [{name: v1, served: true}]}\n"
		}
		return versioned(map[string]string{"crds/a.yaml": text})
	}
	_, c, _, err := OutlineUpgrade(t.Context(), of("A.x.test", "A.y.test"), of("A.x.test", "B.y.test", "A.z.test"), "web", "", OutlineRelease{})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, []any{len(c.Kinds), c.NotInstalled, c.NotUpdated, slices.Contains(c.Same, "Objects")}, []any{0, 1, 1, false})
}

// Many charts leave their own name out where the release has it already.
func TestAnUpgradeOfAReleaseCalledLikeItsChart(t *testing.T) {
	claim := func(name string) OutlinePackage {
		return versioned(map[string]string{"templates/a.yaml": "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: '" + name + "'}\n"})
	}
	long, short := claim("{{ .Release.Name }}-web-data"), claim("{{ if contains .Chart.Name .Release.Name }}{{ .Release.Name }}{{ else }}{{ .Release.Name }}-web{{ end }}-data")
	_, c, own, err := OutlineUpgrade(t.Context(), long, short, "web", "", OutlineRelease{})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, slices.Contains(c.Same, "Objects") || slices.Contains(c.Same, "Data"), false)
	expect(t, []any{len(c.Deleted), own.Deleted}, []any{0, []OutlineLoss{{Kind: "PersistentVolumeClaim", Name: "web-web-data"}}})
	_, c, own, _ = OutlineUpgrade(t.Context(), long, short, "web", "", OutlineRelease{"web", "shop"})
	expect(t, []any{c.Deleted, own == nil}, []any{[]OutlineLoss{{Kind: "PersistentVolumeClaim", Name: "web-web-data"}}, true})
	_, _, own, _ = OutlineUpgrade(t.Context(), long, long, "web", "", OutlineRelease{})
	expect(t, own == nil, true)
	_, c, own, _ = OutlineUpgrade(t.Context(), long, claim("{{ if eq .Release.Name .Chart.Name }}{{ fail \"no\" }}{{ end }}{{ .Release.Name }}-web-data"), "web", "", OutlineRelease{})
	expect(t, []any{own.Silent, len(c.Same)}, []any{true, 0})
}

// A lookup is often in a helper, and that is called by another one.
func TestALookupInAHelperIsNotSilent(t *testing.T) {
	const claim = "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: f}\n"
	unknown := func(helpers, template string) []OutlineLoss {
		of := func(text string) OutlinePackage {
			return versioned(map[string]string{"templates/_a.tpl": helpers, "templates/a.yaml": text, "templates/b.yaml": claim[:len(claim)-3] + "g}\n"})
		}
		_, c, _, err := OutlineUpgrade(t.Context(), of(claim), of(template), "web", "", OutlineRelease{})
		if err != nil {
			t.Fatal(err)
		}
		return c.Unknown
	}
	const helpers = `{{ define "inner" }}{{ if lookup "v1" "Secret" "x" "y" }}{{ else }}yes{{ end }}{{ end }}{{ define "outer" }}{{ include "inner" . }}{{ end }}{{ define "other" }}yes{{ end }}`
	expect(t, unknown(helpers, "{{ if include \"outer\" . }}\n"+claim+"{{ end }}"), []OutlineLoss{{Name: "templates/a.yaml", Asks: true}})
	const made = `{{ define "claim" }}` + "\n" + claim + `{{ end }}`
	expect(t, unknown(helpers+made, "{{ if include \"outer\" . }}\n{{ include \"claim\" . }}{{ end }}"), []OutlineLoss{{Name: "templates/a.yaml", Asks: true}})
	expect(t, unknown(helpers, "{{ if include \"other\" . }}\n"+claim+"{{ end }}"), []OutlineLoss(nil))
}

func TestTooManyLookupsAreNotCompared(t *testing.T) {
	const claim = "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: f}\n"
	c := followed(t, claim, "{{ range until 201 }}{{ $x := lookup \"v1\" \"Secret\" \"n\" (print .) }}{{ end }}\n{{ if not (lookup \"v1\" \"PersistentVolumeClaim\" \"other\" \"f\") }}\n"+claim+"{{ end }}")
	expect(t, []any{c.Partial, slices.Contains(c.Same, "Data"), slices.Contains(c.Same, "Objects")}, []any{true, false, false})
}
