# K2a-k8s: the Pod view is extensible by other plugins

Branch `ext/k2a-pod-points`, cut from `feature/ui-next` at 0b697fd (K1). Host vendored from origin/main 01c4922d6. Not pushed.

## What it does

Another plugin (Argo's, say) can add to the Pod view with no release of this plugin: a tab on the Pod's page (`kubernetes/pod-tabs`), an item in the Pod's menu (`kubernetes/pod-actions`: the header ⋯, each row of the Pods list and the tab of a Pod shell session) and a card in its Overview (`kubernetes/pod-overview`). The facts, their bounds and the stability promise are in `README.md` and in the comments of `ui/extension-points/index.ts` (package 1.1.0).

## Decisions

- **One fact set for the tab and the menu, a smaller one for the card.** The SDK gives a `section` protocol no `optional` (`packages/omniviewdev-runtime/src/ui/extensions/v1.ts:13`), so a card cannot publish a fact that may be unknown. `pod-overview` publishes the five that every Pod with a phase has and is not placed for one without; a contributor that needs more binds a tab or a menu item.
- **22 facts, three required.** The owner's list plus `status` (kubectl's word: `phase` says `Running` for a Pod in `CrashLoopBackOff`) and `managedBy` (the label the Deployment and terminal points already publish). Labels: the sorted KEYS (any label can be tested by presence) and the values of the six recommended `app.kubernetes.io/*` labels, because Argo and Helm name an application there. Annotations: ONE, `kubectl.kubernetes.io/default-container`, because the others are unbounded and can hold a manifest or a secret. Never the environment, spec, status or volumes.
- **Unknown is absent** (the host's three states). Absent is a missing key; a list over 64 entries or an entry over 256 units is absent, never cut. `capabilities` is read with `readFact`: only a CURRENT observation of a watched connection says anything; `[]` is said only when the connection's facts are watched and the backend left the fact out.
- **The connection is not a fact.** K1's rule stands (a connection ID is a fact only when a point publishes it); a contributor with a backend of its own cannot learn which cluster the Pod is in from these points. A later major could add it.
- **The terminal.** The screen keeps `terminal-actions` (K1's published point, its own facts). A menu has one point per surface, so `pod-actions` is placed on the session TAB, which had none: the same verification (`pod/terminal/menu.ts`) serves both.
- **A row's key is the Pod's uid** (`record.reference.incarnation`), the page's `extensionScopeKey` (`locateObject` holds both to `metadata.uid`). `rowDetail` is built with `rowTarget`, the function that makes the link of the row's name.
- **Deployments and Services** state `tabPoints` and give their rows `rowDetail`, as asked. The host asks `rowDetail` only for a row that has a menu point, and those lists have none (K1 declared no menu point for them), so nothing changes on them until one is declared.
- **No `menuOutlet` to move**: K1 left no `DetailTabContent.menuOutlet`; the header menu is `DetailView.headerMenuOutlet`.
- **A row keeps its record** (`rowModel(..., keepRecord)`, only the Pod, Deployment and Service rows): what a menu publishes is the object's, which the list's row does not hold. The connection's capabilities reach a row's menu through a store the mounted Pods page fills (`extensions/capabilities.ts`), since a row's menu is made outside React.

## Verification (macOS arm64, `ui/` and the repo root)

- After the re-vendor and before any change: `pnpm install --frozen-lockfile`, `pnpm run lint`, `typecheck`, `pnpm test` (129 files, 4,960 tests), `test:scripts` (41), `pnpm run build` and `check-bundle`; `go build ./...`, `go vet ./...`, `go test ./... -count=1`: all green.
- At the head: lint 0 warnings, typecheck (the plugin, its extensions config and the contributor fixture), `pnpm test` 132 files, 4,997 tests, `test:scripts` 43, build and `check-bundle`. Go is untouched since the re-vendor.
- Mutations (a scratch copy, one exact-string change each, the tests run, the file restored): 47 unit mutants and 5 contract mutants; every one is killed but two equivalent ones (dropping the explicit `stale` case of an exhaustive switch; a no-op cast).

## Not verified

- **The real host.** Nothing was run against a built host or a cluster: not the contributed tab, the menu items on the header and on a row, the row's "open tab", the command's question and result, the Overview card, the Extensions page and the slot overlay, in either engine. The wiring is held by unit tests of the pages' hooks and of the list definitions, and the contributor binds to the owner's catalogue by the host's decoder, not by the host's authority.
- The session tab's menu on a real Pod shell (unit-tested only).
- Windows, Linux, the native window.
