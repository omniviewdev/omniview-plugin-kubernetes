import {
  DataView,
  PageHeader,
  SearchField,
  SegmentedControl,
  ValuePicker,
  WorkspaceToolbar,
  type CardGridContent,
  type CollectionFooterProps,
  type DataViewApplied,
  type DataViewState,
  type PageHeaderMenuItem,
  type QuickFiltersProps,
  type SegmentedOption,
  type ValuePickerOption,
} from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { allColumns, connectionCard, type ChoosableColumn } from './collection';
import { FAILED_WORDS } from './entry';
import { facetOptions, groupsOf, statedForMost, type FacetKey } from './facets';
import { settingsAction, settingsCommands, useConnectionActions, useRefresh } from './hooks';
import { narrowed, rowsOf, scopeCounts, type ConnectionRow, type Scope } from './model';
import { ENVIRONMENTS } from './organization/environments';
import { DeleteFolderDialog, FolderDialog } from './organization/FolderDialogs';
import { useFolders, type Folder } from './organization/folders';
import { FolderSheet } from './organization/FolderSheet';
import { useIdentities } from './organization/identities';
import { IdentitySheet } from './organization/IdentitySheet';
import { useRecent } from './organization/recent';
import { FIELDS } from './organization/rules';
import { useOrganization } from './organization/store';
import { layoutOf, useLayout } from './organization/table';
import { ViewDialog, type ViewAsk } from './organization/ViewDialogs';
import { useViews } from './organization/views';
import { AnswerNotice, OrganizationNotice } from './parts';
import { BY_NAME, paramsOf, placeOf, scopeOf, type Presentation } from './place';
import { queryOf, without } from './query';

// The page of all the connections (the mock's `renderConnections`, k8s-connections.js): a data view that owns its page, with the header and its Refresh, the strip of quick filters (All, Connected, Needs attention and, once the person has any, Pinned and Recent),
// a search, the facets (the platform and, where most connections state one, the region), the choice between the table and the cards, the filters in force as removable chips, the connections in either, and the footer that counts them. The connections are the
// window's (`context.connections`), narrowed here by what the person asks for. The state filter, the folder, the facets, the search, the table or the cards and the order are the page's place, which its route says (`place.ts`): the sidebar's entries open the page at one, a reload is
// at the one it was, and the page changes it itself with `context.setParams`: the strip pushes an entry in the tab's history (Back returns to the filter it left) and a facet, the search, the switch and the order replace the page's own, so a choice among the
// values of a facet is not a step back. A saved view is a name for a place: the page tied to one (`view`) says so, and says it is modified once the place is not the view's, which changes nothing that is stored (`organization/views.ts`). A picker that is open stays across a change of the place.
//
// What the mock has and this has not: the grouping of the cards by environment (they stay grouped by platform) and the Debug presentation. The environment the person chose (`organization/environments.ts`) is a facet of its own beside the platform and the region, and is said in the second line of a row and of a card. The person's pins (`organization/`) are drawn beside the name and lead only on the home page, and so do the
// connections opened lately after them (`organization/recent.ts`): this page's default order is the mock's, by name. The table's columns are the mock's (`collection.tsx`): four start shown, and the Columns picker at the end of the toolbar (the kit's multi-select picker, for the mock's chooser: it has no
// order, no widths and no pin) shows or hides the others, in `table.v1` (`organization/table.ts`); a saved view does not hold them. The tags and the note the person wrote of a connection (`organization/identities.ts`) are found by the search, which says why a row is there; the tags are also a column.

const rowKey = (row: ConnectionRow): string => row.key;

/** The columns of a table whose saved layout is not read yet: none. The data view draws a table's header while its rows load, and the layout decides which columns that is, so the header is drawn once it is read and is never the defaults that the person's choice then changes. */
const UNREAD: readonly ChoosableColumn[] = [];

const PRESENTATIONS: ReadonlyArray<SegmentedOption<Presentation>> = [
  { value: 'table', label: 'Table', icon: 'table' },
  { value: 'cards', label: 'Cards', icon: 'layout-grid' },
];

const countText = (count: number): string => `${count.toLocaleString('en-US')} ${count === 1 ? 'connection' : 'connections'}`;

/** A facet's options for the picker: each value with how many connections have it. */
const optionsOf = (rows: readonly ConnectionRow[], key: FacetKey): readonly ValuePickerOption[] =>
  facetOptions(rows, key).map(({ value, count }) => ({ value, label: value, description: countText(count) }));

type FacetProps = {
  readonly label: string;
  readonly all: string;
  readonly empty: string;
  readonly options: readonly ValuePickerOption[];
  readonly values: readonly string[];
  readonly onChange: (values: readonly string[]) => void;
};

/** One facet of the toolbar (the mock's inline pickers of platform and environment): its name for no narrowing, the values the connections have, and what it says while none has a value. */
function Facet({ label, all, empty, options, values, onChange }: FacetProps) {
  return <ValuePicker label={label} allOption={all} options={options} value={values} onValueChange={onChange} disabledReason={options.length === 0 ? empty : undefined} />;
}

export function ConnectionsList({ context }: { readonly context: CustomPageContextV1 }) {
  const { connections, plugin, route, setParams, settings } = context;
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  const organization = useOrganization(plugin);
  const identities = useIdentities(plugin);
  const opened = useRecent(plugin);
  const pins = organization?.pins;
  const details = identities?.known;
  const filing = useFolders(plugin);
  const rows = useMemo(() => rowsOf(view.connections, pins, opened, details, filing?.folders), [view.connections, pins, opened, details, filing?.folders]);
  const routed = useMemo(() => placeOf(route.params), [route.params]);
  // The search is typed into a draft of the page's own and written to the route as it goes (it replaces the tab's entry, so Back never steps back a letter). The route is read back only when something else moved it (Back, a view applied, Clear filters): never for a call the window ignored, nor for the echo of what was written.
  const routedQuery = routed.query ?? '';
  const [draft, setDraft] = useState(routedQuery);
  const [seen, setSeen] = useState(routedQuery);
  if (seen !== routedQuery) {
    setSeen(routedQuery);
    setDraft(routedQuery);
  }

  const place = useMemo(() => ({ ...routed, query: draft }), [routed, draft]);
  const { menu, open, answer, dismiss, tell, editing, stopEditing, overflow, dialog, stopDialog } = useConnectionActions(context, rows, organization, identities, filing);
  const layout = useLayout(plugin);
  const { refreshing, refresh } = useRefresh(connections);
  // The commands of the folder the route names, once it is read: its sheet and the question before it is deleted. What is asked keeps the folder as it was, so that a change made elsewhere does not close it.
  const [asked, setAsked] = useState<{ readonly kind: 'edit' | 'delete'; readonly folder: Folder }>();
  const folder = filing?.folders.find((candidate) => candidate.id === place.folder);
  const own: readonly PageHeaderMenuItem[] = folder === undefined ? [] : [
    { id: 'folder-edit', label: 'Edit folder…', icon: 'pencil', disabled: view.loaded && (!view.failed || rows.length > 0) ? undefined : 'Connections not listed', onSelect: () => { setAsked({ kind: 'edit', folder }); } },
    { id: 'folder-delete', label: 'Delete folder…', icon: 'trash', destructive: true, onSelect: () => { setAsked({ kind: 'delete', folder }); } },
  ];
  // The saved view the route names, once it is read, and whether the page is still at what it holds. What is asked keeps the view as it was, so that a change made elsewhere does not close it.
  const saved = useViews(plugin);
  const tied = saved?.views.find((candidate) => candidate.id === place.view);
  const held = paramsOf({ ...place, view: undefined });
  const modified = tied !== undefined && JSON.stringify(paramsOf(placeOf(tied.params))) !== JSON.stringify(held);
  const [naming, setNaming] = useState<ViewAsk>();
  const tiedItems: readonly PageHeaderMenuItem[] = tied === undefined ? [] : [
    { id: 'view-rename', label: 'Rename view…', icon: 'pencil', onSelect: () => { setNaming({ kind: 'rename', view: tied }); } },
    { id: 'view-replace', label: 'Replace with current view…', icon: 'repeat', onSelect: () => { setNaming({ kind: 'replace', view: tied, params: held }); } },
    { id: 'view-delete', label: 'Delete view…', icon: 'trash', destructive: true, onSelect: () => { setNaming({ kind: 'delete', view: tied }); } },
  ];
  const savedItems: readonly PageHeaderMenuItem[] = saved === undefined ? [] : [
    { id: 'view-save', label: 'Save view…', icon: 'bookmark', disabled: saved.sentence, onSelect: () => { setNaming({ kind: 'save', params: held }); } },
    ...tiedItems,
    ...(saved.unreadable === 0 ? [] : [{ id: 'views-unavailable', label: `${String(saved.unreadable)} unavailable ${saved.unreadable === 1 ? 'view' : 'views'}`, disabled: 'Could not be read', onSelect: () => undefined }]),
  ];
  const { query = '', presentation = 'table', sort = BY_NAME } = place;
  // A folder that is not among the folders that were read narrows nothing (its chip stays, so that it can be taken off): the rest of the place applies, as the mock falls back to All. Until they are read the page is loading.
  const missing = place.folder !== undefined && folder === undefined && filing?.loading !== true;
  const terms = useMemo(() => queryOf(query), [query]);
  const { rows: shown, unknown } = useMemo(() => narrowed(rows, missing ? { ...place, folder: undefined } : place, terms), [rows, place, missing, terms]);
  // What the person chose of the columns: the table draws what they show, and the picker offers every one they may choose. A change they could not save is told as a verb that did not work is.
  const catalog = useMemo(() => allColumns({ plugin, menu, open, folders: filing?.folders }), [plugin, menu, open, filing?.folders]);
  const { offered, shown: chosen, columns, custom } = useMemo(() => layoutOf(catalog, layout.hidden, sort.column), [catalog, layout.hidden, sort.column]);
  const columnOptions = useMemo(() => offered.map(({ id, header }) => ({ value: id, label: header, disabledReason: id === sort.column ? 'Sorted' : undefined })), [offered, sort.column]);
  const told = (sentence: string | undefined): void => {
    if (sentence !== undefined) {
      tell({ tone: 'error', title: "Couldn't change the columns.", text: sentence });
    }
  };
  const columnItems: readonly PageHeaderMenuItem[] = custom ? [{ id: 'columns-reset', label: 'Reset table layout', icon: 'rotate-ccw', onSelect: () => { void layout.reset(offered.map(({ id }) => id)).then(told); } }] : [];
  const renderCard = useMemo(() => connectionCard({ plugin, menu, open }), [plugin, menu, open]);
  const counts = scopeCounts(rows);
  const platforms = useMemo(() => optionsOf(rows, 'platform'), [rows]);
  const regions = useMemo(() => optionsOf(rows, 'region'), [rows]);
  // The environment's facet lists the choices that some connection has, in the order of the choices and by their labels: an id this build does not know is no choice to make.
  const environments = useMemo(() => ENVIRONMENTS.flatMap(({ id, label }) => { const count = rows.filter((row) => row.environment === id).length; return count === 0 ? [] : [{ value: id, label, description: countText(count) }]; }), [rows]);
  // The region is a facet only where most connections state one; a region that is chosen stays, so that what narrows the list can always be seen and taken off.
  const regional = place.region.length > 0 || statedForMost(rows, 'region');
  const groups = useMemo(() => (presentation === 'cards' ? groupsOf(shown) : undefined), [presentation, shown]);

  const state: DataViewState = !view.loaded || layout.loading || (place.folder !== undefined && filing?.loading === true)
    ? { kind: 'loading' }
    : view.failed && rows.length === 0
      ? { kind: 'error', message: FAILED_WORDS, onRetry: refresh }
      : rows.length === 0
        ? { kind: 'empty', action: settingsAction(settings) }
        : shown.length === 0
          ? { kind: 'no-match' }
          : { kind: 'ready' };

  // Pinned and Recent are filters of the person's own: the strip has each only while it holds a connection (the mock's), or while it is the page's place, so that what narrows the list can always be seen and taken off.
  const personal = (scope: Scope, label: string): QuickFiltersProps['filters'] => (counts[scope] > 0 || place.scope === scope ? [{ id: scope, label, count: view.loaded ? counts[scope] : undefined }] : []);
  const quickFilters: QuickFiltersProps = {
    label: 'Connection state',
    total: view.loaded ? rows.length : undefined,
    selected: place.scope,
    narrowed: place.folder !== undefined,
    onSelect: (id) => {
      setParams(paramsOf({ ...place, scope: scopeOf(id), folder: undefined }), { history: 'push' });
    },
    filters: [
      { id: 'connected', label: 'Connected', count: view.loaded ? counts.connected : undefined, tone: 'success' },
      { id: 'attention', label: 'Needs attention', count: view.loaded ? counts.attention : undefined, tone: 'warning' },
      ...personal('pinned', 'Pinned'),
      ...personal('recent', 'Recent'),
    ],
  };
  // What a search could not settle is said beside the count, so that it is never silently wrong: a fact that is not known leaves a connection out, and the page says how many; a name before a colon that no rule reads is searched as text, and the page says which.
  const notes = [
    refreshing ? 'Refreshing…' : view.failed && rows.length > 0 ? 'The last refresh failed' : undefined,
    unknown === 0 ? undefined : `${unknown.toLocaleString('en-US')} not known`,
    terms.unknownFields.length === 0 ? undefined : `${terms.unknownFields.join(', ')}: searched as text`,
  ].filter((note) => note !== undefined);
  const footer: CollectionFooterProps = {
    shown: shown.length,
    total: view.loaded ? { kind: 'exact', value: rows.length } : { kind: 'unknown' },
    noun: 'connection',
    plural: 'connections',
    status: notes.length === 0 ? undefined : { text: notes.join(' · '), busy: refreshing || undefined },
  };
  // The filters in force, each a chip that takes off only itself, by the route as the control that set it does (the folder is a step of the history, the values of a facet and the search are not); the search is a chip for each of its tokens (`query.ts`) and one for the rest of its text, and a chip takes only its own terms out of the text. Clear filters takes them all off and leaves the strip's state. The first is the saved view the page is tied to: taking it off unties the page and changes nothing it shows.
  const valueChips = (facet: 'platform' | 'region' | 'environment', name: string) =>
    place[facet].map((value) => ({ id: `${facet}:${value}`, label: `${name}: ${value}`, onRemove: () => { setParams(paramsOf({ ...place, [facet]: place[facet].filter((other) => other !== value) })); } }));
  const applied: DataViewApplied = {
    items: [
      ...(place.view === undefined || saved === undefined ? [] : [{ id: 'view', label: saved.loading ? 'View' : `View: ${tied?.name ?? 'Missing view'}${modified ? ' (modified)' : ''}`, onRemove: () => { setParams(paramsOf({ ...place, view: undefined })); } }]),
      ...(place.folder === undefined ? [] : [{ id: 'folder', label: filing?.loading === true ? 'Folder' : `Folder: ${folder?.name ?? 'Missing folder'}`, onRemove: () => { setParams(paramsOf({ ...place, folder: undefined }), { history: 'push' }); } }]),
      ...(terms.free.length === 0 ? [] : [{ id: 'search', label: `Search: ${terms.free.map(({ start, end }) => query.slice(start, end)).join(' ')}`, onRemove: () => { setParams(paramsOf({ ...place, query: without(query, terms.free) })); } }]),
      ...terms.tokens.map((token, at) => {
        const { field, op, value } = token.rule;
        const name = FIELDS[field].label;
        return { id: `token:${String(at)}`, label: `${op.startsWith('not-') ? `Not ${name.toLowerCase()}` : name}: ${value}`, onRemove: () => { setParams(paramsOf({ ...place, query: without(query, [token]) })); } };
      }),
      ...valueChips('platform', 'Platform'),
      ...valueChips('environment', 'Environment'),
      ...valueChips('region', 'Region'),
    ],
    onClear: () => {
      setParams(paramsOf({ ...place, query: '', folder: undefined, platform: [], region: [], environment: [], view: undefined }), { history: 'push' });
    },
  };
  const frame = {
    label: 'Connections',
    header: (
      <>
        <PageHeader title="Connections" commands={{ ...settingsCommands(settings), utility: { id: 'refresh', label: 'Refresh connections', icon: 'refresh', busy: refreshing, onSelect: refresh }, menu: [...(overflow ?? []), ...own, ...savedItems, ...columnItems] }} />
        {answer === undefined ? null : <AnswerNotice answer={answer} onDismiss={dismiss} />}
        {organization?.sentence === undefined ? null : <OrganizationNotice sentence={organization.sentence} />}
        {filing?.sentence === undefined ? null : <OrganizationNotice sentence={filing.sentence} />}
        {identities?.sentence === undefined ? null : <OrganizationNotice sentence={identities.sentence} />}
        {saved?.sentence === undefined ? null : <OrganizationNotice sentence={saved.sentence} />}
        {layout.sentence === undefined ? null : <OrganizationNotice sentence={layout.sentence} />}
      </>
    ),
    quickFilters,
    toolbar: (
      <WorkspaceToolbar
        label="Search, filter and view connections"
        end={
          <>
            <SegmentedControl<Presentation> label="Connection presentation" options={PRESENTATIONS} value={presentation} onValueChange={(next) => { setParams(paramsOf({ ...place, presentation: next })); }} />
            {presentation === 'table' ? (
              <ValuePicker
                label="Columns"
                data-ov-tip="Columns"
                options={columnOptions}
                value={chosen}
                disabledReason={layout.sentence}
                onValueChange={(next) => {
                  const id = next.find((entry) => !chosen.includes(entry)) ?? chosen.find((entry) => !next.includes(entry));
                  if (id !== undefined) {
                    void layout.choose(id, !next.includes(id)).then(told);
                  }
                }}
              />
            ) : null}
          </>
        }
      >
        <SearchField label="Search connections" placeholder="Search, or platform:eks -tag:prod" value={draft} onValueChange={(next) => { setDraft(next); setParams(paramsOf({ ...place, query: next })); }} />
        <Facet
          label="Platform"
          all="All platforms"
          empty="No platforms"
          options={platforms}
          values={place.platform}
          onChange={(platform) => {
            setParams(paramsOf({ ...place, platform }));
          }}
        />
        <Facet
          label="Environment"
          all="All environments"
          empty="No environments"
          options={environments}
          values={place.environment}
          onChange={(environment) => {
            setParams(paramsOf({ ...place, environment }));
          }}
        />
        {regional ? (
          <Facet
            label="Region"
            all="All regions"
            empty="No regions"
            options={regions}
            values={place.region}
            onChange={(region) => {
              setParams(paramsOf({ ...place, region }));
            }}
          />
        ) : null}
      </WorkspaceToolbar>
    ),
    applied,
    footer,
    state,
  };

  const cards: CardGridContent<ConnectionRow> =
    groups === undefined
      ? { items: shown, getKey: rowKey, renderCard }
      : { groups: groups.map(({ id, title, rows: members }) => ({ id, title, meta: countText(members.length), items: members })), getKey: rowKey, renderCard };

  return (
    <>
      {presentation === 'table' ? (
        <DataView<ConnectionRow> {...frame} table={{ rows: shown, getRowKey: rowKey, columns: layout.loading ? UNREAD : columns, lines: 2, sort, onSortChange: (next) => { setParams(paramsOf({ ...place, sort: next })); }, rowMenu: menu }} />
      ) : (
        <DataView<ConnectionRow> {...frame} cards={cards} />
      )}
      {editing === undefined ? null : <IdentitySheet target={editing} identities={identities} onClose={stopEditing} />}
      {dialog === undefined || filing === undefined ? null : <FolderDialog folders={filing} dialog={dialog} onClose={stopDialog} />}
      {asked === undefined || filing === undefined ? null : asked.kind === 'edit' ? (
        <FolderSheet folder={asked.folder} folders={filing} rows={rows} onClose={() => { setAsked(undefined); }} />
      ) : (
        <DeleteFolderDialog folders={filing} folder={asked.folder} onClose={() => { setAsked(undefined); }} onLeave={() => { setParams(paramsOf({ ...place, folder: undefined })); }} />
      )}
      {naming === undefined || saved === undefined ? null : (
        <ViewDialog views={saved} ask={naming} onLeave={() => { setParams(paramsOf({ ...place, view: undefined })); }} onClose={(id) => { setNaming(undefined); if (id !== undefined) { setParams(paramsOf({ ...place, view: id })); } }} />
      )}
    </>
  );
}
