# LKP-k8s: one platform and one region for a connection

Branch `landing/lkp-one-platform`, cut from `feature/ui-next` at e2af1293 (LK13). UI only; Go untouched. Slice LKP.

## The problem

The landing derived the platform and the region two ways. `rowsOf` (`model.ts`, through `configFacts`) read the connection's labels: the table's facets, the folders' rules, the search tokens and the settings page used it. `platformOf` and `regionOf` (`facts.ts`) put the cluster's own report first: the cards, the quick view and the Region cell used them. A kind cluster behind an EKS-looking context said `kind` on its card and `EKS` in the Platform facet, in a rule `Platform equals EKS` and in `platform:eks`.

## The rule

**What the connection's labels state, else not known.** One value, from `rowsOf`; the cell, the card, the quick view, the settings page, the facets and their counts, the folders' rules, the search tokens and the sidebar read it. `statedOf` (`facts.ts`) draws it as a cell does (the dash, with what is missing and why, for a value that is not known). The rule is written once, on `configFacts`.

Why not the cluster's report first: the sidebar's navigator, the folders' membership and the saved views are made from the host's list alone, for every connection at once, with no read of any (`useSidebarNodes`: "Nothing is counted there: no connection is read"). The cluster's report is a hook for each connection (`useConnectionMetadata`; the multi-connection hook is not in the shared `runtime/ui/v1`), so only a mounted row has it. Live-first would make a connection that is connected, one that is not and one nobody mounted say different things at one moment, and a rule would file it in different folders as reads arrive. A label never moves.

## What changes, and for whom

- `platformOf`, `regionOf` and the helpers only they used (`said`, `asIs`) are deleted; no alias. `FactValue` reads the metadata for the version only (one subscription for a row, not three).
- **What a person sees** differs only for a connection whose labels and cluster say different things (a kind cluster under an EKS context: now `EKS` everywhere) or whose labels state nothing (a k3s or OpenShift cluster, or a region only the Nodes say: the cluster says it, the labels do not, so the cell, card and quick view now show the dash, `The kubeconfig does not state a platform for this connection.`). The Overview of an opened cluster still says the cluster's own words (`EKS · kind · v1.34.0`: the platform and the distribution, two facts).
- **Stored data:** nothing changes and none is rewritten. A folder's rule, a saved view's platform or region and a saved search read the row's value, which is what they read before: nobody's membership or result moves. Only the cards, the quick view and the Region cell move, for the connections above.
- Not touched: `extensions/connection.ts` (the `provider` and `region` keys given to contributors of More actions are the cluster's first; they are asked, never drawn).

## Size

Product: **32 lines added, 71 removed** (`facts.ts` 16/57, `parts.tsx` 13/11, `quick.ts` 3/3). Tests: 29 added, 36 removed (`pages.test.tsx`).

## Tests and mutants

One test (`pages.test.tsx`, "says one platform and one region …"): a connection whose labels say EKS in us-east-1 and whose cluster says kind in eu-west-1, connected; one disconnected with a last-known k3s and region; one with no labels whose cluster says kind. Asserts the same value in the table cell, the card, the quick view (and the folder `Platform equals EKS` it is filed in), the facet param and the `platform:eks` search; the version stays the cluster's and last known when it is not connected; what the labels do not state is the dash on every surface. The settings page's existing test (label EKS, cluster kind/eu-west-1) pins its card.

Mutants (scratch copy, the deleted derivation put back at one surface at a time): the cells and the cards for both facts, the platform cell alone, the region cell alone, the quick view's platform, the quick view's region, the settings page's platform, its region: **7 of 7 killed**. Gates: lint, `pnpm run build`, vitest (148 files, 5284 tests), script tests (44) pass.

## Real runs (2026-12-01, Chromium and WebKit, headless, 1440x900, server mode, macOS arm64)

Host `bin/Omniview-server` of `lk-host3` (8280a0d67), private HOME and ports, the plugin's UI from this tree on the LK13 plugin binary; a kind cluster (`lkp`, v1.34.0, deleted after) under three contexts (two EKS ARNs, `prod-use1` us-east-1 and `prod-euw1` eu-west-1, and `lab-plain`) and three that cannot connect (an EKS ARN, a GKE name, a plain name); folders `On EKS` (rule `Platform equals EKS`) and `On kind` (`Platform equals kind`). `/tmp/lkp/run.mjs`. For `prod-use1`, `prod-euw1`, `lab-plain` and `payments-prod`, connected and after `prod-euw1` was disconnected: quick view, settings page, card and table Region cell agree with each other and with the labels (EKS/us-east-1, EKS/eu-west-1, not known, GKE/us-central1); the Platform facet is `EKS` (3) and `GKE` (1), never `kind`; `On EKS` holds 3 and `On kind` 0; `platform:eks` finds the three EKS-labelled, `platform:kind` none. **Chromium 43 of 43, WebKit 43 of 43**, no 4xx, page error or console error beyond the host's two baseline lines of every browser run (the `HEAD /wails/custom.js` abort and the "Browser Environment Detected" warning).

Showcase (`~/Notes/omniview/landing-shots/`, `2026-12-01_LKP_*`, two views per engine): the quick view of an EKS-labelled kind cluster beside the table, and its settings page.
