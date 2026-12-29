import {
  DataView,
  FilterList,
  ListFilterInspector,
  PageHeader,
  SearchField,
  SegmentedControl,
  Text,
  resolveColumns,
  type CardGridContent,
  type CollectionFooterProps,
  type DataTableColumn,
  type DataViewApplied,
  type DataViewState,
  type PageHeaderMenuItem,
  type SegmentedOption,
} from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { useColumnLayout } from '../columnLayout';
import { ColumnsCommand } from '../ColumnsCommand';

import { allColumns, connectionCard } from './collection';
import { CONNECTIONS_PAGE, FAILED_WORDS } from './entry';
import { facetOptions, groupsOf, statedForMost } from './facets';
import { settingsAction, settingsCommands, useConnectionActions, useRefresh } from './hooks';
import styles from './landing.module.css';
import { narrowed, rowsOf, SCOPES, scopeCounts, type ConnectionRow, type Scope } from './model';
import { ENVIRONMENTS } from './organization/environments';
import { DeleteFolderDialog, FolderDialog } from './organization/FolderDialogs';
import { useFolders, type Folder } from './organization/folders';
import { FolderSheet } from './organization/FolderSheet';
import { useIdentities } from './organization/identities';
import { IdentitySheet } from './organization/IdentitySheet';
import { useRecent } from './organization/recent';
import { FIELDS } from './organization/rules';
import { useOrganization } from './organization/store';
import { ViewDialog, type ViewAsk } from './organization/ViewDialogs';
import { useViews } from './organization/views';
import { AnswerNotice, OrganizationNotice } from './parts';
import { BY_NAME, paramsOf, placeOf, type Place, type Presentation } from './place';
import { queryOf, without } from './query';

// The page of all the connections (the mock's `renderConnections`, k8s-connections.js): a data view that owns its page, with the header and its Refresh, the filter bar of the resource lists (a search, Filter and its docked panel, the filters in force in the lane), the choice between the table and the cards,
// the folder, the saved view and the search's tokens in force as removable chips, the connections in either, and the footer that counts them. The filters are State (Connected, Needs attention and, once the person has any, Pinned and Recent), the platform, the environment and, where most connections state one, the region. The connections are the
// window's (`context.connections`), narrowed here by what the person asks for. The filters, the folder, the search, the table or the cards and the order are the page's place, which its route says (`place.ts`): the sidebar's entries open the page at one, a reload is
// at the one it was, and the page changes it itself with `context.setParams`: the State filter pushes an entry in the tab's history (Back returns to what it left) and another filter, the search, the switch and the order replace the page's own, so a choice among the
// values of one is not a step back. A saved view is a name for a place: the page tied to one (`view`) says so, and says it is modified once the place is not the view's, which changes nothing that is stored (`organization/views.ts`). The panel stays open across a change of the place.
//
// What the mock has and this has not: the grouping of the cards by environment (they stay grouped by platform) and the Debug presentation. The environment the person chose (`organization/environments.ts`) is a filter of its own beside the platform and the region, and is said in the second line of a row and of a card. The person's pins (`organization/`) are drawn beside the name and lead only on the home page, and so do the
// connections opened lately after them (`organization/recent.ts`): this page's default order is the mock's, by name. The table's columns are the mock's (`collection.tsx`): four start shown, and the kit's Columns chooser at the end of the toolbar shows, hides and orders every one, and the
// widths are dragged; the host keeps what the person chose with the choices of every other table (`context.columns`, filed under this page's scope), and what the previous picker kept of these columns is not read (see `MIGRATING.md`); a saved view does not hold them. The tags and the note the person wrote of a connection (`organization/identities.ts`) are found by the search, which says why a row is there; the tags are also a column.

const rowKey = (row: ConnectionRow): string => row.key;

/** The columns of a table whose saved layout is not read yet: none. The data view draws a table's header while its rows load, and the layout decides which columns that is, so the header is drawn once it is read and is never the defaults that the person's choice then changes. */
const UNREAD: readonly DataTableColumn<ConnectionRow>[] = [];

/** The scope the host files the choices of this page's one table under: a table of no type of resource is filed under its page. */
const SCOPE = `page:${CONNECTIONS_PAGE}`;

const PRESENTATIONS: ReadonlyArray<SegmentedOption<Presentation>> = [
  { value: 'table', label: 'Table', icon: 'table' },
  { value: 'cards', label: 'Cards', icon: 'layout-grid' },
];

const countText = (count: number): string => `${count.toLocaleString('en-US')} ${count === 1 ? 'connection' : 'connections'}`;

const STATE_WORDS: Readonly<Record<Scope, string>> = { connected: 'Connected', attention: 'Needs attention', pinned: 'Pinned', recent: 'Recent' };

type FilterKey = 'state' | 'platform' | 'environment' | 'region';

/** The filters that start pinned at the top of the panel. */
const PINNED: readonly string[] = ['state', 'platform', 'environment', 'region'];

/** One filter of the bar: the values the connections have, what is chosen, what choosing changes in the place, and how many of some rows have a value. */
type Filter = {
  readonly id: FilterKey;
  readonly label: string;
  readonly empty: string;
  readonly chosen: readonly string[];
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly with: (values: readonly string[]) => Partial<Place>;
  readonly count: (rows: readonly ConnectionRow[]) => (value: string) => number;
};

/** The values some connections have of a fact, and the chosen ones that none has, so that what narrows the list can always be seen and taken off. */
const factOptions = (rows: readonly ConnectionRow[], key: 'platform' | 'region', chosen: readonly string[]): Filter['options'] =>
  [...new Set([...facetOptions(rows, key).map(({ value }) => value), ...chosen])].map((value) => ({ value, label: value }));

const countBy = (of: (row: ConnectionRow) => string | undefined): Filter['count'] => (rows) => (value) => rows.filter((row) => of(row) === value).length;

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
  const { menu, open, answer, dismiss, editing, stopEditing, overflow, dialog, stopDialog } = useConnectionActions(context, rows, organization, identities, filing);
  const choice = useColumnLayout(context.columns, SCOPE);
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
  const { query = '', presentation = 'table', sort: chosen = BY_NAME } = place;
  // A folder that is not among the folders that were read narrows nothing (its chip stays, so that it can be taken off): the rest of the place applies, as the mock falls back to All. Until they are read the page is loading.
  const missing = place.folder !== undefined && folder === undefined && filing?.loading !== true;
  const terms = useMemo(() => queryOf(query), [query]);
  const { rows: shown, unknown } = useMemo(() => narrowed(rows, missing ? { ...place, folder: undefined } : place, terms), [rows, place, missing, terms]);
  // Every column is declared and the person's choice, which the host keeps, says which are drawn and in what order. The sort in force is the route's while its column is drawn: a hidden column cannot be what the rows are in the order of, and the route keeps the person's choice for when it is shown again, as the host's lists do.
  const columns = useMemo(() => allColumns({ plugin, menu, open, folders: filing?.folders }), [plugin, menu, open, filing?.folders]);
  const drawn = useMemo(() => resolveColumns(columns, choice.layout), [columns, choice.layout]);
  const sort = drawn.some((column) => column.id === chosen.column) ? chosen : BY_NAME;
  const renderCard = useMemo(() => connectionCard({ plugin, menu, open }), [plugin, menu, open]);
  const totals = scopeCounts(rows);
  const [pinned, setPinned] = useState(PINNED);
  const [filtering, setFiltering] = useState(false);
  const [dock, setDock] = useState<HTMLElement | null>(null);
  // The region is a filter only where most connections state one; a region that is chosen stays, so that what narrows the list can always be seen and taken off.
  const regional = place.region.length > 0 || statedForMost(rows, 'region');
  const groups = useMemo(() => (presentation === 'cards' ? groupsOf(shown) : undefined), [presentation, shown]);

  const state: DataViewState = !view.loaded || choice.waiting || (place.folder !== undefined && filing?.loading === true)
    ? { kind: 'loading' }
    : view.failed && rows.length === 0
      ? { kind: 'error', message: FAILED_WORDS, onRetry: refresh }
      : rows.length === 0
        ? { kind: 'empty', action: settingsAction(settings) }
        : shown.length === 0
          ? { kind: 'no-match' }
          : { kind: 'ready' };

  // Pinned and Recent are values of the person's own: the State filter has each only while it holds a connection (the mock's), or while it is chosen.
  const filters: readonly Filter[] = [
    {
      id: 'state',
      label: 'State',
      empty: 'No states',
      chosen: place.states,
      options: SCOPES.filter((scope) => scope === 'connected' || scope === 'attention' || totals[scope] > 0 || place.states.includes(scope)).map((value) => ({ value, label: STATE_WORDS[value] })),
      with: (values) => ({ states: SCOPES.filter((scope) => values.includes(scope)) }),
      count: (of) => { const counted = scopeCounts(of); return (value) => counted[value as Scope]; },
    },
    { id: 'platform', label: 'Platform', empty: 'No platforms', chosen: place.platform, options: factOptions(rows, 'platform', place.platform), with: (platform) => ({ platform }), count: countBy((row) => row.platform) },
    {
      id: 'environment',
      label: 'Environment',
      empty: 'No environments',
      chosen: place.environment,
      // The choices that some connection has, in the order of the choices and by their labels: an id this build does not know is no choice to make.
      options: ENVIRONMENTS.filter(({ id }) => place.environment.includes(id) || rows.some((row) => row.environment === id)).map(({ id, label }) => ({ value: id, label })),
      with: (environment) => ({ environment }),
      count: countBy((row) => row.environment),
    },
    ...(regional ? [{ id: 'region', label: 'Region', empty: 'No regions', chosen: place.region, options: factOptions(rows, 'region', place.region), with: (region: readonly string[]) => ({ region }), count: countBy((row) => row.region) } satisfies Filter] : []),
  ];
  // A change of the State filter is a step of the history, as the sidebar's entries of the same states are; the others replace.
  const choose = (filter: Filter, values: readonly string[]) => {
    const next = paramsOf({ ...place, ...filter.with(values) });
    if (filter.id === 'state') {
      setParams(next, { history: 'push' });
    } else {
      setParams(next);
    }
  };
  const clear = () => {
    setDraft('');
    setParams(paramsOf({ ...place, query: '', folder: undefined, states: [], platform: [], region: [], environment: [], view: undefined }), { history: 'push' });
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
  // What is in force and is no filter of the bar, each a chip that takes off only itself, by the route as what set it does (the folder is a step of the history, the search is not); the search is a chip for each of its tokens (`query.ts`) and one for the rest of its text, and a chip takes only its own terms out of the text. Clear filters takes everything off, the filters of the bar too. The first is the saved view the page is tied to: taking it off unties the page and changes nothing it shows.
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
    ],
    onClear: clear,
  };
  const frame = {
    label: 'Connections',
    header: (
      <>
        <PageHeader title="Connections" commands={{ ...settingsCommands(settings), utility: { id: 'refresh', label: 'Refresh connections', icon: 'refresh', busy: refreshing, onSelect: refresh }, menu: [...(overflow ?? []), ...own, ...savedItems] }} />
        {answer === undefined ? null : <AnswerNotice answer={answer} onDismiss={dismiss} />}
        {organization?.sentence === undefined ? null : <OrganizationNotice sentence={organization.sentence} />}
        {filing?.sentence === undefined ? null : <OrganizationNotice sentence={filing.sentence} />}
        {identities?.sentence === undefined ? null : <OrganizationNotice sentence={identities.sentence} />}
        {saved?.sentence === undefined ? null : <OrganizationNotice sentence={saved.sentence} />}
      </>
    ),
    toolbarLayout: 'compact' as const,
    toolbar: (
      <ListFilterInspector
        label="Filter connections"
        container={dock}
        open={filtering}
        onOpen={() => { setFiltering(true); }}
        onClose={() => { setFiltering(false); }}
        search={<SearchField label="Search connections" placeholder="Search, or platform:eks" value={draft} onValueChange={(next) => { setDraft(next); setParams(paramsOf({ ...place, query: next })); }} />}
        fields={filters.map(({ id, label, chosen, options }) => ({ id, label, ...(chosen.length === 0 ? {} : { readSelection: () => ({ rules: [{ op: 'anyOf' as const, values: chosen.map((value) => ({ label: options.find((option) => option.value === value)?.label ?? value })) }] }) }) }))}
        pinned={pinned}
        onPinnedChange={setPinned}
        onRemoveField={(key) => { const filter = filters.find(({ id }) => id === key); if (filter !== undefined) { choose(filter, []); } }}
        onClear={clear}
        onClearFields={() => { setParams(paramsOf(filters.reduce((next, filter) => ({ ...next, ...filter.with([]) }), place))); }}
        renderEditor={(key) => {
          const filter = filters.find(({ id }) => id === key);
          if (filter === undefined) {
            return null;
          }

          const { id, label, empty, options, chosen } = filter;
          if (options.length === 0) {
            return <Text tone="muted">{empty}</Text>;
          }

          // Each value says how many connections the search and the other filters leave that have it.
          const count = filter.count(narrowed(rows, { ...place, folder: missing ? undefined : place.folder, ...filter.with([]) }, terms).rows);
          return (
            <FilterList
              label={label}
              onChange={(_, value, checked) => { choose(filter, checked ? [...chosen, value] : chosen.filter((other) => other !== value)); }}
              groups={[{ id, label: 'Is any of', items: options.map(({ value, label: word }) => ({ id: value, label: word, count: view.loaded ? count(value) : undefined, checked: chosen.includes(value) })) }]}
            />
          );
        }}
        summary={view.loaded && shown.length !== rows.length ? `${shown.length.toLocaleString('en-US')} of ${countText(rows.length)}` : undefined}
        end={
          <>
            <SegmentedControl<Presentation> label="Connection presentation" options={PRESENTATIONS} value={presentation} onValueChange={(next) => { setParams(paramsOf({ ...place, presentation: next })); }} />
            {presentation === 'table' && choice.kept ? <ColumnsCommand columns={columns} choice={choice} /> : null}
          </>
        }
      />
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
    <div className={styles.page}>
      <div className={styles.docked}>
        <div className={styles.list}>
          {presentation === 'table' ? (
            <DataView<ConnectionRow> {...frame} table={{ rows: shown, getRowKey: rowKey, columns: choice.waiting ? UNREAD : columns, layout: choice.layout, onLayoutChange: choice.onLayoutChange, lines: 2, sort, onSortChange: (next) => { setParams(paramsOf({ ...place, sort: next })); }, rowMenu: menu }} />
          ) : (
            <DataView<ConnectionRow> {...frame} cards={cards} />
          )}
        </div>
        <aside ref={setDock} aria-label="Filters" className={styles.dock} hidden={!filtering} />
      </div>
      {editing === undefined || identities === undefined ? null : <IdentitySheet target={editing} identities={identities} onClose={stopEditing} />}
      {dialog === undefined || filing === undefined ? null : <FolderDialog folders={filing} dialog={dialog} onClose={stopDialog} />}
      {asked === undefined || filing === undefined ? null : asked.kind === 'edit' ? (
        <FolderSheet folder={asked.folder} folders={filing} rows={rows} onClose={() => { setAsked(undefined); }} />
      ) : (
        <DeleteFolderDialog folders={filing} folder={asked.folder} onClose={() => { setAsked(undefined); }} onLeave={() => { setParams(paramsOf({ ...place, folder: undefined })); }} />
      )}
      {naming === undefined || saved === undefined ? null : (
        <ViewDialog views={saved} ask={naming} onLeave={() => { setParams(paramsOf({ ...place, view: undefined })); }} onClose={(id) => { setNaming(undefined); if (id !== undefined) { setParams(paramsOf({ ...place, view: id })); } }} />
      )}
    </div>
  );
}
