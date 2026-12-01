# LK17-k8s: the environment of a connection, chosen by the person (`identities.v1`, the Name and tags sheet, rules, `env:`, a facet, a column)

Branch `landing/lk17-environment`, cut from `feature/ui-next` at 886325c5 (LK12). UI only; Go untouched. Host: the read-only worktree `lk-host3` at 8280a0d67 (`ui/vendor/HOST_COMMIT`).

## What the mock does (`k8s-organization.js`, `k8s-connections.js`)

Environment is a plain string (`production`, `development`, `staging`, `testing`) that the mock reads from a saved fact or from an `env:x` tag; nothing edits it. It draws **no badge and no colour**: it is text in the name cell's second line (`platform · environment`, `:842`), in a card's one muted line (`:870`), as a row of the quick view (`:679`), in an optional column that starts hidden and sorts (`:847`), as a facet (`:883`), as a rule field and as the `env:` alias of a search (`:111`). New cards are grouped by environment (`:150`); Home and the sidebar are not.

## What is built

- **Store.** `environment` is an optional member of a connection's entry in `identities.v1` (added inside version 1), one id of a closed vocabulary (`organization/environments.ts`: production, staging, development, testing). Written by the same field-level `edit` (None is `null`), under the same limits. An id this build does not know is read as stored, said as `Unavailable environment`, kept by every other change, replaced only by a choice or by None, and is no fact: no rule or search reads it as another. An `environment` that is no text makes the entry unreadable, as for a bad colour. **Size:** at most 28 bytes an entry; 1,024 entries of nothing else under keys of 96 bytes are 132,122 bytes (129 KiB), under the host's 512 KiB (`identities.test.ts`); `identities.v1` as a whole stays bounded only by that refusal, as before. `views.v1` (a view holds the new facet) rises to at most 208 KiB (207.4, 81% of 256 KiB); `table.v1` to 311 bytes (under 320).
- **Edit.** An Environment select in the Name and tags sheet (None, then the four); so the connection page edits it through the same sheet.
- **Show** (the mock's places, as text): in front of the second line of a row of the table and of Home and of a card (`Production · EKS · us-east-1`), a row of the quick view after Region, a row of the connection page's Organization card, and an Environment column that starts hidden (not sortable).
- **Use.** Rule field `environment` (equals, not-equals) and search `environment:` / `env:` are three-valued as the tags are: none set, an id of a later build and an unread key are NOT KNOWN, so `env:production` and `-env:production` both leave such a connection out and the footer counts it. An Environment facet beside Platform lists the choices some connection has (route `environment`; a saved view holds it); like Platform's it leaves out a connection with none.

## Differences from the mock

| | Mock | Here |
|---|---|---|
| source | saved fact or `env:` tag; no field | the person's choice in the sheet; never read from a name, a label or a tag |
| vocabulary | any string | the closed four; an unknown id is unavailable |
| look | text | text (the kit's `ResourceCard.meta` is text only: `packages/kit/src/components/ResourceCard/ResourceCard.tsx:29`); no badge, no colour |
| search value | prefix match | the whole id, as for `status` |
| cards | grouped by environment | still grouped by platform (a group choice is a bigger slice); Home and the sidebar are unchanged |
| column | sorts | does not sort (`place.ts` `SORTABLE` is unchanged) |

## Size

Product (vs 886325c5, `ui/src`, README apart): **82 lines of code, 27 of comment (109 in all)**, 8 blank. Tests: **193 lines of code, 6 of comment (1.8x)**, of which about 45 edit assertions the new field forced (the route's place, the Narrowing literals, the picker's options, the `Fields:` sentence).

## Verification

- Gates at 6dbcffe9d9: `pnpm run lint`, `pnpm run build`, `pnpm test` (5,304 tests, 149 files), `pnpm run test:scripts` (44 of 44), `go build ./...`, `go vet ./...`, `go test ./... -count=1` with `GOWORK=off GOTOOLCHAIN=local`, all exit 0. After it only tests changed: the landing suites and lint pass.
- **Mutants** (a scratch copy, one exact-string change at a time, `/tmp/lk17/mutants.mjs`): **36 applied, 36 killed, 0 survived** (the vocabulary, the reader and writer, None, the rule field and operators, the alias, the line, the column, the quick view, the connection page, the sheet and its unavailable option, the facet and its chip, Clear filters, the route and a saved view, and the contributor's card name).
- Privacy: the existing contributor test now holds an environment (stored, then changed in the sheet and used in a search): the five facts are the same five keys, and neither the console nor what a contributor is handed holds it.

## Not verified

**The real host was not run**: no Chromium or WebKit pass (badges on each surface, `env:` and `-env:`, a folder rule `environment equals production`, a second page, a reload, an unknown id) and no showcase screenshots; the run was stopped at the request budget. The native window, Windows and Linux were not run either. The layout of a long `Unavailable environment · …` line in the name column (clipped by the cell) and of the Environment column at 1280 px are not measured.
