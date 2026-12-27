#!/usr/bin/env bash
# Renders ten public charts with their default values into checks/corpus, keeping the workloads, bindings and cluster roles. checks_corpus_test.go runs every
# check that is on by default over them. It needs helm and yq (mikefarah, v4) and the network, and no cluster: helm template reads none.
set -euo pipefail
export KUBECONFIG=/dev/null

out="$(cd "$(dirname "$0")/.." && pwd)/checks/corpus"
work="$(mktemp -d "${TMPDIR:-/tmp}/checks-corpus.XXXXXX")"
trap 'rm -rf "$work"' EXIT
export HELM_CACHE_HOME="$work/cache" HELM_CONFIG_HOME="$work/config" HELM_DATA_HOME="$work/data"

kinds='^(Deployment|StatefulSet|DaemonSet|ReplicaSet|Job|CronJob|Pod|ClusterRole|ClusterRoleBinding|RoleBinding)$'

render() { # repository chart version namespace
	echo "$2 $3" >&2
	# Without its labels and annotations an object is what the checks read of it: no check reads either.
	helm template "$2" "$2" --repo "$1" --version "$3" --namespace "$4" --no-hooks |
		yq "select(.kind // \"\" | test(\"$kinds\")) | del(.metadata.labels, .metadata.annotations, .spec.template.metadata, .spec.jobTemplate.spec.template.metadata) | ... comments=\"\"" \
			>"$work/$2-$3.yaml"
}

render https://prometheus-community.github.io/helm-charts kube-prometheus-stack 96.11.0 monitoring
render https://argoproj.github.io/argo-helm argo-cd 10.20.14 argocd
render https://kubernetes.github.io/ingress-nginx ingress-nginx 4.15.1 ingress-nginx
render https://charts.jetstack.io cert-manager v1.22.0 cert-manager
render https://charts.external-secrets.io external-secrets 3.0.0 external-secrets
render https://kubernetes-sigs.github.io/metrics-server/ metrics-server 3.14.0 kube-system
render https://helm.cilium.io cilium 1.20.6 kube-system
render https://kubernetes-sigs.github.io/aws-ebs-csi-driver aws-ebs-csi-driver 2.70.0 kube-system
render https://vmware-tanzu.github.io/helm-charts velero 12.2.6 velero
render https://grafana.github.io/helm-charts promtail 6.17.1 monitoring

mkdir -p "$out"
rm -f "$out"/*.yaml
cp "$work"/*.yaml "$out"/
