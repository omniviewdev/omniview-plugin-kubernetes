# LK13-k8s: search syntax and chips on the Connections page (tokens over the facts the folders' rules read, three-valued, a chip for each)

Branch `landing/lk13-search-syntax`, cut from `feature/ui-next` at a810a12d (LK15, #314) and rebased onto 904b8271 (LK11, #315) before the gates. Host: the read-only worktree `lk-host3` at 8280a0d67 (`ui/vendor/HOST_COMMIT`); its `bin/Omniview-server` is the one built from that clean head (23:20, after the last commit at 23:17) and was not built again. Slice LK13 of `landing-held-plan.md` (§4.5, §5). Commits: 834ec109 (the slice), e0dea475 (the unknown field said, the guards the mutants asked for, the README) and the commit of this note.

## The grammar (`landing/query.ts`: pure and total, no text throws)

1. The search stays plain text, in the route and in a saved view, as it was typed (128 characters there). It is read as terms divided by spaces; `"` keeps spaces in a term (`tag:"team a"`) and a quote never closed runs to the end.
2. `field:value` over `platform`, `region`, `name`, `status` or `tag` (any case) is a token: the folders' rule "contains" the value (`status`: "equals" `connected` or `not connected`); `-field:value` is its negation.
3. Tokens are judged by `organization/rules.ts` `evaluate` (no second evaluator: case, NFC and the not-known rule are the folders'): a fact that is not known (no platform or region, the tags not read yet) keeps a connection by no token and drops it by none, a negative one too. The footer says how many were left out for that: `1 connection left out: a fact this search reads is not known.`
4. Every other term is free text as typed (`foo:bar`, `tag:`, `-prod`, `"tag:x"`, `status:failed`): matched as before over the name, the plugin's text, why a start failed, tags and note, with the why-line. Never an error; the footer names the unknown field: `Not a search field: foo (searched as text). Fields: platform, region, name, status, tag.`
5. Every term must hold (AND). A chip for each token (`Region: us-east-1`, `Not tag: prod`) after one for the free text (`Search: …`); a chip takes only its own terms out of the text (the spacing of the rest is kept, one space closes the gap) with the kit's focus hand-off; `Clear filters` takes all. The field's hint (placeholder): `Search, or platform:eks -tag:prod`.

## Differences from the mock (`k8s-organization.js:424-469` `parseQuery`/`matchesQuery`; `k8s-connections.js:890-896,903`)

| | Mock | Here |
|---|---|---|
| unknown field, empty value, quote never closed | a diagnostic and the `Invalid search` state: no row, `Clear search` | free text as typed, never an error; the footer names the field (the owner's rule for this slice) |
| negation | none (`-tag:x` is an unknown field) | `-field:value` |
| value | keyed values prefix-match | contains, as the folders' rules and the free text do (`region:east` also finds `ap-southeast-2`) |
| a field twice | the values OR | AND: the evaluator has `all` only, and the slice writes no second one |
| fields | about 25 (id, provider, environment, region, account, cluster, user, server, namespace, status, connected, tag, `label.*`), alias `env` | the five the rules read; no alias (`provider:` is not `platform:`; no environment fact exists, Q2) |
| quotes | `"` and `'`, backslash escapes | `"` only, no escapes |
| chips | one `Search` chip holding the whole query | a chip for each token and one for the free text |
| help | none (the placeholder is the label) | the placeholder shows the form; the footer lists the fields when one is not known |
| not known | not said | the footer says how many were left out |

## Size

Product (vs 904b8271, `ui/src`, README apart): **63 lines of code, 12 of comment (75 in all)**, 10 blank, in `query.ts` (new, 39), `model.ts`, `list.tsx`. Tests: **140 lines of code, 6 of comment (146)**, 20 blank: `query.test.ts` (new), `model.test.ts` (11 of them are the call sites that changed), `pages.test.tsx`, `views.test.ts`. README: one paragraph and the `query.ts` row (and the saved views paragraph no longer says the syntax is a later slice).

## Verification

- **Gates** (once, at the head after the last edit): `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (six typechecks, `vite build`, `check-bundle`), `pnpm test` (**5,285 tests**, 148 files), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and the lockfile untouched.
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites; `/tmp/lk13/mutants.mjs`): **47 applied**: the grammar (a minus, contains, the closed choice, the case of a field, quotes, trim, an open quote, an empty value, the unknown fields, `without`'s order, spacing and trim), the narrowing (free text, tokens ignored, the count, a row not known listed, the facts without tags), **the evaluator of the folders** (`contains`, `not-contains`, `equals`, every/some of a negative and a positive operator, NFC, case, a fact not known as false and as true, the AND's early false and its unknown) and the page (both chips' removal, the label, `Not`, the footer's two notes and their count, the hint, the draft). The first run left three alive (a value not trimmed, the free-text chip with tokens, a count that equals the rows shown); assertions were added and the full set is killed on the final tests.
- **The real run** (2026-12-01, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; **native window not run**): `bin/Omniview-server` of lk-host3 via `scripts/ui-next-pods/host.sh`, private HOMEs and ports 48870 and 48880, a fresh host for each engine. Plugin: this head's `assets/` with the previous Go binary (Go untouched). One kind cluster (`lk13`, v1.34.0, deleted after) under three context names and nine contexts that cannot connect (twelve; three connected, one refused from the page); tags on five and the folder "Platform team" seeded. **Chromium 63 of 63. WebKit 63 of 63.**
  - `platform:eks -region:us-east-1 prod` leaves `prod-apse2` and `prod-euw1`, three chips in the order `Search: prod`, `Platform: eks`, `Not region: us-east-1`, and the footer says `2 of 12 connections` and `1 connection left out…` (`prod-onprem`: no platform, no region). Removing the region chip leaves `platform:eks prod` (one space), the focus on the chip before it; a middle chip leaves the others as typed (quotes too) and the focus on the one that took its place; the free-text chip takes only the free text out.
  - `tag:"team a"`: one chip `Tag: team a`, the three tagged connections, nothing left out; `-tag:"team a" -tag:prod` two `Not tag` chips. `foo:bar` (and a typo `regoin:us-east-1 prod`, `arn:aws prod`, `tag: status:conn`) is free text: the `Search` chip, "No Connections match", the footer names the field. A folder and tokens together (`platform:eks -tag:prod` in "Platform team": three rows, chips Folder, Platform, Not tag). The why-line `Tag: team a` still says a free-text match beside a token; the cards draw the same chips.
  - Typing with 0, 3 and 12 ms between keys keeps every letter, and the route holds the text (the tab's saved session); a reload comes back to the text and the chips. **Tags not read yet**: a reload at `-tag:prod` never listed `prod-use1`, `prod-euw1` or `payments-prod` in any of the 18 to 19 snapshots of the DOM; WebKit caught the state before the tags came (no row, `12 connections left out`), Chromium did not (the tags came first).
  - Save view… "EKS prod abroad" stores `search` exactly as typed; opened from the navigator in a new tab (Meta-click) the field, the chips, the rows and the footer are the same and the page is not modified; taking a token off marks it `(modified)` and changes nothing stored. A 128-character token search is stored whole and a 129th is refused with the sentence of LK8.
  - **Privacy**: a planted search is in `windows.json` (the tab's route) and in no other file of the host's home (`host.log`, the plugin's log and data), and the console has none of it.
  - **Audit**: no HTTP 4xx or 5xx but **one 422 on `POST /wails/runtime`, `servicewrapper.StartConnection` for `staging-use1`, body `omniview:connection/failed`** (the Connect the run pressed on a context that cannot connect), in each engine. Console: the Wails banner, in Chromium `/wails/custom.js net::ERR_ABORTED` and the 422's line; no page error in either.

Showcase (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, 4 each): `2026-12-01_LK13_<what>-<engine>.png` for `connections-search-platform-eks-not-region-us-east-1-prod-three-chips-and-the-not-known-line`, `connections-search-quoted-tag-team-a-one-chip`, `connections-search-unknown-field-foo-bar-searched-as-text-and-named-in-the-footer`, `saved-view-with-search-tokens-opened-in-a-new-tab-chips-and-the-not-known-line-back`.

## Observations (not fixed)

- **Kit** (`kit-0.7.4/dist/components/`): `SearchField/SearchField.d.ts:6` the hint is the placeholder only (gone once one types; no description slot, props closed); `DataView/applied.d.ts:4-8` a chip is `{ id, label, onRemove }`: an exclusion is told by its words alone; `CollectionFooter/CollectionFooter.d.ts:19` the status is one ambient string outside the live region, so the page joins its notes with ` · ` and the left-out sentence is not announced; `DataView/DataView.d.ts:30` the `no-match` state has no line of its own, so the body cannot say why nothing matched.
- A token chip and a facet chip read alike (`Platform: eks`, `Platform: EKS`) and narrow separately (the text and the route's facet); both can be in force.
- The search text is part of the saved window session on the person's own disk (as LK8 said); it is not given to a contributor and not logged.
- The mock's sidebar search and its connection chooser read the same query; this slice does the page only (the navigator has no search field).

## Not verified

The native window, Windows and Linux; a keyboard-only pass beyond Enter on a chip's Remove; an input method's composition in the field; a window narrower than 1000 px with both footer notes at once (one note was seen at 1000 px); a context name with a colon on a real host (unit-tested as free text); a very long search (the chip's label is the text).

## Exit test

On a real host (lk-host3 8280a0d67), in Chromium and in WebKit: `platform:eks -region:us-east-1 prod` narrows the list, shows three chips and says one connection was left out because a fact is not known; the region chip takes only its token out; `tag:"team a"` is one chip; `foo:bar` is searched as text and the footer names the field; the search saved as a view comes back as typed in a new tab; a folder and tokens narrow together; fast typing loses no letter; no 4xx or 5xx but the refused start.
