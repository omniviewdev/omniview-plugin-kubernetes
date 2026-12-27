package facts

import (
	"path"
	"slices"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// What is weakly secured, for the checks of the security pack: a workload that whoever breaks into it can take its node with, and rights that too many have.
// A fact is there only where that is so.
const (
	ControlsNode    = "controlsNode"
	OpenToAnybody   = "openToAnybody"
	AdminAccount    = "adminAccount"
	clusterAdmin    = "cluster-admin"
	systemNamespace = "kube-system"
	mirrorPodMarker = "kubernetes.io/config.mirror"
	// nodeShellMarker is the label of the Pod that the node shell of this plugin makes (exec.nodeShellLabel): a privileged Pod that a person asked for, while it is open.
	nodeShellMarker = "omniview/node-shell"
)

// nodeKinds are the kinds that are judged by whether their containers can take over the node. A DaemonSet is not: an agent on every node needs what it asks for.
var nodeKinds = map[groupResource]bool{pods: true, deployments: true, {"apps", "statefulsets"}: true, {"batch", "cronjobs"}: true}

var controlsNodeField = problemField(ControlsNode, "While a container of it can take over its node: the first reason why.")

// runsOnNode says whether an object is asked, being one that runs something that is its own to say: a workload that is not scaled to zero, or a Pod that has not
// finished and stands alone. A Pod with a controller is its workload's to say, a mirror Pod is what its node runs from its own files, and the Pod of this
// plugin's node shell was asked for.
func runsOnNode(object, metadata map[string]any, pod bool) bool {
	if !pod {
		spec, _ := object["spec"].(map[string]any)
		replicas, set := spec["replicas"]
		return !set || replicas != int64(0)
	}
	status, _ := object["status"].(map[string]any)
	annotations, _ := metadata["annotations"].(map[string]any)
	labels, _ := metadata["labels"].(map[string]any)
	_, mirror := annotations[mirrorPodMarker]
	nodeShell := labels["app.kubernetes.io/managed-by"] == "omniview" && labels[nodeShellMarker] == "true"
	return !mirror && !nodeShell && status["phase"] != "Succeeded" && status["phase"] != "Failed" && controllerKind(metadata) == ""
}

// controlsNode puts why a Pod spec lets whoever breaks into it take over the node: a privileged container or one with every capability, the node's processes with
// the right to trace or administer them, or a mounted volume that holds what the node is run by.
func controlsNode(spec map[string]any, facts map[string]resource.FactValue) {
	hostPID := spec["hostPID"] == true
	reason := ""
	for _, category := range podCategories {
		containers, _ := spec[category.field].([]any)
		for _, value := range containers {
			container, _ := value.(map[string]any)
			security, _ := container["securityContext"].(map[string]any)
			if security["privileged"] == true {
				putProblem(facts, ControlsNode, map[string]string{"why": "privileged"})
				return
			}
			if reason != "" {
				continue
			}
			capabilities, _ := security["capabilities"].(map[string]any)
			added, _ := capabilities["add"].([]any)
			for _, value := range added {
				name, _ := value.(string)
				switch name = strings.TrimPrefix(name, "CAP_"); {
				case name == "ALL":
					reason = "capability ALL"
				case hostPID && (name == "SYS_ADMIN" || name == "SYS_PTRACE"):
					reason = "hostPID with " + name
				}
			}
		}
	}
	if reason != "" {
		putProblem(facts, ControlsNode, map[string]string{"why": reason})
		return
	}
	volumes, _ := spec["volumes"].([]any)
	for _, value := range volumes {
		volume, _ := value.(map[string]any)
		host, _ := volume["hostPath"].(map[string]any)
		if held := text(host, "path"); held != "" {
			if reached := reachesNode(spec, text(volume, "name"), held); reached != "" {
				putProblem(facts, ControlsNode, map[string]string{"why": "hostPath " + reached})
				return
			}
		}
	}
}

// reachesNode is the directory of the node that gives it away, as some container of a Pod spec mounts it from a volume of the hostPath held, or empty. A mount
// with a subPath holds that part of the directory only.
func reachesNode(spec map[string]any, volume, held string) string {
	for _, category := range podCategories {
		containers, _ := spec[category.field].([]any)
		for _, value := range containers {
			container, _ := value.(map[string]any)
			declared, _ := container["volumeMounts"].([]any)
			for _, value := range declared {
				mount, _ := value.(map[string]any)
				if mount["name"] != volume {
					continue
				}
				part := text(mount, "subPath")
				reached, writable := path.Join(held, part), mount["readOnly"] != true
				// What is only read of the node's configuration and processes may tell secrets, which is another thing than owning the node.
				readingOnly := !writable && (reached == "/etc" || reached == "/proc")
				gives := holdsOne(reached, nodeFiles) || writable && holdsOne(reached, programFiles)
				if !gives || readingOnly {
					continue
				}
				if part == "" {
					return held
				}
				return reached
			}
		}
	}
	return ""
}

// nodeFiles are what gives the node away to whoever sees it: its system's files, its kubelet's and the sockets of its container runtimes. programFiles give it to
// whoever may write them: what the node runs.
var (
	nodeFiles = []string{
		"/etc", "/root", "/proc", "/var/lib/kubelet", "/etc/kubernetes",
		"/run/docker.sock", "/var/run/docker.sock",
		"/run/containerd/containerd.sock", "/var/run/containerd/containerd.sock", "/run/k3s/containerd/containerd.sock",
		"/run/crio/crio.sock", "/var/run/crio/crio.sock",
		"/run/cri-dockerd.sock", "/var/run/cri-dockerd.sock",
	}
	programFiles = []string{"/bin", "/sbin", "/lib", "/lib64", "/boot", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/lib64", "/usr/local/bin", "/usr/local/sbin"}
)

// holdsOne says whether a directory of the node is one of files, or holds one.
func holdsOne(held string, files []string) bool {
	return held == "/" || slices.ContainsFunc(files, func(file string) bool {
		rest, under := strings.CutPrefix(file, held)
		return under && (rest == "" || rest[0] == '/')
	})
}

// The roles that clusters bind to anybody themselves: what they give is what every client needs to find its way. Those of OpenShift are of 4.16 and, the ones
// below, of the versions before, whose bindings an upgraded cluster keeps.
var shippedForAnybody = []string{
	"system:public-info-viewer", "system:discovery", "system:basic-user", "system:service-account-issuer-discovery",
	"system:openshift:public-info-viewer",
	// OpenShift up to 4.15 binds these to the unauthenticated itself.
	"self-access-reviewer", "system:oauth-token-deleter", "system:webhook", "system:scope-impersonation",
}

// programs is what a subject of a binding names where it is a program outside kube-system, or every program: a ServiceAccount, by its own kind or by its user
// name, or a group of ServiceAccounts. It is empty for a person, a group of people and what is in kube-system.
func programs(kind, name, namespace string) string {
	switch {
	case kind == "ServiceAccount" && namespace != "" && namespace != systemNamespace:
		return namespace + "/" + name
	case kind == "User":
		if rest, ok := strings.CutPrefix(name, "system:serviceaccount:"); ok {
			if namespace, name, ok := strings.Cut(rest, ":"); ok && namespace != systemNamespace {
				return namespace + "/" + name
			}
		}
	case kind == "Group" && strings.HasPrefix(name, "system:serviceaccounts") && name != "system:serviceaccounts:"+systemNamespace:
		return name
	}
	return ""
}

// bindingExposure puts what a ClusterRoleBinding gives to anybody, and whether it makes a program the cluster's administrator. It reads every subject: the
// subjects fact holds the first of them only. Of several programs the first is named.
func bindingExposure(object, _ map[string]any, facts map[string]resource.FactValue) {
	reference, _ := object["roleRef"].(map[string]any)
	role := text(reference, "name")
	cluster := text(reference, "kind") == "ClusterRole"
	admin := cluster && role == clusterAdmin
	// What anybody who can sign in must not have: the roles that change what runs.
	broad := cluster && (role == clusterAdmin || role == "admin" || role == "edit")
	anybody, account := "", ""
	subjects, _ := object["subjects"].([]any)
	for _, value := range subjects {
		subject, _ := value.(map[string]any)
		kind, name, namespace := text(subject, "kind"), text(subject, "name"), text(subject, "namespace")
		switch {
		case kind == "User" && name == "system:anonymous", kind == "Group" && name == "system:unauthenticated":
			anybody = name
		case broad && anybody == "" && kind == "Group" && name == "system:authenticated":
			anybody = name
		case admin && account == "":
			account = programs(kind, name, namespace)
		}
	}
	if anybody != "" && !slices.Contains(shippedForAnybody, role) {
		putProblem(facts, OpenToAnybody, map[string]string{"who": anybody, "role": role})
	}
	if account != "" {
		putProblem(facts, AdminAccount, map[string]string{"account": account})
	}
}
