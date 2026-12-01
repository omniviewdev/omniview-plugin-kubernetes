# LK16a-k8s: import the previous version's pins (the whole flow)

Branch `landing/lk16-import`, on `feature/ui-next` at 49a1ed1b (LK17). Slice LK16a of `LK16-design-k8s.md`: the whole flow with one kind, the pins. Host: the read-only worktree `lk-host3` at 8280a0d67.

## What it does

- **The offer** is a notice on Home (`Import from the previous version.` and a count: `3 pins can be brought here. Nothing in the previous version is changed.`, no name) with `Review…`, `Not now` and `Do not ask again`. It is made only when the host keeps the saved data and has answered the pins, the record and the previous key, the plugin's connections are listed, the pins and the record can be read, the record says neither `dismissed` nor `at`, and the pins would gain one. `Not now` hides it until the page is loaded again (nothing is written); `Do not ask again` writes `dismissed`.
- **The header's item** `Import from the previous version…` on Home opens the preview whatever the offer says (dismissed, finished, or nothing saved before: the sheet says `The previous version saved no pins here, or they cannot be read.` for a key that is missing, is not JSON or is not a list of text, and shows no error).
- **The preview** (`ImportSheet.tsx`) lists what will be added (by the names the pages use), what is pinned already (kept, and recorded), `Not found now`, `Found in two kubeconfigs`, `Left out` (over the 1,024 pins), at most 100 rows of a list with the count exact, and one sentence that tags, folders and saved views are not imported yet. `Import` (`Import again` after a finished import) writes `pinAll` into `organization.v1` (one union on the document as the host holds it: existing pins keep their place and count toward the limit), THEN `migration.v1`, each key whole by compare-and-swap. A run with nothing new writes nothing; the sheet then says `Nothing to import.`
- **The reader** only reads `cluster_favorites` (a snapshot: the store of that key never leaves `useImport`). **Matching** (`planOf`, pure) looks an old id up, exactly, in the `data.context` of the plugin's own connections (`useConnections`): one connection → pinned; none → `Not found now`; two or more → applied to none.
- **`migration.v1`**: `{ version: 1, dismissed?: true, at?: ms, imported: { connections: { "<old id>": ["pin"] } } }`: old ids and a mark each, never a name; additive inside version 1, unknown members carried at every depth (`operations` round-trip test), no size of its own (README row). `Reset import record…` (for a record that cannot be read) says the offer will return.

## Differences from the design note

- `dismissed`, not `declined` (the assignment's word). `pinAll` is the one new operation (the note's `pinAll(keys)`), in `operations`.
- Home only: the Connections page has neither the notice nor the item. The item is always there on a host with saved data (so the sheet can say plainly that there is nothing).
- Pins already there are recorded as done without being added (`kept`): that is what lets a run after a failure between the two writes add no pin and write the record.
- The three actions are one more than the kit's `Notice` says it takes (`at most two`); the actions lane wraps, and it fits on one line at 1440.
- `Reset import record…` is the existing per-key Reset, offered for a record that cannot be read; a dismissed record is not reset but opened from the item.
- The offer's text is `3 pins can be brought here.` after the title, not `… from the previous version …` twice.

## Seam for the next slices

`import.ts`: `LEGACY_PINS` and `KEYS` (the previous keys read), `planOf` (the matching, shared by every kind: `byContext`), `run` (one operation per document between the pins and the record, recorded with `recorded(ids, mark, at)`), `Plan` (a list for each kind). `migration.ts`: a mark in the list of an old id, or a member beside `connections` (`folders`, `views`: carried today). `ImportSheet.tsx`: one `Group` and the count of the offer.

## Verification

- **Gates:** `pnpm run lint` (clean), `pnpm run build` (typecheck of all six projects, `vite build`, `check-bundle`), `pnpm test` (152 files, 5,323 tests), `pnpm run test:scripts` (44 of 44), `go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and `ui/pnpm-lock.yaml` untouched.
- **Size against 49a1ed1b:** product 262 non-blank lines (228 code, 34 comment); tests 441 (430 code, 11 comment).
- **Mutants** (a scratch copy; one exact-string change at a time; `src/landing`, `src/sidebar` and `src/extensions` run): **47 applied, 47 killed.** The five the assignment names: an ambiguous id applied to one connection, an existing pin removed by the union, the previous key written (by a run, and by Do not ask again), the record written before the pins (and though the pins failed), `dismissed` ignored; and 42 more on the matching (trim, case, recorded ids, the limit), the record (what it carries, `__proto__`, `at`, shapes), the offer's conditions (finished, nothing to add, Not now, the host's answer, an error phase), the sheet (lists, rows, failure, success) and Home and Reset. Two survived the first round (the union's duplicates read through `pins`, 105 rows counted as true) and have tests now.
- **Real host** (Chromium and WebKit, headless, 1440x900, macOS arm64, server mode, `bin/Omniview-server` of `lk-host3`, private HOME and port, a fresh host for each profile, the plugin packaged from this tree): eight contexts in `~/.kube/config` and a second file that defines `prod-use1` again (the Kubeconfigs setting, committed through the settings service, then a restart), and a realistic `cluster_favorites.json` of five names (`prod-use1`, `prod-apse2`, `kind-dev`, `staging-euw1`, `gone-cluster`). **Chromium 54 of 54 and WebKit 54 of 54.** Offer on Home with nothing written; Review lists 3 / 1 / 1; Import writes the three keys in the old order and the record (old ids only); Home leads with them, the sidebar has `Pinned 3`, the strip counts `Pinned 3`, a second page follows with no reload (its offer goes too); after a reload no offer; the old file's SHA-256 is the same before and after (and after every later step); the item opens `Nothing to import.` and the two files keep their modification times. A fresh profile: `Do not ask again` writes `dismissed`, no offer after a reload, the item still opens the 3 / 1 / 1 preview with nothing written; a record of version 2 makes no offer and offers `Reset import record…`, whose dialog says the offer will return, and Reset brings it back with no reload.
- **Audit:** 0 responses of 400 or more on both engines and both profiles (the expected 422 `StartConnection` does not occur: nothing connects); no page error and no console error but the aborted `custom.js` HEAD and the browser-environment warning.
- **Showcase** (`~/Notes/omniview/landing-shots/`): `2026-12-01_LK16a_{the-offer,the-preview,after-import-sheet,after-import-home}-{chromium,webkit}.png`.

## Not verified

The native window; Windows and Linux; a real profile of the previous version (the fixture is the note's shape: `cluster_favorites` is a list of text); a previous key that is not JSON on a real host (the host answers its read with a 422, which the harness did not provoke; tested with a store in the `error` phase); a very long list (100 rows are capped, tested at 105).
