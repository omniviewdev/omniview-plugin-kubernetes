# LK16c-k8s: import the previous version's folders

Branch `landing/lk16c-import-folders`, on `feature/ui-next` at 68e66565 (LK16b). Slice LK16c of `LK16-design-k8s.md`: the folders (`cluster_groups`, with the order and collapse of `hub_sections`) join the flow LK16a and LK16b built, and the sheet loses its prose.

**Owner rule: no explanatory prose in the import sheet (owner).** The sheet is its title, groups headed by a label and a count (`Pins 3`, `Tags 4`, `Notes 2`, `Colours 2`, `Recent 4`, `Folders 3`, `Not imported 4`), rows (a connection or folder name), and, where a row would be ambiguous, a few words (`Tags · Already set`, `Notes · Too long`, `Colours · No match: Pink`, `Closest: Amber`, `Not found`, `In two kubeconfigs`, `Folders · Members not found`, `Rules not imported: Names differ`). No opening sentence, no group description, no closing sentence, no tooltip that carries them. The Home notice is the one line `Import from the previous version` with `Review…` and `Do not ask again`. A result is `Imported: …` with a count for each kind (`Nothing imported`); a failure is the host's or the store's own sentence only (a document that cannot be read says its store's sentence, a choice that was not saved too), and both stand in the sheet's footer. Every "left out", "already have", "not found" and "two kubeconfigs" list is ONE group, `Not imported`, with a reason on each row; a group draws 100 rows and `+N`.

## What it brings

| Old | New | Class |
|---|---|---|
| a group (`id`, `name`) | a folder, after the ones here, with a new id | the name is cleaned as the pages clean one (1 to 80 characters, else `Name not allowed`) |
| `connectionIds` | `members` | exact: the connections whose `data.context` is the id; the folder comes only when EVERY member names exactly one connection |
| `color` (ten swatches) | `color` | as the colours of LK16b (blue, green, red, purple; orange, yellow, teal, slate to the closest); pink, brown and others: none |
| `icon` (25 `Lu*`) | `icon` | `LuFolder`, `LuServer`, `LuShield`, `LuGlobe`, `LuWrench` by name, `LuTestTube` to `flask-conical`, `LuBox` to `boxes`; others: the default |
| `customImage`, `iconAssetId` | none | never read |
| the card of `hub_sections` | `collapsed`, and the order | the order is the one of the previous navigator: the place of `group:<id>`, then the folders it has no card for, each in list order |
| `ruleSet` | `rules` | ALL or NONE (below) |

**Rules** (`legacyRules.ts`): a tag that equals or contains; `isConnected` equal or not equal to true or false (as `Status`); a `name` rule only while every connection is called here what the previous version called it (its display name, else its context); an `and` set, or an `or` set of ONE rule. A value must be what the import leaves of it once cleaned (`cleaned(value) === value`: the tags here are cleaned, so a value with a run of spaces, an invisible character or a decomposed accent would match more or less than before): `Unsupported value`. A tag rule comes only while no tag of ANY listed connection was cut by a limit (one over 64 characters, or past the 16 of a connection; a rule matches by tags on every connection, not only the folder's members): `Tags cut`. Where a connection already had tags here (they win) it is a known limit below. Refused, with the label in the row: provider, id, label, metadata and data fields, regex, `exists`, a tag that does not equal or contain, an `or` of two or more rules, more than 8 rules, a value of none, over 64 characters or one that cleaning changes, rules that cannot be read. The folder then comes with its members and no rules (one rule dropped from an `and` would widen it).

**Members: the whole folder waits (review item 2, the second option).** A folder with a member that names no connection (`Members not found`) or two (`Members in two kubeconfigs`) is left out whole and UNRECORDED, and a later Import brings it once every member names exactly one connection. The first option (import the matching members, record the old ids still missing, add a late member to that same folder only while it still exists under its id) did not fit the 300-line cap with the other fixes: it needs the folder's new id and the imported old ids in the record, an operation that adds members to an existing folder (and never re-creates a deleted one), the 1,024-member limit applied to those additions, and a count for them. Cost of the choice: a member that never matches (a context removed for good from its kubeconfig) keeps its folder out for good.

**Nothing listed.** While no connection is listed no folder is planned, kept or recorded (an empty list would say every member is gone, and a folder with no members and a `name` rule would be recorded before the names are known). `agree` for the names cannot be asked of an empty list: the guard comes before it.

**Merge by name.** A folder whose cleaned name another folder here has, ignoring case (an earlier folder of the same plan too), is KEPT as it is and gets nothing, members and rules included; it is listed as `Folders · Already set` and recorded. This follows §4.5 of the design (existing wins), not the union the brief worded.

**Limits.** 32 folders and 1,024 members in all, counting what is here; the first folder that does not fit and every later one that would add a folder are `Over the limit`, whole, unrecorded. A folder that waits for its members does not take a place.

**Record.** `migration.v1` gets the mark `folder` for the old group's id (added and kept; never one that was left out or waits). `run` writes pins, identities, recent, folders (`addFolders`, one write, ids from `newId()`), then the record.

**Unreadable.** `cluster_groups` or `hub_sections` that cannot be read: no folder is imported, the row `Folders · Could not be read` is listed, the record is not dated. A document the import writes (`organization.v1`, `identities.v1`, `recent.v1`, `folders.v1`, `migration.v1`) that cannot be read opens a sheet that says that store's own sentence (the ones the pages tell; two documents with the same sentence say it once) with no Import.

## Differences from the design note

- The same-name existing folder is kept as it is (the note); the brief said union, which would write into the person's folder.
- The order of the previous navigator is imported (the note only took the collapse).
- Names are compared after `cleaned` (NFC and white space) and `toLowerCase`: names that differ only by composition, case or white space are the same folder, and the existing one is KEPT. The full Unicode case fold is not applied.
- The mark is the group's old id only; no old-to-new id map is kept (the saved views of a later slice will need one).
- A folder waits for all of its members (the note counted the others in the row).

## Known limits

- A member that never matches keeps its folder out (above).
- A rename made in the old host's profile is invisible to the importer [INFERENCE]: the importer only sees the context names of the kubeconfigs.
- Folder colour, icon and image losses are not listed in the lean sheet: the folder comes in the default look and no row says so.
- A tag rule reads the tags here: where a connection already had tags (they win), or a context is in two kubeconfigs, the folder it makes may hold other connections than before.
- `identities.v1` has no limit of its own but the host's 512 KiB, which 1,024 entries with long tags and notes can pass.

## Verification

`pnpm run lint`, `pnpm run build`, vitest (153 files, 5,356 tests) and `pnpm run test:scripts` (44) pass. Real host (Omniview-server @8e4416abc, private HOME and ports, six old groups, two kubeconfigs), `/tmp/lk16c/run.mjs` on Chromium and WebKit, 80 checks each:

- A: the offer is one line; the preview is the lean sheet (no paragraph); Import writes the three folders after the one there, with their connections, colour, icon, collapse and rules, and the record by old id; the navigator and Home show them with no reload; a reload offers nothing and the header's item says `Nothing to import`; the five old files are byte-identical.
- B: 30 folders here: two come, the rest are `Over the limit` or wait; the person deletes one and renames another; Import again brings the next, neither returns.
- C: `folders.v1` refused (`chflags uchg`): the footer says the store's sentence, the record is not written; with the file free Import again completes.
- D: `folders.v1` of a later version: no offer, the sheet says the store's sentence and has no Import, nothing is written.
- E: Home opened with no connection listed (an empty kubeconfig): no offer, no folder row of any kind, no Import button, nothing written; then the kubeconfigs are added (the setting and a host restart, a new window): the folders are planned whole and imported with their connections and rules.
- F: Platform team has a member that is not found: it is not imported and not recorded; once its context is listed Import again brings it whole (four connections), and what was brought before is as it was, ids included.

Old files, SHA-256 before and after (equal): `cluster_favorites` db464ca2…, `cluster_overrides` 66befddc…, `cluster_groups` 64a6c6d5…, `hub_sections` be2af322…, `cluster_recent` 0c379cbf… (Chromium) and e5d6a2e2… (WebKit; the file holds the run's clock). Mutation checks on a scratch copy: the guards of this round (members, nothing listed, tag cut, value cleaning, the store's sentences, the rules written whole) 34 mutants, all killed.

## Not verified

The native window; Windows and Linux; a real profile of the previous version (the fixture follows the writers' shapes in the git history of the old plugin); more than 1,024 memberships on a real host (unit test only).
