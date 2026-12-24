Work with every resource in your Kubernetes clusters from Omniview. Tables update live, and shells, logs and port forwards are actions on the resource itself.

## What you can do

- **Browse everything.** Built-in and custom resources share the same live tables, with search, namespace filters and columns made from any label or annotation.
- **Edit safely.** Create and change resources in a form or in YAML, checked against the cluster's own schemas.
- **Open a shell.** Run commands in any container, attach a debug container when the image has no shell, or open a shell on a node.
- **Follow logs.** Stream several containers at once, or read what a crashed container left behind.
- **Forward ports.** Reach pods, services and workloads from your own machine.
- **Manage Helm.** Browse charts, preview an install, and upgrade or roll back releases.
- **Operate workloads.** Restart a rollout, trigger or suspend a CronJob, and cordon or drain a node.
- **See cluster health.** Follow capacity, workloads and events on the dashboard, and check workloads against [Polaris](https://polaris.docs.fairwinds.com) best practices.

## Get started

1. Install the plugin in Omniview.
2. Open Kubernetes. The clusters in `~/.kube/config` are already listed. Add other kubeconfig files in the plugin's settings.
3. Choose a cluster and connect.

## What you need

- Omniview 0.36.0 or later, on macOS, Linux or Windows.
- A kubeconfig that can reach your cluster. The plugin can do what that account is allowed to do, and nothing more.
- [metrics-server](https://github.com/kubernetes-sigs/metrics-server) for current CPU and memory. Connect Prometheus to see history.

## Help

Read the [documentation](https://github.com/omniviewdev/omniview-plugin-kubernetes#documentation) or [report a problem](https://github.com/omniviewdev/omniview-plugin-kubernetes/issues).
