# Kubernetes for Omniview

Work with your Kubernetes clusters in [Omniview](https://omniview.dev): browse what runs in them, read logs, open shells and change objects.

## What it does

- **Clusters.** Each context of your kubeconfig files is a connection. Group connections with folders, tags and pins.
- **Objects.** An overview of the cluster, lists and pages for its objects, custom resources included, and a choice of namespaces.
- **Changes.** Edit YAML with a dry run first. Delete, scale, restart, pause and resume.
- **Logs and terminals.** Follow logs, open a shell in a container, add a debug container to a Pod, or open a shell on a node.
- **Port forwarding** from your computer to a Pod or a Service.
- **Helm.** See the releases in a cluster and what each one installed. Install, upgrade, roll back and uninstall a release. Each change is reviewed first, and can be followed and stopped.
- **Helm across clusters.** All releases of your connected clusters in one list, the versions of each chart side by side, and which releases have a newer chart.
- **Charts.** Search the charts of all your repositories, open a chart of a registry by its name, look into a chart and compare two versions of it. The digest of a package is compared with the one its repository states. Signatures are not verified.
- **Chart sources.** One list of the chart repositories of your Helm client and of OCI registries. Add one by its address, test, refresh, edit or remove it, log in and log out.
- **Artifact Hub.** Browse and search public charts beside your own sources, and install them from their publisher. Nothing is sent to Artifact Hub until you search there, choose a category or open a chart. Remove it like any other source.
- **Metrics.** CPU and memory now, from metrics-server. History needs Prometheus or Grafana.
- **For other plugins.** Another plugin that asks for them can read and change Nodes, Karpenter node pools and claims, and Flux objects, and can read node overlays, capacity buffers and node classes, whose scripts and instance metadata are never shown to it.

## What it needs

- Omniview. The plugin's page in Omniview says which version each release needs.
- A kubeconfig file with at least one context. By default that is `~/.kube/config`; add other files in **Settings → Kubernetes**.
- The sign-in program that your kubeconfig names, if it names one (for example `aws` or `gke-gcloud-auth-plugin`), installed on your computer.
- Permission in the cluster. The plugin acts as the user of your kubeconfig and can do no more than that user can. What you may not read or change, you cannot read or change here.
- [metrics-server](https://github.com/kubernetes-sigs/metrics-server) for current CPU and memory.

## What it reads and writes

**On your computer**

- It reads your kubeconfig files and watches them for changes. It does not change them.
- It keeps its settings, your preferences and a note of each node shell Pod that still exists in Omniview's own folder.
- It reads and changes the chart repositories and logins of your Helm client, so both see the same ones. A login goes where the client keeps it, which for a repository is plain text in `repositories.yaml`.
- While a cluster is connected, Omniview also follows its main resource types and saves their changes on this computer. You can change this in **Settings → Resource History**.

**In your clusters**

Secret values stay hidden until you reveal a key. The plugin changes something only when you ask for it:

- What you edit, delete or act on.
- A **Helm** change does what its review showed, after you approve it. An upgrade or a rollback can delete objects, and data with them; the review names what holds data. Before an install or an upgrade the review also says what the cluster lacks for its Pods to start: a storage or ingress class, a Secret or ConfigMap, their admission, or room on the nodes. A note that you give it is stored in the release, for everybody who can read that. What a hook of a chart does, and what an operator does with an object, the review cannot know. The history of a release can also compare it with the cluster, when you ask for it: what differs, and which program wrote it. Leaving the page does not stop a change. Closing the connection or quitting Omniview does, and can leave the release unfinished; its page then says how to go on.
- A **debug container** is added to the Pod you choose. Kubernetes cannot remove it again: it runs until its program ends or the Pod is deleted.
- A **node shell** creates a Pod on the node, in `kube-system` unless you set another namespace. Omniview asks you before it creates the Pod. The Pod is privileged and shares the node's processes and network, so it has root on the node. The plugin deletes it when you close the shell or quit Omniview. If it cannot, for example because Omniview was killed or the cluster was out of reach, it deletes it the next time you connect to that cluster from the same computer. If the cluster does not allow you to delete it, Omniview tells you the Pod's name. A Pod in which no shell was opened ends itself after 5 minutes. Kubernetes ends every other after 4 hours, although a Pod that has ended stays listed until it is deleted.

When you **approve a certificate request**, Omniview shows whom the certificate would be for and warns of the identities that Kubernetes itself defines as powerful. It does not read your role bindings: a group of your own that is bound to `cluster-admin` gets no warning.

A **port forward** opens a port on your computer and creates nothing in the cluster.

## Get help

- In Omniview, open **Help → Report a Problem**.
- Or open an issue on [GitHub](https://github.com/omniviewdev/omniview-plugin-kubernetes/issues). Do not paste kubeconfig files, tokens or Secret values.

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
