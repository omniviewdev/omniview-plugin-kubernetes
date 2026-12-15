# Migrating

What moved or was removed in this plugin, and where it went. The repository keeps no old path.

| You used | Now use |
| --- | --- |
| The `generators/` folder | Deleted. No build read it. |
| `MARKETPLACE.md` | `PUBLISHING.md`, in the same repository. |
| `ResolveRelationships` of a native type (the Pods a DaemonSet or a StatefulSet owns, the ReplicaSets of a Deployment, the Pods of a Node, the target of an HPA, the role of a binding, read from the cluster on request), and the declarations that had no extractor and only gave it its descriptors | The provider answers `UNSUPPORTED`. Every relationship is a declaration the host reads from the body of the object (`GetRelationships`): what a Pod, a ReplicaSet or a Job is owned by is declared by the owned object, an HPA declares the workload it manages, a RoleBinding the Role or ClusterRole it uses, an EndpointSlice the Service it is `member_of` and the Pods it `exposes`. What no path says is a derived link: a StatefulSet `uses` its claims, a binding holds `kubernetes.grants` for the ServiceAccounts it names. A host that reads its history answers "what does this own" from the Pods that name their owner. Until the host's delete review reads that answer, the review of a DaemonSet or a StatefulSet lists no Pods as dependents. |
| The connections table's saved columns, `table.v1` (carried into the host's interim column store while the host held no list for the page: `organization/table.ts`, `useConnectionsColumns`) | Not read, and nothing is carried over: the host's layout store starts with no list for the page, so the table draws the columns it declares until the person chooses them again with its Columns command. The host keeps the choice with every other table's, under the scope `page:connections`. What the carry-over had filed in the interim store is not read either. The stored `table.v1` value (`<state root>/plugins/kubernetes/data/table.v1.json`) stays on disk, unread. |
