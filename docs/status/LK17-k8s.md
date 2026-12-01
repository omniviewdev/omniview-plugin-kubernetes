# LK17-k8s: the environment of a connection, chosen by the person (`identities.v1`, the Name and tags sheet, rules, `env:`, a facet, a column)

Branch `landing/lk17-environment`, cut from `feature/ui-next` at 886325c5 (LK12). UI only; Go untouched. Host: the read-only worktree `lk-host3` at 8280a0d67 (`ui/vendor/HOST_COMMIT`).

## What the mock does (`k8s-organization.js`, `k8s-connections.js`)

Environment is a plain string (`production`, `development`, `staging`, `testing`) that the mock reads from a saved fact or from an `env:x` tag; nothing edits it. It draws **no badge and no colour**: it is text in the name cell's second line (`platform · environment`, `:842`), in a card's one muted line (`:870`), as a row of the quick view (`:679`), in an optional column that starts hidden and sorts (`:847`), as a facet (`:883`), as a rule field and as the `env:` alias of a search (`:111`). New cards are grouped by environment (`:150`); Home and the sidebar are not.

## What is built

- **Store.** `environment` is an optional member of a connection's entry in `identities.v1` (added inside version 1), one id of a closed vocabulary (`organization/environments.ts`: production, staging, development, testing). Written by the same field-level `edit` (None is `null`), under the same limits. An id this build does not know is read as stored, said as `Unavailable environment`, kept by every other change, replaced only by a choice or by None, and is no fact: no rule or search reads it as another. An `environment` that is no text makes the entry unreadable, as for a bad colour. **Size:** at most 28 bytes an entry; 1,024 entries of nothing else under keys of 96 bytes are 132,122 bytes (129 KiB), under the host's 512 KiB (calculated; no test pins it); `identities.v1` as a whole stays bounded only by that refusal, as before. `views.v1` (a view holds the new facet) rises to at most 208 KiB (207.4, 81% of 256 KiB); `table.v1` to 311 bytes (under 320).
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

Product (vs 886325c5, `ui/src`, README apart): **82 lines of code, 27 of comment (109 in all)**, 8 blank. Tests: **182 lines added (177 of code, 5 of comment)**, of which **25 edit assertions the new field forced** (the route's place 14, the `table.v1` bound 2, the Narrowing literals 5, the picker's options, the `Fields:` sentence, and a fixture that held the environment as an unknown member, with its comment); the **157 that are new are 1.44x** the 109 of product.

## Verification

- Gates at cab44022ae (the last code; what follows is this note): `pnpm run lint`, `pnpm run build`, `pnpm test` (5,303 tests, 149 files), `pnpm run test:scripts` (44 of 44), all exit 0. Go is untouched; `go build ./...`, `go vet ./...` and `go test ./... -count=1` with `GOWORK=off GOTOOLCHAIN=local` last ran at 6dbcffe9d9, all exit 0. Mutants were re-run after the trim (below).
- **Mutants** (a scratch copy, one exact-string change at a time, `/tmp/lk17/mutants.mjs`): **36 applied, 36 killed, 0 survived** (the vocabulary, the reader and writer, None, the rule field and operators, the alias, the line, the column, the quick view, the connection page, the sheet and its unavailable option, the facet and its chip, Clear filters, the route and a saved view, and the contributor's card name).
- Privacy: the existing contributor test now holds an environment (stored, then changed in the sheet and used in a search): the five facts are the same five keys, and neither the console nor what a contributor is handed holds it.
- **Real host** (the server built from `lk-host3`, this branch's built UI, 12 contexts none connected, a private HOME and ports, headless 1440x900): **Chromium 65 of 65 checks, WebKit 65 of 65** (`/tmp/lk17/run.mjs`). Production set on two connections and Staging on one through the Name and tags sheet (`identities.v1` held exactly those three ids). Seen as text on the table's second line (`Production`, `Staging`; after a failed start `Production · Unable to connect to the cluster.`), on cards, on Home, in the quick view and in the connection page's Organization card. The Environment column offered by the Columns picker (`table.v1` held it; a dash named `No environment`). The facet (choices with counts, chip, route `environment=production`, a saved view holds it, Clear filters). `env:production` leaves the two and `-env:production` the Staging one, each counting nine left out. A folder rule `environment equals production` (two members). A second page follows with no reload in both directions, a folder's members by its rule too (3, then 2 again); a reload keeps it. A planted `preproduction` reads `Unavailable environment` (line, column, quick view), is not a facet choice, is counted among those left out, survives an edit of that connection's tags unchanged (`identities.v1` still held it) and goes only when None is chosen. Audit: the Wails banner, Chromium's `custom.js net::ERR_ABORTED` and one expected 422 `StartConnection` (`omniview:connection/failed`, from Connect on an unreachable context); no WebKit page error, nothing else; no audit line holds an environment. The run found nothing to change.
- **Showcase** (`~/Notes/omniview/landing-shots/`, `2026-12-01_LK17_<what>-<chromium|webkit>.png`): `name-and-tags-sheet-environment-field`, `connections-environment-line-and-column`, `connections-environment-facet-open`, `connections-minus-env-production-left-out-line`.

## Not verified

The native window, Windows and Linux were not run. The layout of a long `Unavailable environment · …` line in the name column (clipped by the cell) and of the Environment column at 1280 px are not measured.
