# COPY-k8s: the copy pass over the landing

Branch `landing/copy-pass`, on `feature/ui-next` at 57d00ec9 (LK16c). The owner read the import sheet and said: too much text, no explanatory text anywhere in the modal, it reads AI-written. The import sheet was cleaned in LK16c; this pass applies the same rule to every other surface of the landing.

## The rule

UI text is LABELS, not explanation. Delete the sentences that explain what a thing is, is not, does, will not do, or reassure. Do not replace them with shorter sentences and do not move them into tooltips.

Keep: titles; field labels; button and menu labels; counts; item names; state words; a 1 to 3 word reason where a row or a disabled control would be ambiguous without it (`Added by a rule`, `Already first`, `Not found`); placeholders that show an example of INPUT (the search field's `platform:eks -tag:prod`); validation and refusal sentences that tell the person what to fix (the host's or the store's own sentence, shown once); and exactly ONE safety line, on the note field. Screen-reader-only live announcements (`X moved to position 2 of 3`) stay.

Nothing changes in behaviour, layout structure, accessibility names of controls or error handling.

## Inventory

Every user-visible string under `ui/src/landing/**` (the sidebar's entries are `landing/navigator.ts`; `ui/src/sidebar/**` holds none), as it is BEFORE this pass, with its decision. A row may cover several strings of one kind (`n` is in the totals). Paths are under `ui/src/`; line numbers are those of the base commit.

### Edit folder (FolderSheet.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/FolderSheet.tsx:14` | `Folder / Resources / Server / Lab / Shield / Globe / Tools / Archive` | keep: icon names (tips) |
| `landing/organization/FolderSheet.tsx:63` | `The saved folders cannot be changed. (the reason printed under each locked field)` | label: `Cannot be changed` (the notice at the top carries the store's sentence once) |
| `landing/organization/FolderSheet.tsx:64` | `Enter a name.` | keep: validation: tells the person what to fix |
| `landing/organization/FolderSheet.tsx:64` | `Give every rule a value.` | keep: validation: tells the person what to fix |
| `landing/organization/FolderSheet.tsx:64` | `Change a value before saving.` | label: `No changes` (the reason of the disabled Save) |
| `landing/organization/FolderSheet.tsx:74` | `and {n} more` | label: `+N`, as the import sheet |
| `landing/organization/FolderSheet.tsx:105` | `Edit folder` | keep: title |
| `landing/organization/FolderSheet.tsx:107` | `{the folder's name}` | keep: item name |
| `landing/organization/FolderSheet.tsx:109` | `Cancel / Close / Save` | keep: button labels |
| `landing/organization/FolderSheet.tsx:112` | `{the store's sentence: "Your saved folders were written by a newer version of this plugin, so they are not shown and cannot be changed here." / "Your saved folders could not be read, so they are not shown and cannot be changed."}` | keep: the store's own sentence, shown once |
| `landing/organization/FolderSheet.tsx:113` | `{the host's or the store's refusal sentence of a failed save}` | keep: refusal sentence that says what to fix, shown once |
| `landing/organization/FolderSheet.tsx:114,125,185,191` | `Name / Connections / Color / Icon` | keep: field labels |
| `landing/organization/FolderSheet.tsx:125` | `Connections put in by hand stay in the folder whatever the rules say.` | delete — explains what the Connections field does |
| `landing/organization/FolderSheet.tsx:126,192` | `Connections in the folder / Folder icon` | keep: accessible names of controls (unchanged) |
| `landing/organization/FolderSheet.tsx:128` | `Automatic rules still include this connection. / … these connections.` | delete — explains the preview; the preview row already says `Automatic` (or `Manual + automatic`) |
| `landing/organization/FolderSheet.tsx:130,132` | `Unavailable connections (Disclosure title and list name) + count` | keep: title with a count; list name |
| `landing/organization/FolderSheet.tsx:136` | `Not listed now` | keep: a 3-word reason on a row that would be ambiguous without it |
| `landing/organization/FolderSheet.tsx:137,165` | `Remove {key} / Remove rule N` | keep: accessible names of buttons (unchanged) |
| `landing/organization/FolderSheet.tsx:142` | ``Automatic rules + `None` / count`` | keep: title; count and state word |
| `landing/organization/FolderSheet.tsx:144` | `A connection joins the folder when every rule is true. A fact that is not known never makes a rule true or false.` | delete — explains how rules work |
| `landing/organization/FolderSheet.tsx:145` | `The saved rules of this folder could not be read, so they cannot be changed here.` | keep: the store's own refusal sentence (`folders.ts`), shown once |
| `landing/organization/FolderSheet.tsx:148` | `Rule N field / Rule N operator / Rule N value` | keep: accessible names of the rule's controls (unchanged) |
| `landing/organization/FolderSheet.tsx:153` | `Unavailable: another version wrote it. It adds no connection and stays.` | label: `Unavailable` |
| `landing/organization/FolderSheet.tsx:159` | `Choose a value` | keep: a 3-word prompt shown only by a value select that has nothing to choose from; not a sentence |
| `landing/organization/FolderSheet.tsx:161` | `Text to look for` | delete — explains the input; the operator before it (`Contains`) and the field name say it |
| `landing/organization/FolderSheet.tsx:169` | `Add rule` | keep: button label |
| `landing/organization/FolderSheet.tsx:169` | `The saved rules of this folder could not be read, so they cannot be changed here. (the Add rule button's reason)` | label: `Cannot be changed` (the notice above carries the store's sentence once) |
| `landing/organization/FolderSheet.tsx:169` | `Use at most 8 rules.` | keep: validation: tells the person what to fix (the Add rule button's reason at the limit) |
| `landing/organization/FolderSheet.tsx:172` | `Matching preview` | keep: title |
| `landing/organization/FolderSheet.tsx:172` | `{n} matches · {m} not known (the Disclosure's meta)` | label: the groups carry their counts: `Matches 3` and `Not known 4`, each with its rows; no outer meta |
| `landing/organization/FolderSheet.tsx:174` | `No connection is in the folder.` | delete — the group `Matches 0` says it |
| `landing/organization/FolderSheet.tsx:174` | `Manual + automatic / Manual / Automatic` | keep: state words of a row |
| `landing/organization/FolderSheet.tsx:174,179` | `Matching connections / Connections not known` | keep: list names (unchanged) |
| `landing/organization/FolderSheet.tsx:178` | `Not known: for these connections a fact a rule reads is missing, or a rule is unavailable, so the rules prove none of them in or out.` | delete — explains the group; the group heading `Not known 4` is the label |
| `landing/organization/FolderSheet.tsx:179` | `Not known (on each row of the not-known list)` | delete — the group heading says it once |
| `landing/organization/FolderSheet.tsx:188` | `Use default color` | keep: button label |
| `landing/organization/FolderSheet.tsx:196` | `Your changes to {name} are lost, and it goes back to how it was saved.` | delete — a confirm keeps its title (`Discard changes`) and its buttons; no body |
| `landing/organization/FolderSheet.tsx:196` | `Discard changes / Cancel / Discard` | keep: title and buttons |

### Create folder, Delete folder and Reset (FolderDialogs.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/FolderDialogs.tsx:39` | `Create folder / Reset {name}` | keep: titles |
| `landing/organization/FolderDialogs.tsx:46` | `Copied. / Could not copy.` | keep: the result of a press, in state words |
| `landing/organization/FolderDialogs.tsx:47` | `Cancel / Copy saved data / Create / Reset` | keep: button labels |
| `landing/organization/FolderDialogs.tsx:49` | `Enter a name.` | keep: validation: tells the person what to fix |
| `landing/organization/FolderDialogs.tsx:55` | `Name` | keep: field label |
| `landing/organization/FolderDialogs.tsx:66` | `What is saved for your {name} cannot be read by this version, so it is shown empty and cannot be changed. Resetting replaces it with an empty one: what it held is lost. Copy it first to keep it.` | label: `Cannot be read`, the sheet's `meta` line (the kit: "what the dialog is about, in a few words"); the sheet keeps its title and buttons and has no body |
| `landing/organization/FolderDialogs.tsx:66` | ``The offer to import from the previous version will return. (the use of `after`; counted at `reset.ts`)`` | delete — with `after` in `reset.ts` |
| `landing/organization/FolderDialogs.tsx:90` | `Delete folder / Folder / Delete` | keep: title, the kind of the subject, the verb |
| `landing/organization/FolderDialogs.tsx:90` | `The folder is deleted. The connections in it are kept.` | delete — repeats the title and reassures; no body (the subject line names the folder) |

### Reset: the documents (reset.ts)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/reset.ts:16` | `pins and the Connections card's collapse / folders / tags and notes / recent connections / saved views / table layout / import record` | keep: item names in the Reset menu items and sheet titles |
| `landing/organization/reset.ts:22` | `The offer to import from the previous version will return.` | delete — reassures; `after` goes from the type |

### Save view, Rename, Replace, Delete (ViewDialogs.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/ViewDialogs.tsx:11` | `Save view / Rename view / Replace saved view / Delete view; Save / Rename / Replace / Delete` | keep: titles and verbs |
| `landing/organization/ViewDialogs.tsx:13` | `The saved view is replaced with what this page shows now. Its name stays.` | delete — a confirm keeps its title and buttons; no body |
| `landing/organization/ViewDialogs.tsx:14` | `The view is deleted. The page stays as it is.` | delete — repeats the title and reassures; no body |
| `landing/organization/ViewDialogs.tsx:58` | `Cancel / Name / Enter a name.` | keep: button label, field label, validation |

### Name and tags (IdentitySheet.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/IdentitySheet.tsx:17` | `None` | keep: option label |
| `landing/organization/IdentitySheet.tsx:61` | `The saved tags and notes cannot be changed. (the reason printed under each locked field)` | label: `Cannot be changed` (the notice at the top carries the store's sentence once) |
| `landing/organization/IdentitySheet.tsx:122` | `The name was saved, but not the tags and note. {sentence}` | keep: the result of a save that half-worked: says what was and was not saved; the sentence after it is the store's |
| `landing/organization/IdentitySheet.tsx:148` | ``Name and tags / Tags and note (`sheetTitle`)`` | keep: title |
| `landing/organization/IdentitySheet.tsx:155` | `Cancel / Close / Save` | keep: button labels |
| `landing/organization/IdentitySheet.tsx:156` | `Change a value before saving.` | label: `No changes` (the reason of the disabled Save) |
| `landing/organization/IdentitySheet.tsx:163` | `{the store's sentence of why the tags cannot be edited}` | keep: the store's own sentence, shown once |
| `landing/organization/IdentitySheet.tsx:168` | `{the store's or the host's sentence of a failed save}` | keep: refusal sentence, shown once |
| `landing/organization/IdentitySheet.tsx:175` | `{the host's sentence when it refuses the name} (the live alert and the field's message)` | keep: the host's own sentence; the owner's rule keeps it once on the field and once to assistive technology (unchanged) |
| `landing/organization/IdentitySheet.tsx:178` | `Display name` | keep: field label |
| `landing/organization/IdentitySheet.tsx:178` | `Shown in place of the original name. Your kubeconfig is not changed.` | delete — explains and reassures |
| `landing/organization/IdentitySheet.tsx:206` | `Reset to original name` | keep: button label |
| `landing/organization/IdentitySheet.tsx:212` | `Tags` | keep: field label |
| `landing/organization/IdentitySheet.tsx:212` | `Press Enter to add a tag.` | delete — instructs |
| `landing/organization/IdentitySheet.tsx:220` | `Add a tag` | keep: 3-word label of what the input takes; the only cue left for the Enter key |
| `landing/organization/IdentitySheet.tsx:230` | `Added tags` | keep: accessible name of the chips (unchanged) |
| `landing/organization/IdentitySheet.tsx:253` | `Environment` | keep: field label |
| `landing/organization/IdentitySheet.tsx:253` | `Chosen by you, never read from the kubeconfig. Folder rules and search (env:) use it.` | delete — explains what the field is |
| `landing/organization/IdentitySheet.tsx:253` | `A newer version of this plugin saved an environment this version does not know. It stays until you choose another.` | delete — explains; the select already lists `Unavailable environment` |
| `landing/organization/IdentitySheet.tsx:263` | `` Note + `optional` `` | keep: field label and its aside |
| `landing/organization/IdentitySheet.tsx:263` | `Saved as plain text on this computer. Do not put passwords or tokens here.` | label: the ONE safety line, shortened: `Plain text. No passwords or tokens.` |
| `landing/organization/IdentitySheet.tsx:273` | `Avatar color` | keep: field label |
| `landing/organization/IdentitySheet.tsx:293` | `Use default color` | keep: button label |
| `landing/organization/IdentitySheet.tsx:302` | `Discard changes / Cancel / Discard` | keep: title and buttons |
| `landing/organization/IdentitySheet.tsx:303` | `Your changes to {name} are lost, and it goes back to how it was saved.` | delete — a confirm keeps its title (`Discard changes`) and its buttons; no body |

### Name and tags: the store (identities.ts)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/identities.ts:29` | `Blue / Green / Amber / Red / Purple / Cyan / Gray` | keep: colour names |
| `landing/organization/identities.ts:35` | `Name and tags / Tags and note` | keep: titles |
| `landing/organization/identities.ts:106` | `Your saved tags and notes were written by a newer version of this plugin, so they are not shown and cannot be changed here. / … could not be read, so they are not shown and cannot be changed.` | keep: the store's own sentences, shown once in a notice |
| `landing/organization/identities.ts:112` | `Tags cannot be saved for that connection. / What is saved for this connection could not be read, so it cannot be changed here. / A connection can have at most 16 tags. / A tag can have at most 64 characters. / That tag is already there. / A note can have at most 512 characters. / Tags and notes can be saved for at most 1,024 connections. / Your saved tags and notes are full. Remove a note or some tags to make room.` | keep: the store's refusal sentences: they tell the person what to fix, shown once |

### The stores' own sentences

| file:line | current text | decision |
|---|---|---|
| `landing/organization/folders.ts:71` | `Your saved folders were written by a newer version of this plugin, so they are not shown and cannot be changed here. / Your saved folders could not be read, so they are not shown and cannot be changed.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/folders.ts:76` | `That connection cannot be put in a folder. / That folder is not available. / That folder could not be made. Try again. / A folder needs a name of 1 to 80 characters. / A folder with that name already exists. / You can have at most 32 folders. Remove one to make room. / Your folders hold 1,024 connections in all, which is the most. Take a connection out of a folder to make room. / Your saved folders are full. Remove a folder, or take connections out of one, to make room. / A rule needs a field and an operator from the lists, and a value of 1 to 64 characters. / A folder can have at most 8 rules. Remove one to make room. / The saved rules of this folder could not be read, so they cannot be changed here.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/views.ts:60` | `Your saved views were written by a newer version of this plugin, so they are not shown and cannot be changed here. / Your saved views could not be read, so they are not shown and cannot be changed.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/views.ts:65` | `That view is not available. / That view could not be made. Try again. / A view needs a name of 1 to 80 characters. / A view with that name already exists. / You can have at most 32 saved views. Delete one to make room. / Your saved views are full. Delete a view to make room.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/views.ts:88` | `{The state filter} is longer than 128 characters. Shorten it to save this page as a view.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/table.ts:43` | `Your saved table layout was written by a newer version of this plugin, so it is not shown and cannot be changed here. / … could not be read, so it is not shown and cannot be changed. / Your saved table layout is too large to change. Reset it to start again.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/schema.ts:109` | `Your saved organization was written by a newer version of this plugin, so it is shown empty and cannot be changed here. / Your saved organization could not be read, so it is shown empty and cannot be changed.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/schema.ts:144` | `That connection cannot be pinned. / You can pin at most 1,024 connections. / Your saved organization is too large to add to.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/store.ts:13` | `Your saved organization could not be read just now. / Your saved organization is still being read. Try again in a moment. / The change could not be saved. Try again. / Your saved organization changed in another window while this was being saved. Try again.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/store.ts:123` | `The saved data changed in another window, so nothing was reset. Open Reset again to see it as it is now.` | keep: the store's own sentence: refusal or unreadable state, shown once |
| `landing/organization/recent.ts:95` | `Your recent connections were written by a newer version of this plugin, so they are left as they are. / … could not be read, so they are left as they are. / Your recent connections are too large to add to. / That connection cannot be recorded.` | keep: the store's own sentences (never shown to a person: for a test and the console) |
| `landing/organization/migration.ts:48` | `Your saved import record was written by a newer version of this plugin, so it cannot be changed here. / … could not be read, so it cannot be changed. / Your saved import record is too large to add to.` | keep: the store's own sentence: refusal or unreadable state, shown once |

### Import sheet (LK16c, already lean)

| file:line | current text | decision |
|---|---|---|
| `landing/organization/ImportSheet.tsx:14` | `Pins / Tags / Notes / Colours / Recent / Folders / Not imported (and the units in a count)` | keep: group labels with counts (LK16c) |
| `landing/organization/ImportSheet.tsx:32` | `{kind} · Already set / Rules not imported: {why} / Not found / In two kubeconfigs / Could not be read` | keep: row reasons of 1 to 3 words (LK16c) |
| `landing/organization/ImportSheet.tsx:55` | `Review… / Do not ask again` | keep: button labels |
| `landing/organization/ImportSheet.tsx:60` | `Import from the previous version (notice and sheet title)` | keep: title; the one line of the notice (LK16c) |
| `landing/organization/ImportSheet.tsx:88` | `Nothing imported / Imported: {counts} / Nothing to import` | keep: result in counts and state words |
| `landing/organization/ImportSheet.tsx:96` | `Cancel / Close / Import / Import again` | keep: button labels |
| `landing/organization/import.ts:105` | `Blue / Green / Red / Purple / Pink / Brown / Closest: Amber / Closest: Cyan / Closest: Gray` | keep: row reasons of 1 to 3 words (LK16c) |
| `landing/organization/import.ts:110` | `Over the limit / Not readable / Too long / No match: {colour} / Log is full / Name not allowed / Members not found / Members in two kubeconfigs` | keep: row reasons of 1 to 3 words (LK16c) |
| `landing/organization/import.ts:124` | `{n} empty, {n} too long, {n} over the limit (a tags row)` | keep: counts and state words |
| `landing/organization/import.ts:373` | `Pins / Tags, notes and colours / Recent connections / Folders (the keys that could not be read)` | keep: item names |
| `landing/organization/legacyRules.ts:11` | `Unreadable / Too many rules / Joined by "or" / Unsupported operator / Unsupported tag operator / Provider rule / Unsupported field / Names differ / Tags cut / Unsupported state / Unsupported value` | keep: row reasons of 1 to 3 words (LK16c) |

### Rules and environments

| file:line | current text | decision |
|---|---|---|
| `landing/organization/rules.ts:13` | `Equals / Does not equal / Contains / Does not contain` | keep: operator names (select options) |
| `landing/organization/rules.ts:28` | `Platform / Region / Name / Status / Tag / Environment; connected / not connected` | keep: field names and the two values of Status |
| `landing/organization/rules.ts:72` | `{Platform equals EKS and Name contains prod}` | keep: the rule's own text (data), used by the connection page's `Added by a rule` |
| `landing/organization/environments.ts:5` | `Production / Staging / Development / Testing / Unavailable environment` | keep: names and one state word |

### Connections page (list.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/list.tsx:55` | `Table / Cards / Connection presentation / Connection state / Columns` | keep: labels |
| `landing/list.tsx:59` | `{n} connection / connections (facet option descriptions, card group meta)` | keep: counts |
| `landing/list.tsx:107` | `Wait until the connections are listed. (the reason of the disabled Edit folder…)` | label: `Connections not listed` |
| `landing/list.tsx:107` | `Edit folder… / Delete folder… / Rename view… / Replace with current view… / Delete view… / Save view… / Reset table layout` | keep: menu labels |
| `landing/list.tsx:124` | ``What is saved for it could not be read, so it cannot be changed here. (the reason of `{n} unavailable views`)`` | label: `Could not be read` |
| `landing/list.tsx:124` | `{n} unavailable view / views` | keep: count and state word |
| `landing/list.tsx:134` | `The table is sorted by it. (the reason of the sorted column in the Columns picker)` | label: `Sorted` |
| `landing/list.tsx:137` | `Couldn't change the columns. (+ the store's sentence)` | keep: the title of a failed change; the store's sentence follows |
| `landing/list.tsx:172` | `Connected / Needs attention / Pinned / Recent` | keep: strip filters (with counts) |
| `landing/list.tsx:180` | `Refreshing… / The last refresh failed` | keep: state words in the footer |
| `landing/list.tsx:181` | `{n connections} left out: a fact this search reads is not known.` | label: `1 not known` |
| `landing/list.tsx:182` | `Not a search field: foo (searched as text). Fields: platform, region, name, status, tag, environment.` | label: `foo: searched as text` (the list of fields goes) |
| `landing/list.tsx:196` | `View / View: {name} (modified) / Missing view / Folder / Folder: {name} / Missing folder / Search: {text} / Platform: {value} (the chips of the filters in force)` | keep: chip labels |
| `landing/list.tsx:216` | `Refresh connections / Connections (page title)` | keep: labels |
| `landing/list.tsx:250` | `Search, or platform:eks -tag:prod` | keep: a placeholder that shows an example of input |
| `landing/list.tsx:250` | `Search connections / Search, filter and view connections / Platform / All platforms / Environment / All environments / Region / All regions` | keep: labels and accessible names |
| `landing/list.tsx:254` | `No connection states its platform. (the reason of the disabled Platform picker)` | label: `No platforms` |
| `landing/list.tsx:264` | `No connection has an environment. Choose one when you edit a connection's tags.` | label: `No environments` |
| `landing/list.tsx:275` | `No connection states its region. (the reason of the disabled Region picker)` | label: `No regions` |

### Shared words (entry.ts)

| file:line | current text | decision |
|---|---|---|
| `landing/entry.ts:21` | `Kubernetes / Connection settings` | keep: titles |
| `landing/entry.ts:34` | `Reading connections… / No connections found / The connections could not be read.` | keep: state words of the empty, loading and error states (the error sentence is the page's one line of what failed) |
| `landing/entry.ts:37` | `Kubernetes reads them from your kubeconfig files.` | delete — explains where connections come from (Home's empty state and the Connections page's) |

### Home (home.tsx, sections.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/home.tsx:73` | `Import from the previous version… / Connections (card) / Retry` | keep: labels |
| `landing/home.tsx:99` | ``Kubernetes reads them from your kubeconfig files. (the use in Home's empty state; counted at `entry.ts`)`` | delete — the hint goes (`hint` is the kit's required prop: an empty string); the title `No connections found` and the action stay |
| `landing/sections.tsx:39` | `No connections in {title}` | label: `No connections` (the card's title is the line above it) |
| `landing/sections.tsx:41` | `Add members or an automatic rule.` | delete — instructs |
| `landing/sections.tsx:50` | `View all {n} / Saved views` | keep: link label with a count; card title |

### Connection settings page (connection.tsx)

| file:line | current text | decision |
|---|---|---|
| `landing/connection.tsx:24` | `Cluster / API server / User / Kubeconfig / Default namespace (the context rows); Connection / Organization / Cluster (cards); Display name` | keep: labels |
| `landing/connection.tsx:55` | `This connection is no longer available / {hint} / Back to Connections` | keep: the state in a title and a link; the hint goes (below) |
| `landing/connection.tsx:55` | `It may have been removed, or its kubeconfig may have changed.` | delete — explains |
| `landing/connection.tsx:72` | `Open cluster / Connect / Check connection / Disconnect / Remove connection… / Edit…` | keep: button and menu labels |
| `landing/connection.tsx:93` | `How this connection is named in lists and search.` | delete — explains what the row is; when the connection has tags the line is the tags themselves (data), unchanged |
| `landing/connection.tsx:96` | `Environment / Folders (n of m) / New folder… / Pinned / Platform / Region / Kubernetes / Connection settings` | keep: labels, a count and a title |
| `landing/connection.tsx:100` | `No folders yet.` | label: `No folders` |
| `landing/connection.tsx:103` | `Added by a rule: Platform equals EKS and Name contains prod.` | label: `Added by a rule: Platform equals EKS and Name contains prod`: the label and the rule's own text, without the sentence's full stop |
| `landing/connection.tsx:114` | `Pinned connections appear on Home.` | delete — explains what a pin does |

### Menus, answers and reasons (hooks.ts, organize.ts, model.ts, facts.ts)

| file:line | current text | decision |
|---|---|---|
| `landing/hooks.ts:39` | `Kubernetes settings / Open Kubernetes settings / Create folder… / Reset {name}…` | keep: labels |
| `landing/hooks.ts:54` | `Couldn't open {name}. / Couldn't connect … / {name} failed its check. / Couldn't disconnect … / Couldn't remove … / Couldn't {what} {name}. / Couldn't edit the tags of {name}. / Nothing was reset.` | keep: the title of a failure, with the item's name; the host's or the store's sentence follows |
| `landing/hooks.ts:67` | `Check passed.` | keep: the title of a result |
| `landing/hooks.ts:67` | `{name} is healthy.` | label: `{name}` (the title says it passed; the line names the connection) |
| `landing/hooks.ts:105` | `Wait for the organization save to finish. (the reason of an item while a change of that connection is being saved)` | label: `Saving…` |
| `landing/hooks.ts:108` | `The window is too narrow to show the quick view. (the reason of the disabled Quick view)` | label: `Window too narrow` |
| `landing/hooks.ts:111` | `Added by a rule` | keep: a reason of 3 words that the row would be ambiguous without |
| `landing/hooks.ts:127` | ``What is saved for it could not be read, so it cannot be changed here. (the reason of `{n} unavailable folders`)`` | label: `Could not be read` |
| `landing/hooks.ts:127` | `{n} unavailable folder / folders` | keep: count and state word |
| `landing/hooks.ts:149` | `Quick view / Open / Connect and open / Open in new tab / Open in new window / Pin / Unpin / Folders / New folder… / Edit tags… / Edit name and tags… / Connect / Check connection / Disconnect… / Connection settings / Copy name / Remove connection…` | keep: menu labels |
| `landing/organize.ts:28` | `Move up / Move down / Open / Edit folder… / Rename… / Delete… (and Delete folder…)` | keep: menu labels |
| `landing/organize.ts:30` | `Already first / Already last` | keep: a reason of 2 words on a disabled item |
| `landing/organize.ts:45` | `Couldn't {what}. / Couldn't move {name}.` | keep: the title of a failure; the store's sentence follows |
| `landing/organize.ts:61` | `{name} moved to position {n} of {m}` | keep: screen-reader-only live announcement (kept by the brief) |
| `landing/model.ts:123` | `{n} connections / {n} connected / {n} needs sign-in / {n} not connected` | keep: counts and state words |
| `landing/model.ts:205` | `Note matches / Tag: {tag}` | keep: the row's reason for being in a search: 2 to 3 words |
| `landing/model.ts:234` | `Open / Sign in / Retry (the first button of a row)` | keep: button labels |
| `landing/model.ts:244` | `Connecting… / Checking… / Disconnecting… / Removing…` | keep: state words |
| `landing/model.ts:252` | `A start is under way. / A check is under way. / A disconnect is under way. / A removal is under way. (each + "Try again when it has finished.": the reason of Open, Connect, Check, Disconnect and Remove while the host is doing something to the connection)` | label: the word the Status column already says: `Connecting…` / `Checking…` / `Disconnecting…` / `Removing…` (`BUSY_WORDS`); `UNDER_WAY` goes |
| `landing/model.ts:278` | `Already connected. / Already disconnected.` | keep: reasons of 2 words |
| `landing/model.ts:279` | `Connect first to check it.` | label: `Not connected.` (the reason Disconnect already has) |
| `landing/model.ts:280` | `Not connected.` | keep: a reason of 2 words |
| `landing/facts.ts:59` | `Last known value. It may be out of date.` | label: `Last known` |
| `landing/facts.ts:69` | `Kubernetes version / Platform / Region (the names of the dash)` | keep: accessible names of the missing values (unchanged) |
| `landing/facts.ts:78` | `Connect to see the version. (the dash's reason and the quick view's value)` | label: `Not connected` |
| `landing/facts.ts:78` | `The version could not be read.` | label: `Could not be read` |
| `landing/facts.ts:78` | `The server did not report its version.` | label: `Not reported` |
| `landing/facts.ts:95` | `The kubeconfig does not state a platform / region for this connection.` | label: `Not stated` |

### Quick view, cells, sidebar (quick.ts, parts.tsx, collection.tsx, navigator.ts, facets.ts)

| file:line | current text | decision |
|---|---|---|
| `landing/quick.ts:38` | `Platform / Kubernetes / Region / Environment / Last opened / Pinned (Yes) / Folders / Tags / Note / Connection ID; {name} (by rule); {value} (last known)` | keep: row labels and short state words (the host's reason line stays as the notice) |
| `landing/parts.tsx:25` | `Pinned (glyph name and tip) / Dismiss / More actions for {name} / Actions for {kind} {name}` | keep: labels and accessible names (unchanged) |
| `landing/collection.tsx:43` | `Connection / Status / Kubernetes / Region / Platform / Environment / Pinned / Tags / Folders / Last opened / Actions (column headers); No environment / Not pinned / No tags / No folders / Never opened (the names of the dashes)` | keep: labels and state words |
| `landing/navigator.ts:60` | `Kubernetes / All connections / Recent / Pinned / Connected / Needs attention / Folders / Saved views / Connections` | keep: sidebar labels |
| `landing/facets.ts:36` | `Not detected` | keep: state word (a heading of the cards) |

## Totals

| | strings | rows |
|---|---|---|
| considered | 465 | 178 |
| delete | 22 | |
| label (replaced by a label) | 35 | |
| keep | 408 | |

## Result

Code at `c865f8aa87`. 465 strings considered in 178 rows: 22 deleted, 35 replaced by a label, 408 kept (titles, field, button and menu labels, counts, item names, state words, validation, and the stores' own sentences). `ui/src` product code: +79 −90 lines (net −11) and −3,494 bytes of the 13 files it touches; tests +42 −48. Go is untouched.

### What the pages say now

- **Edit folder.** No help under Connections, no paragraph over the rules, no placeholder on a text value, no notice that the rules still include a connection (its row in the preview says `Automatic`). A rule this build cannot read says `Unavailable`. The preview is two groups with their counts and rows, `Matches 3` and `Not known 4` (the rows of `Not known` carry no word of their own; a list past 256 ends in `+N`, as in the import sheet). A locked sheet's fields and Add rule say `Cannot be changed` (the notice above says the store's sentence once). Save with nothing changed says `No changes`.
- **Name and tags.** No help under Display name, Tags or Environment. Note keeps the ONE safety line: `Plain text. No passwords or tokens.`
- **Confirmations.** Discard changes, Delete folder, Replace saved view and Delete view are their title, the subject's name where there is one, and Cancel and the verb. The kit takes `message` as a required string, so it is `""`. The Reset sheet is its title, a `Cannot be read` meta line, Copy saved data, Cancel and Reset.
- **Empty states.** A folder card with no connection says `No connections`. Home's empty state and the Connections page's lose the hint (the kit's required `hint` is `""`); the title and the way to the settings stay. The settings page says `No folders`, and has no help under Name and tags (its tags stay as the line, when there are any) or under Pinned.
- **Search footer.** `2 not known · owner: searched as text`.
- **Reasons** (the tip or the description of a disabled control, a dash or a row), 1 to 3 words: `Connecting…`, `Checking…`, `Disconnecting…`, `Removing…` (the words the Status column says), `Not connected.`, `Saving…`, `Window too narrow`, `Could not be read`, `Sorted`, `Connections not listed`, `No platforms`, `No environments`, `No regions`. The dash of a fact that is not known says `Not stated`, `Not connected`, `Could not be read` or `Not reported`; the tip of a last known version ends in `Last known`; a check that passed says `Check passed.` and the connection's name.

### Sentences that stay

- `Plain text. No passwords or tokens.`: the one safety line.
- `Enter a name.`, `Give every rule a value.`, `Use at most 8 rules.`: validation that tells the person what to fix.
- The stores' own sentences (`UNREADABLE`, `REFUSED`, `SENTENCES` and `CHANGED` of `organization/*.ts`, for example `Saved folders are from a newer version.`) and the host's own (the refusal of a name, the reason line of a start that failed): each is shown once, in a notice or on the field.
- `Name saved. Tags and note not saved. {the store's sentence}`: the result of a save that half worked.
- `The connections could not be read.` (with Retry), `This connection is no longer available` (the title of that empty state), `The last refresh failed` (the footer's state) and `Couldn't {verb} {name}.` (the title of a failure; the sentence of the host or the store follows).

### For the owner to decide

- The stores' refusal sentences are cut to a state and, where there is an action, the action (list below).
- `ConfirmDialog.message` and `EmptyState.hint` are required by the kit, so they are `""`: an empty paragraph that adds a small gap. The kit's own words (the empty and no-match titles of the Connections page, `Working`, `Type X to confirm`) are not this plugin's and are unchanged.
- The version's dash and the quick view's row say `Not connected` (a 3-word alternative is `Connect to see`).
- Two 3-word placeholders stay: `Add a tag` (the only cue for the Enter key now) and `Choose a value` (a value select with nothing to choose).
- The Reset sheet has one line under its title: what Reset removes (list below).
- `Added by a rule: Platform equals EKS and Region contains eu-` stays as the label and the rule's own text, without the full stop.

### Verification

- At `c865f8aa87`: `pnpm run lint`, `pnpm run build`, `pnpm test` (153 files, 5,356 tests: the count of LK16c; no test is deleted, the assertions of removed sentences are now labels, roles and counts, or are gone where the behaviour they pinned is gone) and `pnpm run test:scripts` (44 of 44) pass.
- Real host, Omniview-server at 8e4416abc (lk-host4), private HOME and ports, `/tmp/copy/audit.mjs` on Chromium and WebKit, 51 of 51 checks each, over three hosts: one with folders (a member and a rule this build cannot read, rules unavailable as a whole, an item that cannot be read), a saved view that is tied and one that cannot be read, an unknown environment and, later, documents of a later version; one that keeps nothing of the person's; one with no connection. Opened and read: Home and its empty folder card, Edit folder (rules and preview, an unavailable member and rule, rules unavailable as a whole, Discard changes), Create folder, Name and tags (an environment this build does not know, Discard changes), Save, Rename, Replace and Delete view, the footer with an unknown field, a fact not known and both, Columns with the sorted column, the row menu (Check, Disconnect, an unavailable folder), the quick view, the Reset dialog of the saved views (the table layout's is offered too), the settings page with and without folders, the Environment facet with nothing to choose from, and both empty states. No removed sentence is drawn, tipped or described on any of them; no text of the sheets and of the footer is cut off by its box (a script compares the box of each text with its content); there is no console error, page error or failed call beyond the host's own browser-mode banner and an aborted HEAD of `custom.js`. At 700 px the quick view item says `Window too narrow`.
- Showcase, 1440x900, in `~/Notes/omniview/landing-shots/` as `2026-12-01_COPY_<surface>-before-chromium.png`, `-after-chromium.png` and `-after-webkit.png` (the befores from the base commit's build): `edit-folder-sheet-rules-and-preview`, `name-and-tags-sheet`, `connections-footer-not-known-and-unknown-field`, `home-empty-folder`, `delete-folder-confirmation`, `reset-dialog`, `connection-settings-page`.
- Not verified: the native window; Windows and Linux; `Connecting…`, `Saving…` and the other reasons that last a moment (unit tests only).

### Follow-up: `landing/copy-follow`

- Matching preview: an empty group is not drawn; with nothing in either the preview says `No matches`.
- Reset sheet: the line under the title is `Removes all pins.` / `Removes all saved folders on this computer.` / `Removes all tags and notes on this computer.` / `Removes all recent connections on this computer.` / `Removes all saved views on this computer.` / `Removes the saved table layout on this computer.` / `Removes the import record on this computer.` (it replaces `Cannot be read`); the confirm button is `Reset pins`, `Reset folders`, `Reset tags and notes`, `Reset recent connections`, `Reset saved views`, `Reset table layout`, `Reset import record` (it was `Reset`).
- The stores' sentences, old → new (the rest of the refusals are validation of a name, a limit or a rule, and are unchanged):

| where | old | new |
|---|---|---|
| `schema.ts` newer | `Your saved organization was written by a newer version of this plugin, so it is shown empty and cannot be changed here.` | `Saved pins are from a newer version.` |
| `schema.ts` malformed | `Your saved organization could not be read, so it is shown empty and cannot be changed.` | `Saved pins cannot be read. Reset to continue.` |
| `schema.ts` bytes | `Your saved organization is too large to add to.` | `Pins are too large to save.` |
| `folders.ts` newer | `Your saved folders were written by a newer version of this plugin, so they are not shown and cannot be changed here.` | `Saved folders are from a newer version.` |
| `folders.ts` malformed | `Your saved folders could not be read, so they are not shown and cannot be changed.` | `Saved folders cannot be read. Reset to continue.` |
| `folders.ts` full | `Your saved folders are full. Remove a folder, or take connections out of one, to make room.` | `Folders are too large to save. Remove a folder or connections.` |
| `folders.ts` locked | `The saved rules of this folder could not be read, so they cannot be changed here.` | `The rules of this folder cannot be read.` |
| `identities.ts` newer | `Your saved tags and notes were written by a newer version of this plugin, so they are not shown and cannot be changed here.` | `Saved tags and notes are from a newer version.` |
| `identities.ts` malformed | `Your saved tags and notes could not be read, so they are not shown and cannot be changed.` | `Saved tags and notes cannot be read. Reset to continue.` |
| `identities.ts` entry | `What is saved for this connection could not be read, so it cannot be changed here.` | `The tags and note of this connection cannot be read.` |
| `identities.ts` full | `Your saved tags and notes are full. Remove a note or some tags to make room.` | `Tags and notes are too large to save. Remove a note or tags.` |
| `views.ts` newer | `Your saved views were written by a newer version of this plugin, so they are not shown and cannot be changed here.` | `Saved views are from a newer version.` |
| `views.ts` malformed | `Your saved views could not be read, so they are not shown and cannot be changed.` | `Saved views cannot be read. Reset to continue.` |
| `views.ts` full | `Your saved views are full. Delete a view to make room.` | `Saved views are too large to save. Delete a view.` |
| `table.ts` newer | `Your saved table layout was written by a newer version of this plugin, so it is not shown and cannot be changed here.` | `Table layout is from a newer version.` |
| `table.ts` malformed | `Your saved table layout could not be read, so it is not shown and cannot be changed.` | `Table layout cannot be read. Reset to continue.` |
| `table.ts` too large | `Your saved table layout is too large to change. Reset it to start again.` | `Table layout is too large to save. Reset to continue.` |
| `migration.ts` newer | `Your saved import record was written by a newer version of this plugin, so it cannot be changed here.` | `Import record is from a newer version.` |
| `migration.ts` malformed | `Your saved import record could not be read, so it cannot be changed.` | `Import record cannot be read. Reset to continue.` |
| `migration.ts` too large | `Your saved import record is too large to add to.` | `Import record is too large to save.` |
| `recent.ts` newer | `Your recent connections were written by a newer version of this plugin, so they are left as they are.` | `Recent connections are from a newer version.` |
| `recent.ts` malformed | `Your recent connections could not be read, so they are left as they are.` | `Recent connections cannot be read.` |
| `recent.ts` too large | `Your recent connections are too large to add to.` | `Recent connections are too large to save.` |
| `store.ts` unread | `Your saved organization could not be read just now.` | `Saved data cannot be read. Try again.` |
| `store.ts` reading | `Your saved organization is still being read. Try again in a moment.` | `Saved data is being read. Try again.` |
| `store.ts` unsaved | `The change could not be saved. Try again.` | `Not saved. Try again.` |
| `store.ts` busy | `Your saved organization changed in another window while this was being saved. Try again.` | `Changed in another window. Try again.` |
| `store.ts` changed (Reset) | `The saved data changed in another window, so nothing was reset. Open Reset again to see it as it is now.` | `Changed in another window. Open Reset again.` |
| `IdentitySheet.tsx` half save | `The name was saved, but not the tags and note. {sentence}` | `Name saved. Tags and note not saved. {sentence}` |

`ConfirmDialog.message` and `EmptyState.hint` stay `""` (required by the kit): unchanged.
