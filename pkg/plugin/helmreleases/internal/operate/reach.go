package operate

import (
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"

	release "helm.sh/helm/v4/pkg/release/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	rbacs "k8s.io/client-go/kubernetes/typed/rbac/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	rbac      = "rbac.authorization.k8s.io"
	admission = "admissionregistration.k8s.io"
	apis      = "apiregistration.k8s.io"
	// maxNames of who gets a right are told.
	maxNames = 20
)

// reach is how far the objects of a change go. An upgrade and a rollback tell only what the release could not do before.
type reach struct {
	// cluster are the ids of new objects in no namespace, others of those in another one than the release.
	cluster, others []string
	rights, unknown []any
	// wide and open are the ids of what is told in rights and in unknown, and names what the question shows.
	wide, open, names []string
}

func (r *reach) answer() map[string]any {
	list := func(all []any) []any { return append([]any{}, all...) }
	return map[string]any{"cluster": manifests.List(r.cluster), "rights": list(r.rights), "unknown": list(r.unknown), "otherNamespaces": manifests.List(r.others)}
}

// judged is what is known of one object: what it can do that others would mind, where, and for whom.
type judged struct {
	grants, to  []string
	clusterWide bool
	// unknown is why something of it cannot be judged.
	unknown string
	// rules is a digest of the rules of a role, or of a custom object.
	rules [sha256.Size]byte
}

// grew says that something can do more than before, or something else.
func (j judged) grew(before judged) bool {
	more := func(now, then []string) bool {
		return slices.ContainsFunc(now, func(s string) bool { return !slices.Contains(then, s) })
	}
	return len(j.grants) != 0 && (more(j.grants, before.grants) || more(j.to, before.to) || j.clusterWide && !before.clusterWide || j.rules != before.rules)
}

// reaches says how far the objects of a change go: which belong to no namespace or to another one, which give wide
// rights, and of which nobody can say it.
func (w *work) reaches() {
	r := &reach{}
	w.reach = r
	was := make(map[string]judged)
	there := &bound{judge: &judge{w: w, live: make(map[string]judged)}, spaces: make(map[string]bool)}
	of, is := &judge{w: w, live: there.live, there: there}, &judge{w: w, live: there.live, there: there}
	is.take(w.target.Manifest, nil)
	for _, h := range w.hooks {
		is.takes(h.manifest)
	}
	if w.op != installs {
		of.take(w.base.Manifest, w.base.Hooks)
	}
	there.entries = slices.Concat(of.entries, is.entries) // Their own bindings are told with their roles.
	for _, e := range of.entries {
		was[e.ID()] = of.one(e)
	}
	for _, e := range is.entries {
		before, known := was[e.ID()]
		now := is.one(e)
		id, name := e.ID(), e.Kind+"/"+e.Name
		if (!known || now.grew(before)) && len(now.grants) != 0 && !slices.Contains(r.wide, id) {
			r.wide, r.names = append(r.wide, id), append(r.names, name)
			to := now.to[:min(len(now.to), maxNames)]
			r.rights = append(r.rights, map[string]any{"id": id, "name": name, "clusterWide": now.clusterWide, "grants": manifests.List(now.grants), "to": manifests.List(to)})
		}
		if now.unknown != "" && (!known || before.unknown != now.unknown || before.rules != now.rules) && !slices.Contains(r.open, id) {
			r.open = append(r.open, id)
			r.unknown = append(r.unknown, map[string]any{"id": id, "name": name, "why": now.unknown})
		}
	}
	add := func(o *object) {
		if _, known := was[o.id]; known || o.action == remove || o.action == keep || o.action == notOurs || o.action == gone {
			return
		}
		switch {
		case o.Namespace == "" && !slices.Contains(r.cluster, o.id):
			r.cluster = append(r.cluster, o.id)
		case o.Namespace != "" && o.Namespace != w.key.Namespace && !slices.Contains(r.others, o.id):
			r.others = append(r.others, o.id)
		}
	}
	for _, o := range w.objects {
		add(o)
	}
	for _, h := range w.hooks {
		add(h.object)
	}
}

// warnOfReach says it above the objects.
func (w *work) warnOfReach() {
	r := w.reach
	if r == nil {
		return
	}
	if n := len(r.cluster); n != 0 && w.op == installs {
		w.warnings = append(w.warnings, warning{"clusterWide", "Makes " + count(n, "object") + " outside of any namespace", "They act in the whole cluster.", r.cluster})
	}
	if n := len(r.wide); n != 0 {
		it := warning{"wideRights", "Gives wide rights with " + count(n, "object"), "Read what they grant before you go on.", r.wide}
		if w.op != installs {
			it.text = "Gives more rights with " + count(n, "object")
		}
		w.warnings = append(w.warnings, it)
	}
	if n := len(r.others); n != 0 {
		w.warnings = append(w.warnings, warning{"otherNamespaces", "Makes " + count(n, "object") + " in other namespaces", "They are not in " + w.key.Namespace + ", where the release is.", r.others})
	}
	if n := len(r.open); n != 0 {
		w.warnings = append(w.warnings, warning{"notJudged", "Cannot judge the rights of " + count(n, "object"), "A role or an account cannot be looked at, or an operator decides what it does.", r.open})
	}
}

// judge looks at the objects of one revision together: a role reaches as far as its bindings.
type judge struct {
	w       *work
	entries []manifests.Entry
	// live are the roles of the cluster that were read already.
	live  map[string]judged
	there *bound
}

// bound are the bindings of the cluster that no revision of the release has. They give their rights to every account
// with the right name, also to one that is made later.
type bound struct {
	*judge
	spaces map[string]bool // whose bindings were read, and whether they could be
	found  []manifests.Entry
}

// gives answers what an account has by them.
func (b *bound) gives(namespace, name string) (out judged) {
	if b == nil { // Nobody asks a cluster.
		return out
	}
	if !b.reads("") || !b.reads(namespace) {
		out.unknown = "account"
	}
	who := []string{"ServiceAccount/" + namespace + "/" + name, "Group/system:serviceaccounts:" + namespace, "Group/system:serviceaccounts", "Group/system:authenticated"}
	for _, e := range b.found {
		if e.Kind == "RoleBinding" && e.Namespace != namespace || !slices.ContainsFunc(subjectsOf(e, b.w.key), func(s string) bool { return slices.Contains(who, s) }) {
			continue
		}
		by := b.binding(e)
		for _, grant := range by.grants {
			if !slices.Contains(out.grants, grant) {
				out.grants = append(out.grants, grant)
			}
		}
		out.clusterWide = out.clusterWide || by.clusterWide && len(by.grants) != 0
		if by.unknown != "" {
			out.unknown = "account"
		}
	}
	if len(out.grants) != 0 {
		out.to = who[:1]
	}
	return out
}

// reads lists the bindings of a namespace once, or those of the whole cluster.
func (b *bound) reads(namespace string) bool {
	if could, asked := b.spaces[namespace]; asked {
		return could
	}
	b.spaces[namespace] = false
	client, err := rbacs.NewForConfigAndClient(b.w.reads.config, b.w.reads.client)
	if err != nil {
		return false
	}
	add := func(kind string, binding any) {
		body, _ := json.Marshal(binding)
		fields, err := numbers(body)
		if err != nil {
			return
		}
		metadata, _ := fields["metadata"].(map[string]any)
		name, _ := metadata["name"].(string)
		e := manifests.Entry{Object: manifests.Object{APIVersion: rbac + "/v1", Kind: kind, Namespace: namespace, Name: name}, Fields: fields}
		if !slices.ContainsFunc(b.entries, func(own manifests.Entry) bool {
			return group(own) == rbac && own.Kind == kind && own.Name == name && (namespace == "" || home(own, b.w.key) == namespace)
		}) {
			b.found = append(b.found, e)
		}
	}
	options := metav1.ListOptions{Limit: 500}
	for {
		if namespace == "" {
			page, err := client.ClusterRoleBindings().List(b.w.ctx, options)
			if err != nil {
				return false
			}
			for i := range page.Items {
				add("ClusterRoleBinding", &page.Items[i])
			}
			options.Continue = page.Continue
		} else {
			page, err := client.RoleBindings(namespace).List(b.w.ctx, options)
			if err != nil {
				return false
			}
			for i := range page.Items {
				add("RoleBinding", &page.Items[i])
			}
			options.Continue = page.Continue
		}
		if options.Continue == "" {
			b.spaces[namespace] = true
			return true
		}
	}
}

func (j *judge) take(manifest string, hooks []*release.Hook) {
	j.takes(manifest)
	for _, h := range hooks {
		j.takes(h.Manifest)
	}
}

func (j *judge) takes(manifest string) {
	_, found := idsOf(manifest, j.w.key.Namespace)
	j.entries = append(j.entries, found...)
}

// makes says whether the revision itself has an object of the core group.
func (j *judge) makes(kind, namespace, name string) bool {
	return slices.ContainsFunc(j.entries, func(e manifests.Entry) bool {
		return e.Kind == kind && group(e) == "" && e.Name == name && home(e, j.w.key) == namespace
	})
}

func (j *judge) one(e manifests.Entry) judged {
	switch of := group(e); {
	case of == rbac && (e.Kind == "ClusterRole" || e.Kind == "Role"):
		return j.role(e)
	case of == rbac && (e.Kind == "ClusterRoleBinding" || e.Kind == "RoleBinding"):
		return j.binding(e)
	case of == admission:
		return judged{grants: []string{"webhooks"}, clusterWide: true}
	case of == apis:
		return judged{grants: []string{"apiServices"}, clusterWide: true}
	case of == "" && e.Kind == "PersistentVolume":
		spec, _ := e.Fields["spec"].(map[string]any)
		if spec["hostPath"] != nil || spec["local"] != nil {
			return judged{grants: []string{"hostPath"}, clusterWide: true}
		}
	case of == "" && e.Kind == "ServiceAccount":
		return j.there.gives(home(e, j.w.key), e.Name)
	case of == "" && e.Kind == "Secret":
		if name := textIn(e.Fields, "annotations", "kubernetes.io/service-account.name"); name != "" && !j.makes("ServiceAccount", home(e, j.w.key), name) {
			return judged{grants: []string{"tokens"}}
		}
	case e.Kind != definition && custom(&object{Object: e.Object}):
		return judged{unknown: "operator", rules: digestOfFields(e.Fields, j.w.key)}
	default:
		if spec := podIn(e); spec != nil {
			return j.pod(spec, home(e, j.w.key))
		}
	}
	return judged{}
}

func (j *judge) role(e manifests.Entry) judged {
	out := judged{grants: grantsOf(e.Fields), rules: rulesOf(e.Fields)}
	bound, whole := false, false
	for _, b := range j.entries {
		ref, _ := b.Fields["roleRef"].(map[string]any)
		if group(b) != rbac || ref["kind"] != e.Kind || ref["name"] != e.Name || e.Kind == "Role" && home(b, j.w.key) != home(e, j.w.key) {
			continue
		}
		bound, whole = true, whole || b.Kind == "ClusterRoleBinding"
		for _, name := range subjectsOf(b, j.w.key) {
			if !slices.Contains(out.to, name) {
				out.to = append(out.to, name)
			}
		}
	}
	out.clusterWide = e.Kind == "ClusterRole" && (whole || !bound)
	return out
}

// binding is judged by its role. One of the revision itself is told with that role.
func (j *judge) binding(e manifests.Entry) judged {
	ref, _ := e.Fields["roleRef"].(map[string]any)
	kind, _ := ref["kind"].(string)
	name, _ := ref["name"].(string)
	in := ""
	if kind == "Role" {
		in = home(e, j.w.key)
	}
	if slices.ContainsFunc(j.entries, func(r manifests.Entry) bool {
		return group(r) == rbac && r.Kind == kind && r.Name == name && (kind == "ClusterRole" || home(r, j.w.key) == in)
	}) {
		return judged{}
	}
	out := j.read(kind, in, name)
	out.clusterWide, out.to = e.Kind == "ClusterRoleBinding", subjectsOf(e, j.w.key)
	return out
}

// read judges a role of the cluster.
func (j *judge) read(kind, namespace, name string) judged {
	at := kind + "/" + namespace + "/" + name
	if known, ok := j.live[at]; ok {
		return known
	}
	var out judged
	defer func() { j.live[at] = out }()
	if kind == "ClusterRole" && name == "cluster-admin" {
		out.grants = []string{"admin"}
		return out
	}
	if kind == "ClusterRole" && (name == "admin" || name == "edit") {
		out.grants = []string{name}
	}
	if j.w.reads == nil {
		if len(out.grants) == 0 {
			out.unknown = "role"
		}
		return out
	}
	client, err := rbacs.NewForConfigAndClient(j.w.reads.config, j.w.reads.client)
	if err != nil {
		out.unknown = "role"
		return out
	}
	var found any
	if kind == "ClusterRole" {
		found, err = client.ClusterRoles().Get(j.w.ctx, name, metav1.GetOptions{})
	} else {
		found, err = client.Roles(namespace).Get(j.w.ctx, name, metav1.GetOptions{})
	}
	if err != nil {
		if len(out.grants) == 0 { // What the built-in ones give is known.
			out.unknown = "role"
		}
		return out
	}
	body, err := json.Marshal(found)
	if err != nil {
		out.unknown = "role"
		return out
	}
	fields, err := numbers(body)
	if err != nil {
		out.unknown = "role"
		return out
	}
	delete(fields, "aggregationRule") // It is filled in already. Who can add to it is no matter of this binding.
	for _, grant := range grantsOf(fields) {
		if grant != "aggregated" {
			out.grants = append(out.grants, grant)
		}
	}
	return out
}

func rulesOf(role map[string]any) [sha256.Size]byte {
	body, _ := json.Marshal([]any{role["rules"], role["aggregationRule"]})
	return sha256.Sum256(body)
}

// podIn answers the specification of the Pods that an object is or makes.
func podIn(e manifests.Entry) map[string]any {
	out, _ := templateIn(e)["spec"].(map[string]any)
	return out
}

// templateIn is what an object makes Pods of. A Pod is that itself.
func templateIn(e manifests.Entry) map[string]any {
	path := []string{"spec", "template"}
	switch group(e) + "/" + e.Kind {
	case "/Pod":
		path = nil
	case "/PodTemplate":
		path = []string{"template"}
	case "batch/CronJob":
		path = []string{"spec", "jobTemplate", "spec", "template"}
	case "/ReplicationController", "apps/Deployment", "apps/DaemonSet", "apps/StatefulSet", "apps/ReplicaSet", "batch/Job",
		"extensions/Deployment", "extensions/DaemonSet", "extensions/ReplicaSet":
	default:
		return nil
	}
	at := e.Fields
	for _, name := range path {
		at, _ = at[name].(map[string]any)
	}
	return at
}

// modest are the capabilities that the baseline of the Pod Security Standards allows.
var modest = []string{"AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT"}

// calm are the settings of the kernel that it allows.
var calm = []string{
	"kernel.shm_rmid_forced", "net.ipv4.ip_local_port_range", "net.ipv4.ip_unprivileged_port_start", "net.ipv4.tcp_syncookies", "net.ipv4.ping_group_range", "net.ipv4.ip_local_reserved_ports",
	"net.ipv4.tcp_keepalive_time", "net.ipv4.tcp_fin_timeout", "net.ipv4.tcp_keepalive_intvl", "net.ipv4.tcp_keepalive_probes",
}

// pod says what the Pods of an object can do to the node, and what they take that the chart does not make.
func (j *judge) pod(spec map[string]any, namespace string) judged {
	found := make(map[string]bool)
	field := func(of map[string]any, name string) map[string]any {
		out, _ := of[name].(map[string]any)
		return out
	}
	each := func(of map[string]any, name string, do func(map[string]any)) {
		all, _ := of[name].([]any)
		for _, it := range all {
			if fields, ok := it.(map[string]any); ok {
				do(fields)
			}
		}
	}
	takes := func(grant, kind string, of map[string]any, key string) {
		if name, _ := of[key].(string); name != "" && !j.makes(kind, namespace, name) {
			found[grant] = true
		}
	}
	secret := func(of map[string]any, key string) { takes("otherSecret", "Secret", of, key) }
	settings := func(of map[string]any) {
		if name, _ := of["name"].(string); name != "kube-root-ca.crt" { // Every namespace has it.
			takes("otherConfigMap", "ConfigMap", of, "name")
		}
	}
	free := func(context map[string]any) {
		if field(context, "seccompProfile")["type"] == "Unconfined" || field(context, "appArmorProfile")["type"] == "Unconfined" || context["procMount"] == "Unmasked" {
			found["unconfined"] = true
		}
	}
	free(field(spec, "securityContext"))
	each(field(spec, "securityContext"), "sysctls", func(s map[string]any) {
		if name, _ := s["name"].(string); !slices.Contains(calm, name) {
			found["unconfined"] = true
		}
	})
	node, _ := spec["nodeName"].(string)
	found["chosenNode"] = node != "" // The scheduler and the taints of the node are passed over.
	each(spec, "imagePullSecrets", func(s map[string]any) { secret(s, "name") })
	found["hostNamespaces"] = spec["hostPID"] == true || spec["hostIPC"] == true || spec["hostNetwork"] == true
	found["privileged"] = field(field(spec, "securityContext"), "windowsOptions")["hostProcess"] == true
	for _, list := range []string{"initContainers", "containers", "ephemeralContainers"} {
		each(spec, list, func(c map[string]any) {
			context := field(c, "securityContext")
			free(context)
			each(c, "ports", func(p map[string]any) {
				if port, there := p["hostPort"]; there && whole(port, 0) != 0 {
					found["hostPorts"] = true
				}
			})
			if context["privileged"] == true || field(context, "windowsOptions")["hostProcess"] == true {
				found["privileged"] = true
			}
			added, _ := field(context, "capabilities")["add"].([]any)
			for _, name := range added {
				if text, _ := name.(string); !slices.Contains(modest, strings.TrimPrefix(strings.ToUpper(text), "CAP_")) {
					found["capabilities"] = true
				}
			}
			each(c, "env", func(v map[string]any) {
				secret(field(field(v, "valueFrom"), "secretKeyRef"), "name")
				settings(field(field(v, "valueFrom"), "configMapKeyRef"))
			})
			each(c, "envFrom", func(v map[string]any) {
				secret(field(v, "secretRef"), "name")
				settings(field(v, "configMapRef"))
			})
		})
	}
	each(spec, "volumes", func(v map[string]any) {
		if v["hostPath"] != nil {
			found["hostPath"] = true
		}
		secret(field(v, "secret"), "secretName")
		settings(field(v, "configMap"))
		takes("otherClaim", "PersistentVolumeClaim", field(v, "persistentVolumeClaim"), "claimName")
		each(field(v, "projected"), "sources", func(s map[string]any) {
			secret(field(s, "secret"), "name")
			settings(field(s, "configMap"))
		})
	})
	var out judged
	account, _ := spec["serviceAccountName"].(string)
	if account == "" {
		account, _ = spec["serviceAccount"].(string)
	}
	if account == "" {
		account = "default"
	}
	if !j.makes("ServiceAccount", namespace, account) {
		out = j.there.gives(namespace, account)
		if found["otherAccount"] = account != "default"; found["otherAccount"] {
			out.rules = sha256.Sum256([]byte(account))
		}
	}
	var own []string
	for _, grant := range []string{"privileged", "hostNamespaces", "hostPath", "hostPorts", "unconfined", "capabilities", "chosenNode", "otherAccount", "otherSecret", "otherConfigMap", "otherClaim"} {
		if found[grant] {
			own = append(own, grant)
		}
	}
	out.grants = append(own, out.grants...)
	return out
}

func group(e manifests.Entry) string { return gvkOf(e.APIVersion, e.Kind).Group }

func home(e manifests.Entry, key Key) string {
	if e.Namespace != "" {
		return e.Namespace
	}
	return key.Namespace
}

func subjectsOf(e manifests.Entry, key Key) []string {
	all, _ := e.Fields["subjects"].([]any)
	var out []string
	for _, s := range all {
		subject, _ := s.(map[string]any)
		kind, _ := subject["kind"].(string)
		name, _ := subject["name"].(string)
		namespace, _ := subject["namespace"].(string)
		if kind == "ServiceAccount" {
			if namespace == "" {
				namespace = home(e, key)
			}
			name = namespace + "/" + name
		}
		out = append(out, manifests.Clip(kind+"/"+name, manifests.MaxText))
	}
	return out
}

// grantsOf says what a role gives that reaches further than its own objects.
func grantsOf(role map[string]any) []string {
	var out []string
	add := func(grant string, yes bool) {
		if yes && !slices.Contains(out, grant) {
			out = append(out, grant)
		}
	}
	metadata, _ := role["metadata"].(map[string]any)
	labels, _ := metadata["labels"].(map[string]any)
	for name := range labels {
		add("aggregated", strings.Contains(name, "aggregate-to-"))
	}
	add("escalate", role["aggregationRule"] != nil) // Whoever labels a role gives it more.
	rules, _ := role["rules"].([]any)
	for _, r := range rules {
		rule, _ := r.(map[string]any)
		in := func(field string, any_ ...string) bool {
			values, _ := rule[field].([]any)
			return slices.ContainsFunc(values, func(v any) bool {
				text, _ := v.(string)
				_, part, nested := strings.Cut(text, "/")
				return text == "*" || slices.Contains(any_, text) || nested && text[0] == '*' && slices.ContainsFunc(any_, func(s string) bool { return strings.HasSuffix(s, "/"+part) })
			})
		}
		of := func(group string, resources ...string) bool {
			return in("apiGroups", group) && in("resources", resources...)
		}
		every := func(field string) bool { return in(field) }
		names, _ := rule["resourceNames"].([]any)
		reading, making := in("verbs", "get", "list", "watch"), in("verbs", "create", "update", "patch")
		writing := making || in("verbs", "delete", "deletecollection")
		if every("verbs") && every("resources") && every("apiGroups") && len(names) == 0 {
			return []string{"everything"}
		}
		add("write", writing && every("resources"))
		add("secrets", len(names) == 0 && reading && of("", "secrets"))
		add("namedSecret", len(names) != 0 && reading && of("", "secrets"))
		add("writesSecrets", making && of("", "secrets"))
		add("workloads", making && (of("", "pods", "replicationcontrollers") || of("apps", "deployments", "daemonsets", "statefulsets", "replicasets") || of("extensions", "deployments", "daemonsets", "replicasets") || of("batch", "jobs", "cronjobs")))
		add("exec", in("verbs", "create", "get") && of("", "pods/exec", "pods/attach") || making && of("", "pods/ephemeralcontainers"))
		add("proxy", of("", "pods/proxy", "services/proxy") || in("verbs", "create", "get") && of("", "pods/portforward"))
		add("tokens", in("verbs", "create") && of("", "serviceaccounts/token"))
		add("impersonate", in("verbs", "impersonate") && (of("", "users", "groups", "serviceaccounts") || of("authentication.k8s.io", "userextras", "uids")))
		add("escalate", in("verbs", "escalate", "bind") && of(rbac, "roles", "clusterroles"))
		add("nodes", of("", "nodes/proxy") || writing && of("", "nodes"))
		add("configMaps", making && of("", "configmaps"))
		add("namespaces", making && of("", "namespaces"))
		add("bindings", making && of(rbac, "rolebindings", "clusterrolebindings"))
		add("networkPolicies", writing && of("networking.k8s.io", "networkpolicies"))
		add("volumes", making && of("", "persistentvolumes"))
		add("webhooks", making && of(admission, "validatingwebhookconfigurations", "mutatingwebhookconfigurations", "validatingadmissionpolicies", "validatingadmissionpolicybindings", "mutatingadmissionpolicies", "mutatingadmissionpolicybindings"))
		add("apiServices", making && of(apis, "apiservices"))
		add("definitions", making && of("apiextensions.k8s.io", "customresourcedefinitions"))
		add("certificates", in("verbs", "update", "patch", "approve", "sign") && of("certificates.k8s.io", "certificatesigningrequests/approval", "certificatesigningrequests/status", "signers"))
	}
	return out
}
