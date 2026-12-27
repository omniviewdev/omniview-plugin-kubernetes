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
	mirrorPodMarker = "kubernetes.io/config.mirror"
)

// nodeKinds are the kinds that are judged by whether their containers can take over the node. A DaemonSet is not: an agent on every node needs what it asks for.
var nodeKinds = map[groupResource]bool{pods: true, deployments: true, {"apps", "statefulsets"}: true, {"batch", "cronjobs"}: true}

var controlsNodeField = problemField(ControlsNode, "While a container of it can take over its node: the first reason why.")

// standsAlone says whether a Pod is judged itself: one with a controller is its workload's to say, and a mirror Pod is what its node runs from its own files.
func standsAlone(metadata map[string]any) bool {
	annotations, _ := metadata["annotations"].(map[string]any)
	_, mirror := annotations[mirrorPodMarker]
	return !mirror && controllerKind(metadata) == ""
}

// controlsNode puts why a Pod spec lets whoever breaks into it take over the node: a privileged container, the node's processes with the right to trace or
// administer them, or a volume that holds what the node is run by.
func controlsNode(spec map[string]any, facts map[string]resource.FactValue) {
	hostPID := spec["hostPID"] == true
	tracing := ""
	for _, category := range podCategories {
		containers, _ := spec[category.field].([]any)
		for _, value := range containers {
			container, _ := value.(map[string]any)
			security, _ := container["securityContext"].(map[string]any)
			if security["privileged"] == true {
				putProblem(facts, ControlsNode, map[string]string{"why": "privileged"})
				return
			}
			if !hostPID || tracing != "" {
				continue
			}
			capabilities, _ := security["capabilities"].(map[string]any)
			added, _ := capabilities["add"].([]any)
			for _, value := range added {
				name, _ := value.(string)
				switch name = strings.TrimPrefix(name, "CAP_"); name {
				case "SYS_ADMIN", "SYS_PTRACE", "ALL":
					tracing = "hostPID with " + name
				}
			}
		}
	}
	if tracing != "" {
		putProblem(facts, ControlsNode, map[string]string{"why": tracing})
		return
	}
	volumes, _ := spec["volumes"].([]any)
	for _, value := range volumes {
		volume, _ := value.(map[string]any)
		host, _ := volume["hostPath"].(map[string]any)
		if held := text(host, "path"); held != "" && givesNode(path.Clean(held)) {
			putProblem(facts, ControlsNode, map[string]string{"why": "hostPath " + held})
			return
		}
	}
}

// nodeFiles are what gives the node away: its system's files, its kubelet's and the sockets of its container runtimes.
var nodeFiles = []string{
	"/etc", "/root", "/proc", "/var/lib/kubelet", "/etc/kubernetes",
	"/run/docker.sock", "/var/run/docker.sock",
	"/run/containerd/containerd.sock", "/var/run/containerd/containerd.sock", "/run/k3s/containerd/containerd.sock",
	"/run/crio/crio.sock", "/var/run/crio/crio.sock",
	"/run/cri-dockerd.sock", "/var/run/cri-dockerd.sock",
}

// givesNode says whether a directory of the node is one of nodeFiles, or holds one.
func givesNode(held string) bool {
	return held == "/" || slices.ContainsFunc(nodeFiles, func(file string) bool {
		rest, under := strings.CutPrefix(file, held)
		return under && (rest == "" || rest[0] == '/')
	})
}

// The roles that clusters bind to anybody themselves: what they give is what every client needs to find its way.
var shippedForAnybody = []string{"system:public-info-viewer", "system:discovery", "system:basic-user", "system:service-account-issuer-discovery"}

// bindingExposure puts what a ClusterRoleBinding gives to anybody, and whether it makes a program the cluster's administrator. It reads every subject: the
// subjects fact holds the first of them only.
func bindingExposure(object, _ map[string]any, facts map[string]resource.FactValue) {
	reference, _ := object["roleRef"].(map[string]any)
	role := text(reference, "name")
	admin := role == clusterAdmin && text(reference, "kind") == "ClusterRole"
	anybody, account := "", ""
	subjects, _ := object["subjects"].([]any)
	for _, value := range subjects {
		subject, _ := value.(map[string]any)
		kind, name, namespace := text(subject, "kind"), text(subject, "name"), text(subject, "namespace")
		switch {
		case kind == "User" && name == "system:anonymous", kind == "Group" && name == "system:unauthenticated":
			anybody = name
		case admin && anybody == "" && kind == "Group" && name == "system:authenticated":
			anybody = name
		case admin && account == "" && kind == "ServiceAccount" && namespace != "" && namespace != "kube-system":
			account = namespace + "/" + name
		}
	}
	if anybody != "" && !slices.Contains(shippedForAnybody, role) {
		putProblem(facts, OpenToAnybody, map[string]string{"who": anybody, "role": role})
	}
	if account != "" {
		putProblem(facts, AdminAccount, map[string]string{"account": account})
	}
}
