# LK16c-k8s: import the previous version's folders

Branch `landing/lk16c-import-folders`, on `feature/ui-next` at 68e66565 (LK16b). Slice LK16c of `LK16-design-k8s.md`: the folders (`cluster_groups`, with the order and collapse of `hub_sections`) join the flow LK16a and LK16b built, and the sheet loses its prose.

**Owner rule: no explanatory prose in the import sheet.** The sheet is its title, groups headed by a label and a count (`Pins 3`, `Tags 4`, `Notes 2`, `Colours 2`, `Recent 4`, `Folders 5`, `Not imported 6`), rows (a connection or folder name), and, where a row would be ambiguous, a few words (`Tags · Already set`, `Notes · Too long`, `Colours · No match: Pink`, `Closest: Amber`, `Not found`, `In two kubeconfigs`, `Rules not imported: Names differ`). No opening sentence, no group description, no closing sentence, no tooltip that carries them. The Home notice is the one line `Import from the previous version` with `Review…` and `Do not ask again`. A result is `Imported: …` with a count for each kind (`Nothing imported`), a failure is the host's or the store's own sentence, and both stand in the sheet's footer. All the "left out", "already have", "not found" and "two kubeconfigs" groups are ONE group, `Not imported`, with a reason on each row.

## What it brings

| Old | New | Class |
|---|---|---|
| a group (`id`, `name`) | a folder, after the ones here, with a new id | the name is cleaned as the pages clean one (1 to 80 characters, else `Name not allowed`) |
| `connectionIds` | `members` | exact: only the connections whose `data.context` is the id, once (none or two are counted in the row, never named) |
| `color` (ten swatches) | `color` | as the colours of LK16b (blue, green, red, purple; orange, yellow, teal, slate to the closest); pink, brown and others: none |
| `icon` (25 `Lu*`) | `icon` | `LuFolder`, `LuServer`, `LuShield`, `LuGlobe`, `LuWrench` by name, `LuTestTube` to `flask-conical`, `LuBox` to `boxes`; others: the default |
| `customImage`, `iconAssetId` | none | never read |
| the card of `hub_sections` | `collapsed`, and the order | the order is the one of the previous navigator: the place of `group:<id>`, then the folders it has no card for, each in list order |
| `ruleSet` | `rules` | ALL or NONE (below) |

**Rules** (`legacyRules.ts`): a tag that equals or contains; `isConnected` equal or not equal to true or false (as `Status`, connected or not connected); a `name` rule only while every connection is called here what the previous version called it (its display name, else its context); an `and` set, or an `or` set of ONE rule. Refused, with the reason in the row: provider, id, label, metadata and data fields, regex, `exists`, a tag that does not equal or contain, an `or` of two or more rules, more than 8 rules, a value of none or over 64 characters, rules that cannot be read. The folder then comes with its members and no rules (one rule dropped from an `and` would widen it).

**Merge by name.** A folder whose cleaned name another folder here has, ignoring case (an earlier folder of the same plan too), is KEPT as it is and gets nothing, members and rules included; it is listed as `Folders · Already set` and recorded. This follows §4.5 of the design (existing wins), not the union the brief worded.

**Limits.** 32 folders and 1,024 members in all, counting what is here; the first folder that does not fit and every later one that would add a folder are `Over the limit`, whole, unrecorded.

**Record.** `migration.v1` gets the mark `folder` for the old group's id (added and kept; never one that was left out). `run` writes pins, identities, recent, folders (`addFolders`, one write, ids from `newId()`), then the record.

**Unreadable.** `cluster_groups` or `hub_sections` that cannot be read: no folder is imported, the row `Folders · Could not be read` is listed, the record is not dated. A new document (`folders.v1`, `identities.v1`, `recent.v1`, `organization.v1`, `migration.v1`) that cannot be read opens a sheet that names it (`Saved folders could not be read`) with no Import.

## Differences from the design note

- The same-name existing folder is kept as it is (the note); the brief said union, which would write into the person's folder.
- The order of the previous navigator is imported (the note only took the collapse).
- Names are compared with `toLowerCase`, not NFC and fold: a name that differs only by normalisation is added.
- The mark is the group's old id only; no old-to-new id map is kept (the saved views of a later slice will need one).

## Verification

`pnpm run lint`, `pnpm run build`, vitest (`src/landing` 313 tests after the last edit), `pnpm run test:scripts` (44) pass. Real host (Omniview-server @8e4416abc, private HOME and ports, fixture of six groups, two kubeconfigs): `/tmp/lk16c/run.mjs` on Chromium and WebKit, 59 checks each: the lean preview, Import, folders.v1 as written, the navigator and Home counts, old files hash-identical before and after (`cluster_favorites` db464ca2…, `cluster_overrides` 66befddc…, `cluster_groups` 64a6c6d5…, `hub_sections` be2af322…, `cluster_recent` d870ceab… on Chromium and bc68a810… on WebKit), the record by old id, 32-folder limit with delete, rename and Import again, a refused write (`chflags uchg folders.v1`) shown in the footer and then completed, a later-version `folders.v1` naming the document.

## Not verified

The native window; Windows and Linux; a real profile of the previous version (the fixture follows the writers' shapes in the git history of the old plugin); more than 1,024 memberships on a real host (unit test only).
