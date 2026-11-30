# K2b1-k8s: the plugin adopts EX13, the Pod card has the Pod's facts, Deployments and Services have menus and say which object they are on

Branch `ext/k2b1-adopt-and-actions`, cut from `feature/ui-next` at a862f04 (K2a). Host vendored from origin/main e15d03418 (EX13, #868). Not pushed. This note supersedes `K2a-k8s.md` where that says the card has five facts and that Deployment and Service rows have no menu.

## What it does

- **A command says which object it was chosen for, by name.** The host's question before a contributed command and the title of its notice name the object, never a key (host `status/EX13.md`). On the page of one object the host says the page's heading: every page of the plugin names its object by the route's `name` (a test holds that for the Pod page and for every kind's page). On a row of a list the host asks the list's `rowLabel` when the row's menu opens, and every list that has a row menu (Pods, Deployments, Services) gives one.
- **The Pod's Overview card is given what the tab and the menu are given.** `pod-section@1` declares the same 23 facts as `pod-view@1` and `pod-menu@1`, and the card is placed for every located Pod.
- **Deployments and Services have menus** (`kubernetes/deployment-actions`, `kubernetes/service-actions`): the ⋯ menu in the header of the object's page and the context menu of its row. A row item can open a contributed Deployment or Service tab: the page opens with the tab selected, and Back returns to the list.
- **Every one of those points says WHICH object it is on** (the lead's decision after the first review): a contributor of a Deployment or Service tab, menu item or command is given the object's `name`, `namespace` and `uid`, as on the Pod points.

## The facts of every point

● is always there (an object that cannot say its name, namespace and uid has no facts at all and places nothing); ○ is there only when known, ABSENT otherwise (never `''`, `0` or `[]` made up). The tabs and the menu of an object publish the same facts, and a Deployment's and a Service's menu two more. `ui/scripts/extensions-catalogue.test.mjs` pins every column.

| Fact | Meaning | Pod (tabs, menu, card) | Deployment tabs | Deployment menu | Service tabs | Service menu | Terminal menu |
| --- | --- | :-: | :-: | :-: | :-: | :-: | :-: |
| `name`, `namespace`, `uid` | the object's `metadata`; `uid` is its incarnation (the page's scope key) | ● | ● | ● | ● | ● | |
| `kind` | the verified kind: `Deployment`; `Pod` on the terminal | | ● | ● | | | ● |
| `createdAt` | `metadata.creationTimestamp`, an RFC 3339 time | ○ | | ○ | | ○ | |
| `clusterCapabilities` | what the object's cluster serves (the names of `clusterCapabilityNames`; `[]` for none; absent while the connection's facts are not current) | ○ | | ○ | | ○ | |
| `phase`, `status`, `node`, `podIP`, `ownerKind`, `ownerName`, `serviceAccount`, `containers`, `restarts`, `defaultContainer` | a Pod's own (K2a: `restarts` only once every regular container has reported; `defaultContainer` the ONLY annotation, only when it names a regular container) | ○ | | | | | |
| `replicas`, `readyReplicas` | a Deployment's `spec.replicas`; `status.readyReplicas` only when the record has it | | ○ | ○ | | | |
| `type`, `clusterIP` | a Service's `spec.type`; `spec.clusterIP` (`None` for headless, absent for ExternalName) | | | | ○ | ○ | |
| `labelKeys` | the object's own label keys, sorted (`[]` with none) | ○ | ○ | ○ | ○ | ○ | |
| `appName`, `appInstance`, `appVersion`, `appComponent`, `appPartOf`, `appManagedBy` | the values of the six recommended `app.kubernetes.io/*` labels of the object itself | ○ | ○ | ○ | ○ | ○ | |
| `managedBy` | its own `extensions.omniview.dev/managed-by` label, never a Pod template's | ○ | ○ | ○ | ○ | ○ | ○ |

Counts: the Pod's three points 23 facts; `deployment-tabs` 14, `deployment-actions` 16; `service-tabs` 13 (and its read `service-neighbors@1`), `service-actions` 15; `terminal-actions` 2. Never a fact: an annotation (but the one above), a label value (but the recommended six and the manager's), a selector, a port, an external address, the environment, the spec, the status, a volume, an image.

## Decisions

1. **The row label is `namespace/name`** (`shop/api-7d9c6b5f4-x2x8q`) for a namespaced kind, the name alone otherwise, cut at the host's 256 characters (the host says one line of 80). Every list reads every namespace (`kinds/useKindPage.ts`), so two rows can have one name; the page's heading stays the name alone (the route's `name`). `kinds/definition.ts` has the one generic `rowLabel`, given by `listDefinition` to every kind with a `rowOutlet`; a test holds that exactly Pod, Deployment and Service have one and that it is neither the row's key nor the uid.
2. **One fact set for the three Pod points; the package stays 1.1.0, edited in place.** A `section` may declare `optional` facts (EX13), so `pod-section@1` is `{...podFacts, schema}`: `phase` and `status` became optional in it, the K2a rule "the card is placed only for a Pod that has a phase" and `podSectionFacts` are gone. The package is NOT published (`npm view @omniviewdev/kubernetes-extension-points` answers 404, 2026-11-30: not even 1.0.0), so changing 1.1.0, K1's two tab protocols included, breaks nobody; K2a did the same for `capabilities`. `hack/vendor-host.sh` repacks the tarball (the other three packs come out byte for byte the same) and the catalogue test holds it equal to its source. The card is still the widest passive channel: the card of every installed contributor runs on every view of a Pod's page with the facts it asks for (all 23) and no click.
3. **Identity and labels on the Deployment and Service points.** `name`, `namespace`, `uid` are required on all four; `labelKeys`, the six `app.kubernetes.io/*` values and `managedBy` come from the one builder the Pod points use (`extensions/facts.ts`, `labelFacts`), over the object's own labels. **`readyReplicas`**: only when the record has `status.readyReplicas`; the API leaves out a zero, so a Deployment with no ready replica has none (unknown, not 0). **`type` and `clusterIP`: published.** `clusterIP` is an address inside the cluster (what `kubectl get svc` prints in CLUSTER-IP), as sensitive as a Pod's `podIP`, which K2a publishes; `None` is published as it is, which is how a contributor finds a headless Service; an ExternalName Service has none. Never an annotation, selector value, port or external address (an `externalIPs`, `externalName` or load balancer address): tests build a Service that has all of them. The menus are the tabs' facts plus `createdAt` and `clusterCapabilities`, composed from the same constants, so they cannot drift. One behaviour change from K1: an explicitly empty manager label is now absent on a Deployment, as on a Pod (K1 published `''`).
4. **Code.** `extensions/facts.ts` (the bounds, the absence rules, `labelFacts`), `extensions/row.ts` (`rowMenu`: one row menu for the three kinds, the object located the way its page locates it), `extensions/details.ts` (the Deployment's and the Service's facts, menus and placements: nothing is placed for an object without an identity). `KindDetail.placeExtensions` takes the capabilities and may answer nothing; the generic detail page reads the capabilities only for a kind that places something.
5. **Fixtures.** `pod-contributor` has a second Overview card that prints what it was given. `workload-contributor` asks for every fact: its Deployment tab and its Service tab show what they received, `Record Deployment…` (a command that asks first) logs everything it received, the name included, `Describe Service` tells and logs the facts of the Service menu, and the two `Open fixture …` items open the tabs. At most three offers of one contributor at a point (a catalogue test holds it).
6. **Commits.** The EX13 adoption and the two menus are one commit (964d5d2c8c): both change the points package and its tarball, which cannot be split by hunk. The identity and label facts are another (476d285333).

## Verification (macOS arm64)

- After the re-vendor, before any change (f0785ebea1): lint, `typecheck`, vitest (132 files, 5,002 tests), `test:scripts` (44), `build`, `check-bundle`, `go build`, `go vet`, `go test`: green.
- At the head, once, after the last edit: `pnpm install --frozen-lockfile`, `pnpm run lint`, `typecheck` (the plugin, its extensions config and the three fixtures), `pnpm test` (133 files, 5,016 tests), `test:scripts` (44 of 44: the catalogue test builds the owner and the three contributors and decodes them with the host's decoder), `pnpm run build` and `check-bundle`: exit 0. `go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages with tests): exit 0. No Go file changed.
- The builders are tested on a whole object and on odd ones (no labels, no status, zero replicas, a status without the count, odd counts, an empty manager label, a headless Service, an ExternalName Service, no spec, an object without an identity). The new guards were not mutated.

## The real run (2026-11-30, Chromium, a fresh kind cluster, deleted after)

The pictures (80, `/tmp/k2b1/chromium/NN-<name>.png`) and the harness (`/tmp/k2b1/run.mjs`, `lib.mjs`) live outside the repository. Set-up as in K2a: the host from `OMNIVIEW_UI=next task build:server` at e15d03418, the plugin from `hack/package.sh 0.21.2 darwin_arm64`, the three contributors from `node ui/fixtures/package.mjs`, a private HOME and port, `kindest/node:v1.35.0`; the cluster has the Deployment `web` (3 Pods; its own labels hold the manager label `argocd` and a `team` label, an annotation, a selector: none of them published), the Service `web` (two recommended labels, a `tier` label and an annotation) and K2a's Pods, and the CRD that makes the cluster serve `argo`. K1's probe contributor (built against the 1.0.0 text of the two tab protocols) was not installed: it no longer matches them.

**Result: 151 of 152 checks.** K2a's Pod checks all pass (the row command's question and result name the Pod `k2a/<pod>`, the header's `<pod>`; the Pod card prints the 23 facts it was given, equal to kubectl's, and omits the unknown ones on the Pending Pod). The Deployment and Service checks:

| Check | Result |
|---|---|
| `Record Deployment…` from a row, the facts it logged | exactly `{name: web, namespace: k2a, uid (kubectl's), kind: Deployment, replicas: 3, readyReplicas: 3, labelKeys: [app, extensions.omniview.dev/managed-by, team], managedBy: argocd, createdAt, clusterCapabilities: [argo]}` and no other key; the Pod template's labels, the `team` value and the annotation are absent. Its question: "From K2b1 Workload Fixture · k2a/web" (`deployments-row-command-dialog`), from the header "· web" |
| The Deployment tab opened from a row (`deployments-row-open-view-landed`) | THAT Deployment's page, the `Fixture Deployment` tab selected, its input equal to kubectl's (the 14 tab facts present: no `createdAt`, no `clusterCapabilities`); Back returns to the list |
| `Describe Service` from a row, the facts it logged | `{name, namespace, uid, type: ClusterIP, clusterIP: 10.96.97.167, labelKeys: [app.kubernetes.io/instance, app.kubernetes.io/name, tier], appName: web, appInstance: demo, createdAt, clusterCapabilities: [argo]}`: equal to kubectl's; the `tier` value and the annotation absent |
| The Service tab (`service-detail-facts-tab`, `services-row-open-view-landed`) | the same minus the two menu facts; the related read is ready (7 neighbours); Back returns to the list |
| Row and header menus, the Extensions page (`49-extensions-page-filtered-workload`) | as before; the page lists the facts of the four points (16, 14, 15 and 13) and all 7 offers of the workload fixture Active |

The one failing check is `services:header-info-notice`, the harness reading a repeated information notice (open observation 2). Timings (ms): a Pods row's open-view 220, a Deployment row's 194, a Service row's (with the related read) 500, the Extensions page 1,370. **Audit:** no HTTP 4xx or 5xx, no console error; four console warnings `GL Driver Message … GPU stall due to ReadPixels` (xterm's WebGL renderer) and `/wails/custom.js net::ERR_ABORTED` at the load (K2a: the file answers 200). Before the identity change the same harness ran in Chromium and WebKit with the same single failing check; WebKit was not run again after it.

## Open observations for the host (not fixed; the host worktree was not edited)

1. **An information item's notice has no subject.** `ui-next/plugins/host/extensionMenu.ts:281` (`producer.notify({ title: binding.declaration.label, … })`); only a command is given what the menu is about (`:182`). `Describe Service` chosen on two rows says the same title, and the notices fold into one record ("Describe Service 2 times", `ui-next/shell/core/notices/copy.ts:105`).
2. **A repeated information notice can flash and go** (unexplained). Chosen from the header a while after the same words were told from a row, `Describe Service` was matched (its title "Describe Service 2 times" is in the toast's `aria-label`) and was gone within 600 ms; the picture taken after shows no notice. Chosen twice in quick succession in a probe it stays on screen. A folded toast is drawn quietly (its words in `data-text`, `ui-next/shell/notices/Toast.tsx:122-140`), which is also why a reader of the DOM finds only its label.
3. **A header menu can close within 300 ms of opening** (unexplained). The ⋯ menu of the first Pod page (`detail:web1`) opened and was closed again once in the final Chromium run (the harness opens it again, `header-menu-retries:web1` = 1; none on the other pages), and in an earlier run left that check with no item. In a probe of three openings it kept its nine items for 3 s each. The notices of the checks before it were still on screen.
4. K2a's, unchanged: the WebKit `ResizeObserver loop completed with undelivered notifications` page error when a notice is shown with the terminal panel open, and the 422 `omniview:cancelled` of a call the window cancels.

## Not verified

- The native window (WKWebView), Windows and Linux; WebKit after the identity change.
- Mutation of the new guards (K2a's mutation pass was not repeated).
- A contributor built against the K1 text of `deployment-view@1` and `service-view@1` (the host's guide says its binding is parked; not tried); a headless, ExternalName or label-less Service, and a Deployment with no ready replica, on a real host (unit-tested only).
- The host's own CI harness (`scripts/ui-next-pods/pods-cluster.check.mjs`) against this branch.
