# Migrating

What moved or was removed in this plugin, and where it went. The repository keeps no old path.

| You used | Now use |
| --- | --- |
| The `generators/` folder | Deleted. No build read it. |
| `MARKETPLACE.md` | `PUBLISHING.md`, in the same repository. |
| The connections table's saved columns, `table.v1` (carried into the host's interim column store while the host held no list for the page: `organization/table.ts`, `useConnectionsColumns`) | Not read, and nothing is carried over: the host's layout store starts with no list for the page, so the table draws the columns it declares until the person chooses them again with its Columns command. The host keeps the choice with every other table's, under the scope `page:connections`. What the carry-over had filed in the interim store is not read either. The stored `table.v1` value (`<state root>/plugins/kubernetes/data/table.v1.json`) stays on disk, unread. |
