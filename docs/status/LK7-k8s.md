# LK7-k8s: folder rules and the matching preview (a folder's automatic members, three-valued, in the counts, the page and the row menu)

Branch `landing/lk7-folder-rules`, on `feature/ui-next` at 2b4fd16 (plugin-sdk v0.25.0, #307: `go.mod` only; the slice was cut at 26f50ae7, LK6b #306, and rebased). Host: the read-only worktree `lk-host2` at 1e9b152f4 (not re-vendored). Slice LK7 of `landing-held-plan.md` (§4.5, §5). Commits: 5059dc6 (rules, evaluation, effective membership, row menu), d9d89d6 (the sheet), 24b7a37 (tests, README), 284407b (first note), 267012a (the reshape of this review: `{ mode, items }`, `name`, `status`, `tag`, unavailable as not known), f35196d (the guards the mutants asked for), 48e87f9 (a rule's text value keeps its width) and the commit of this note.

## What it does

- **`folders.v1` folders gain `rules?: { mode: 'all', items: [{ field, op, value }] }`** inside version 1 (nothing had shipped, so the flat list of the first cut is gone). A connection is in a folder when it was put in by hand OR every item holds (AND, the one mode); the union is computed in `rowsOf` and never stored. The navigator's counts, the page narrowed to a folder and the Folders submenu read it.
- **Fields** (`organization/rules.ts`): `platform`, `region` (the facets' facts), `name` (as the page shows it), `status` (`connected` or `not connected`: a closed choice, `equals` and `not-equals` only) and `tag` (`identities.v1`: a positive operator wants one tag to say it, a negative one wants none to). **Operators**: `equals`, `not-equals`, `contains`, `not-contains`. Facts and values are compared as NFC and lower case. A stored value of `''` is unreadable. No Kubernetes version (read per row by its cell, not in the row).
- **Three-valued**: each item is true, false or NOT KNOWN. A missing fact is not known for every operator (a negative one too). The tags are not known until `identities.v1` has been read: `useIdentities().known` is none while it loads and while it cannot be read, and `rowsOf` takes `undefined` for it, so no tag item puts a connection in before then. No item matches nothing.
- **Unavailable** (the evolution rule, in the headers of `rules.ts` and `folders.ts` and in the README): an unknown `mode`, a `rules` that is not `{ mode, items }`, an item with an unknown field or operator, a value that is not text or is empty, or ANY key beyond `field`, `op` and `value` (`caseSensitive`, `id`). It is carried as written, shown unavailable in the sheet, never evaluated and never written over, and it counts as NOT KNOWN: nothing unknown ever makes a folder match, while a readable item that is false still makes it false. A writer keeps every other member of the `rules` object.
- **`editFolder`** takes `rules: { add, remove }` (an item is its JSON): two windows that change different items both keep theirs. Writer's limits: **8 items** in a folder, a value of **1 to 64 characters**. Worst case (32 folders, 8 items of 64 euro signs, 1,024 memberships): **175,936 bytes** (171.8 KiB, 67.1% of the 256 KiB cap; `folders.test.ts` derives it and holds it at most 85%). No limit changed for the new shape; the README says "at most 172 KiB".
- **The sheet**: "Automatic rules" (field, operator and value; Status a closed choice; Add and Remove; one unavailable item says so) and "Matching preview": who is in as the draft says (Manual, Automatic, Manual + automatic); a manual member whose rules are not known is listed once, with those that are in; apart, who is not known; each list at most 256, then "and N more" (the mock's preview covers its first 256); when the draft takes out by hand a connection that a rule still includes: "Automatic rules still include this connection." (plural too). A folder the connection is in by a rule is ticked and unavailable in its Folders submenu: "Added by a rule".
- **The navigator** takes the rows from its caller, which makes them once per change of the connections or of what the person did (not at each state of the page, as `home.tsx` and `list.tsx` do).

## Departures from the plan (§5.2) and what was cut

- The plan has `rules?: { mode: 'all' | 'any'; items: RuleV1[] }` with ids and `caseSensitive`, 14 fields and 8 operators. Built: `mode: 'all'` only, items of three keys, 5 fields, 4 operators. `any` can be added later as a mode: this build reads an unknown mode as unavailable, so it never evaluates it.
- Limits lowered from the plan's 16 rules and 256 characters: 32 folders of those would be 410 KiB of rules alone.
- Cut: the Kubernetes version, `exists`, regular expressions, `OR`, rule ids, `caseSensitive`.

## Size

Product (vs 26f50ae7, `ui/src`, README apart): **+214 lines: 183 of code, 31 of comment**, 25 blank (−42 changed), in `rules.ts` (new), `FolderSheet.tsx`, `folders.ts`, `model.ts`, `identities.ts`, `navigator.ts`, `useSidebarNodes.ts`, `hooks.ts`, `home.tsx`, `list.tsx`. Tests **+324 (318 code, 6 comment), 1.51×**. README: the paragraph and rows.

## Verification (at 48e87f9)

- **Gates**: `pnpm run lint` clean; `pnpm run build` (six typechecks, `vite build`, `check-bundle`) ok; `pnpm test` **5,218 tests**, 145 files; `pnpm run test:scripts` 44 of 44; `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and the lockfile untouched.
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites; `/tmp/lk7/mutants.mjs`): **98 applied, 93 killed at the first full run; the 5 survivors**: a rule taken out by identity (F8: the test now removes a twin of the same JSON), a not-known list of the ruled out (S3b), Status not a closed choice (S15), not-equals with a text value (S16) were killed by tighter sheet tests; the fifth, **L4** (an extra unused dependency of the rows' memo), is an equivalent mutant (the React Compiler infers the dependencies), replaced by one that makes the rows inside the navigator's memo, which the new test kills. After the last trims L1, L2 and S14 were run again and killed; the full set was not run again after them.

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; native window not run)

Host `bin/Omniview-server` of lk-host2 via `scripts/ui-next-pods/host.sh`, private HOMEs and ports 48460 and 48470. Plugin: this head's `assets/` with the previous Go binary (Go untouched). One kind cluster (`lk7`, v1.34.0, deleted after) and eight contexts that cannot connect: nine connections (EKS, GKE, AKS, Docker Desktop, kind; one states no platform; five no region); three connected.

**Chromium 65 of 65. WebKit 64 of 65**: every functional check passes; the one that fails is the audit, three console errors of HTTP 422 on `POST /wails/runtime` (the host's cancelled call of the Overview tabs, as in the first run of this slice, 2 of 15 then; its body was not read again, and its cause is still not pinned).

- The first scenarios as before, on the new shape: "Platform equals EKS" (preview: three Automatic, apart the one with no platform as not known; Save writes one item in `{ mode: 'all', items }`; navigator 3; page lists the three), "Region does not equal us-east-1" (the four with no region listed apart, none a member), a connection put in by hand stays (4), an automatic member ticked and unavailable "Added by a rule" (a press writes nothing), a second page follows with no reload, removing the rule leaves `{ mode: 'all', items: [] }` and the manual member, a reload keeps it, two items of a later build (`version`, and a `caseSensitive` key) shown unavailable and kept by a rename.
- **Tag**: with `identities.v1` seeded and two folders ("Tag contains prod", "Tag does not contain prod") a MutationObserver over a reload saw the counts only as 0 and then their true values (3 and 6): no connection came in on tags that were not read, the negative rule included. The sheet reads Tag, Contains, prod and lists the three Automatic.
- **Name** "contains PROD" (any case): three, saved as typed. **Status** "equals connected": a closed choice of two values and two operators; three; after Disconnect on kind-lk7 (the host asks in a `<dialog>`) the folder says 2.
- **Eight rules at 1280×800**: the ninth is refused, the sheet scrolls (it has a scroller with more content than it shows), Save stays inside the viewport and the eighth rule scrolls into view.
- The note "Automatic rules still include this connection." shows when the draft takes out a connection by hand that a rule includes.

Showcase (`~/Notes/omniview/landing-shots/`, `2026-11-30_LK7_<what>-<engine>.png`, 8 views, both engines): `edit-folder-sheet-rule-platform-equals-eks-with-matching-preview`, `connections-folder-eks-clusters-members-added-by-the-rule`, `edit-folder-sheet-rule-region-does-not-equal-us-east-1-not-known-listed-apart`, `row-folders-submenu-automatic-membership-ticked-and-unavailable-added-by-a-rule`, `edit-folder-sheet-rule-tag-contains-prod-with-matching-preview`, `edit-folder-sheet-rule-status-equals-connected-closed-choice-with-matching-preview`, `edit-folder-sheet-automatic-rules-still-include-a-connection-taken-out-by-hand`, `edit-folder-sheet-rule-of-a-later-build-unavailable-and-kept`.

## Observations (not fixed)

- Kit: `Select` `width="fill"` does not stretch inside a row `Stack` (`Select.d.ts:11-12`); a text value with `width="fill"` squeezed the selects to "T…", so it has `width="normal"`. A disabled menu item's reason tip is drawn over the next item (`Menu/items.d.ts:17`).
- Host: the Disconnect and Remove questions are a `<dialog>` with no `role` attribute (a harness that looks for `role=dialog` does not find it).

## Not verified

The native window, Windows and Linux; 32 folders or a document near its cap on a host; a keyboard-only pass beyond the kit's own; the plugin on a host that predates `pluginData` (unit-tested: no item, no sheet); the full mutant set after the last test trims.

## Exit test

On a real host, in Chromium and WebKit: a rule "Platform equals EKS" on a folder adds the EKS connections as Automatic; the navigator count and the folder's page follow; a connection with no known platform is listed as not known and is not a member; a tag rule, a negative one too, puts nothing in before the tags are read; "Region does not equal us-east-1" pulls in no connection with no known region; a connection put in by hand stays; removing the rule removes the automatic members only; a second page follows; a rule of a later build is shown unavailable and kept.
