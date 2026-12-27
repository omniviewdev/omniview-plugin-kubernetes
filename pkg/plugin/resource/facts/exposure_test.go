package facts

import (
	"maps"
	"strconv"
	"testing"
)

// Which workloads can take over their node, and why, as the first of the reasons.
func TestControlsNode(t *testing.T) {
	container := func(security map[string]any) map[string]any {
		return map[string]any{"name": "c", "image": "i", "securityContext": security}
	}
	adds := func(capability string) map[string]any {
		return container(map[string]any{"capabilities": map[string]any{"add": []any{capability}}})
	}
	plain := container(nil)
	spec := func(more map[string]any, containers ...any) map[string]any {
		out := map[string]any{"containers": containers}
		maps.Copy(out, more)
		return out
	}
	mounting := func(readOnly bool) map[string]any {
		return map[string]any{"name": "m", "image": "i", "volumeMounts": []any{map[string]any{"name": "v", "mountPath": "/host", "readOnly": readOnly}}}
	}
	part := func(subPath string, readOnly bool) map[string]any {
		return map[string]any{"name": "p", "image": "i", "volumeMounts": []any{map[string]any{"name": "v", "mountPath": "/host", "subPath": subPath, "readOnly": readOnly}}}
	}
	volume := func(path string) map[string]any {
		return map[string]any{"volumes": []any{map[string]any{"name": "v", "hostPath": map[string]any{"path": path}}}}
	}
	holds := func(path string) map[string]any { return spec(volume(path), mounting(false)) }
	reads := func(path string) map[string]any { return spec(volume(path), mounting(true)) }
	privileged := container(map[string]any{"privileged": true})
	hostPID := map[string]any{"hostPID": true}
	deployment := func(pod map[string]any) map[string]any {
		return map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": map[string]any{"name": "a"}, "spec": map[string]any{"template": map[string]any{"spec": pod}}}
	}
	why := func(group, resourceName, kind string, value map[string]any) string {
		return derive(t, group, resourceName, kind, object(t, value)).Facts[ControlsNode].StringMap["why"]
	}

	for _, row := range []struct {
		name string
		spec map[string]any
		want string
	}{
		{"nothing", spec(nil, plain), ""},
		{"a privileged container", spec(nil, plain, privileged), "privileged"},
		{"a privileged init container", spec(map[string]any{"initContainers": []any{privileged}}, plain), "privileged"},
		{"privileged false", spec(nil, container(map[string]any{"privileged": false})), ""},
		{"the node's processes and SYS_ADMIN", spec(hostPID, adds("SYS_ADMIN")), "hostPID with SYS_ADMIN"},
		{"the node's processes and CAP_SYS_PTRACE", spec(hostPID, adds("CAP_SYS_PTRACE")), "hostPID with SYS_PTRACE"},
		{"every right", spec(nil, adds("ALL")), "capability ALL"},
		{"the node's processes and no such right", spec(hostPID, adds("NET_ADMIN")), ""},
		{"SYS_ADMIN without the node's processes", spec(nil, adds("SYS_ADMIN")), ""},
		{"the node's network alone", spec(map[string]any{"hostNetwork": true}, plain), ""},
		{"privileged is said before a path", spec(volume("/"), mounting(false), privileged), "privileged"},
		{"a path that no container mounts", spec(volume("/"), plain), ""},
		{"a harmless part of the root", spec(volume("/"), part("var/log", false)), ""},
		{"the configuration as a part of the root", spec(volume("/"), part("etc", false)), "hostPath /etc"},
		{"the configuration as a part of the root, to read", spec(volume("/"), part("etc", true)), ""},
		{"a harmless part, then the whole", spec(volume("/"), part("var/log", false), mounting(true)), "hostPath /"},
		{"a path that an init container mounts", spec(map[string]any{"volumes": volume("/")["volumes"], "initContainers": []any{mounting(false)}}, plain), "hostPath /"},
		{"the node's root, to read", reads("/"), "hostPath /"},
		{"the configuration, to read", reads("/etc"), ""},
		{"the processes, to read", reads("/proc/"), ""},
		{"the configuration, one reads and one writes", spec(volume("/etc"), mounting(true), mounting(false)), "hostPath /etc"},
		{"the control plane's files, to read", reads("/etc/kubernetes"), "hostPath /etc/kubernetes"},
		{"the node's programs", holds("/usr/bin"), "hostPath /usr/bin"},
		{"above the node's programs", holds("/usr"), "hostPath /usr"},
		{"the node's libraries", holds("/lib"), "hostPath /lib"},
		{"the node's programs, to read", reads("/usr"), ""},
		{"beside the node's programs", holds("/usr/share"), ""},
		{"kernel modules", holds("/lib/modules"), ""},
		{"k3s's socket", holds("/run/k3s/containerd/containerd.sock"), "hostPath /run/k3s/containerd/containerd.sock"},
		{"cri-dockerd's socket", holds("/var/run/cri-dockerd.sock"), "hostPath /var/run/cri-dockerd.sock"},
		{"the node's root", holds("/"), "hostPath /"},
		{"its configuration", holds("/etc/"), "hostPath /etc/"},
		{"root's home", holds("/root"), "hostPath /root"},
		{"its processes", holds("/proc"), "hostPath /proc"},
		{"the kubelet's folder", holds("/var/lib/kubelet"), "hostPath /var/lib/kubelet"},
		{"above the kubelet's folder", holds("/var"), "hostPath /var"},
		{"above the kubelet's folder, nearer", holds("/var/lib"), "hostPath /var/lib"},
		{"the control plane's files", holds("/etc/kubernetes"), "hostPath /etc/kubernetes"},
		{"Docker's socket", holds("/var/run/docker.sock"), "hostPath /var/run/docker.sock"},
		{"containerd's folder", holds("/run/containerd"), "hostPath /run/containerd"},
		{"CRI-O's socket", holds("/var/run/crio/crio.sock"), "hostPath /var/run/crio/crio.sock"},
		{"a way round", holds("/var/log/../../etc"), "hostPath /var/log/../../etc"},
		{"logs", holds("/var/log"), ""},
		{"certificates to read", holds("/etc/ssl/certs"), ""},
		{"a name that only starts alike", holds("/ro"), ""},
		{"a claim's volume", spec(map[string]any{"volumes": []any{map[string]any{"name": "v", "emptyDir": map[string]any{}}}}, mounting(false)), ""},
	} {
		t.Run(row.name, func(t *testing.T) {
			if got := why("apps", "deployments", "Deployment", deployment(row.spec)); got != row.want {
				t.Errorf("why %q, want %q", got, row.want)
			}
		})
	}

	// Who is asked: a StatefulSet and a CronJob through their templates, a Pod that stands alone. Never a DaemonSet, a Pod of a controller or a mirror Pod.
	pod := func(metadata map[string]any) map[string]any {
		return map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": metadata, "spec": spec(nil, privileged)}
	}
	owned := map[string]any{"ownerReferences": []any{map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "a-1", "uid": "u", "controller": true}}}
	template := func(apiVersion, kind string) map[string]any {
		return map[string]any{"apiVersion": apiVersion, "kind": kind, "metadata": map[string]any{"name": "a"}, "spec": map[string]any{"template": map[string]any{"spec": spec(nil, privileged)}}}
	}
	phase := func(phase string, object map[string]any) map[string]any {
		object["status"] = map[string]any{"phase": phase}
		return object
	}
	scaledToZero := func(object map[string]any) map[string]any {
		object["spec"].(map[string]any)["replicas"] = 0
		return object
	}
	cronjob := map[string]any{"apiVersion": "batch/v1", "kind": "CronJob", "metadata": map[string]any{"name": "a"}, "spec": map[string]any{"jobTemplate": map[string]any{"spec": map[string]any{"template": map[string]any{"spec": spec(nil, privileged)}}}}}
	for _, row := range []struct {
		name, group, resource, kind string
		object                      map[string]any
		want                        string
	}{
		{"a StatefulSet", "apps", "statefulsets", "StatefulSet", template("apps/v1", "StatefulSet"), "privileged"},
		{"a CronJob", "batch", "cronjobs", "CronJob", cronjob, "privileged"},
		{"a DaemonSet", "apps", "daemonsets", "DaemonSet", template("apps/v1", "DaemonSet"), ""},
		{"a Pod alone", "", "pods", "Pod", pod(map[string]any{"name": "node-debugger-x"}), "privileged"},
		{"a Pod of a Deployment", "", "pods", "Pod", pod(owned), ""},
		{"a mirror Pod", "", "pods", "Pod", pod(map[string]any{"annotations": map[string]any{"kubernetes.io/config.mirror": "abc"}}), ""},
		{"a Pod that succeeded", "", "pods", "Pod", phase("Succeeded", pod(map[string]any{"name": "node-debugger-x"})), ""},
		{"a Pod that failed", "", "pods", "Pod", phase("Failed", pod(map[string]any{"name": "node-debugger-x"})), ""},
		{"a Pod that runs", "", "pods", "Pod", phase("Running", pod(map[string]any{"name": "node-debugger-x"})), "privileged"},
		{"the open node shell", "", "pods", "Pod", pod(map[string]any{"labels": map[string]any{"app.kubernetes.io/managed-by": "omniview", "omniview/node-shell": "true"}}), ""},
		{"a Pod with half its labels", "", "pods", "Pod", pod(map[string]any{"labels": map[string]any{"omniview/node-shell": "true"}}), "privileged"},
		{"a Deployment scaled to zero", "apps", "deployments", "Deployment", scaledToZero(template("apps/v1", "Deployment")), ""},
		{"a StatefulSet scaled to zero", "apps", "statefulsets", "StatefulSet", scaledToZero(template("apps/v1", "StatefulSet")), ""},
	} {
		t.Run(row.name, func(t *testing.T) {
			if got := why(row.group, row.resource, row.kind, row.object); got != row.want {
				t.Errorf("why %q, want %q", got, row.want)
			}
		})
	}
}

// What a ClusterRoleBinding gives to anybody, and to programs that run it all.
func TestBindingExposure(t *testing.T) {
	user := func(name string) map[string]any { return map[string]any{"kind": "User", "name": name} }
	group := func(name string) map[string]any { return map[string]any{"kind": "Group", "name": name} }
	account := func(namespace, name string) map[string]any {
		return map[string]any{"kind": "ServiceAccount", "namespace": namespace, "name": name}
	}
	// Past what the subjects fact holds.
	var many []any
	for i := range 64 {
		many = append(many, user("u"+strconv.Itoa(i)))
	}
	for _, row := range []struct {
		name       string
		role       string
		kind       string // of the role; ClusterRole where empty
		subjects   []any
		who, admin string
	}{
		{name: "an account of its own", role: "view", subjects: []any{account("shop", "web")}},
		{name: "anonymous", role: "view", subjects: []any{user("system:anonymous")}, who: "system:anonymous"},
		{name: "the unauthenticated", role: "view", subjects: []any{group("system:unauthenticated")}, who: "system:unauthenticated"},
		{name: "the 65th subject", role: "view", subjects: append(many, user("system:anonymous")), who: "system:anonymous"},
		{name: "anybody who signed in", role: "view", subjects: []any{group("system:authenticated")}},
		{name: "anybody who signed in runs it all", role: "cluster-admin", subjects: []any{group("system:authenticated")}, who: "system:authenticated"},
		{name: "anonymous is said before the signed in", role: "cluster-admin", subjects: []any{group("system:authenticated"), user("system:anonymous")}, who: "system:anonymous"},
		{name: "a role that clusters ship for anybody", role: "system:public-info-viewer", subjects: []any{group("system:authenticated"), group("system:unauthenticated")}},
		{name: "discovery", role: "system:discovery", subjects: []any{group("system:unauthenticated")}},
		{name: "OpenShift's own", role: "system:openshift:public-info-viewer", subjects: []any{group("system:unauthenticated")}},
		{name: "OpenShift 4.15's reviewer", role: "self-access-reviewer", subjects: []any{group("system:unauthenticated")}},
		{name: "OpenShift 4.15's token deleter", role: "system:oauth-token-deleter", subjects: []any{group("system:unauthenticated")}},
		{name: "OpenShift 4.15's webhook", role: "system:webhook", subjects: []any{group("system:unauthenticated")}},
		{name: "OpenShift 4.15's impersonation", role: "system:scope-impersonation", subjects: []any{group("system:unauthenticated")}},
		{name: "anybody who signed in may edit", role: "edit", subjects: []any{group("system:authenticated")}, who: "system:authenticated"},
		{name: "anybody who signed in may administer namespaces", role: "admin", subjects: []any{group("system:authenticated")}, who: "system:authenticated"},
		{name: "a Role of the administrator's name", role: "cluster-admin", kind: "Role", subjects: []any{group("system:authenticated"), account("shop", "web")}},
		{name: "a user's own name", role: "view", subjects: []any{group("system:anonymous"), user("system:unauthenticated")}},
		{name: "an account runs it all", role: "cluster-admin", subjects: []any{account("velero", "server"), account("shop", "web")}, admin: "velero/server"},
		{name: "an account of kube-system", role: "cluster-admin", subjects: []any{account("kube-system", "x")}},
		{name: "people run it all", role: "cluster-admin", subjects: []any{user("jo"), group("system:masters")}},
		{name: "an account of kube-system, then another", role: "cluster-admin", subjects: []any{account("kube-system", "x"), account("shop", "web")}, admin: "shop/web"},
		{name: "an account by its user name", role: "cluster-admin", subjects: []any{user("system:serviceaccount:shop:web")}, admin: "shop/web"},
		{name: "one of kube-system by its user name", role: "cluster-admin", subjects: []any{user("system:serviceaccount:kube-system:x")}},
		{name: "every account", role: "cluster-admin", subjects: []any{group("system:serviceaccounts")}, admin: "system:serviceaccounts"},
		{name: "every account of a namespace", role: "cluster-admin", subjects: []any{group("system:serviceaccounts:shop")}, admin: "system:serviceaccounts:shop"},
		{name: "every account of kube-system", role: "cluster-admin", subjects: []any{group("system:serviceaccounts:kube-system")}},
		{name: "every account may only look", role: "view", subjects: []any{group("system:serviceaccounts")}},
	} {
		t.Run(row.name, func(t *testing.T) {
			kind := row.kind
			if kind == "" {
				kind = "ClusterRole"
			}
			binding := map[string]any{"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRoleBinding", "metadata": map[string]any{"name": "b"},
				"roleRef": map[string]any{"kind": kind, "name": row.role}, "subjects": row.subjects}
			facts := derive(t, "rbac.authorization.k8s.io", "clusterrolebindings", "ClusterRoleBinding", object(t, binding)).Facts
			if got := facts[OpenToAnybody].StringMap["who"]; got != row.who {
				t.Errorf("open to %q, want %q", got, row.who)
			}
			if got := facts[AdminAccount].StringMap["account"]; got != row.admin {
				t.Errorf("administrator %q, want %q", got, row.admin)
			}
		})
	}
}
