import { Button, ColumnChooser, IdentityCell, Link, MissingValue, PageHeader, ResourceGlyph, SegmentedControl, Stack, Status, Text, tip, useMenu, WorkspaceToolbar, type DataTableColumn, type DataTableLayout } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import { CHARTS_PAGE } from '../charts/model';
import { ALL_RELEASES_PAGE, RELEASE_VISUAL } from '../releases';
import { Collection, Totals, type Facet } from '../views/collection';
import { conditionOf } from '../views/conditions';
import { healthFaceOf, healthOf, type Params } from '../views/facts';
import { countReleases, GOING, isGoing, needsLook, NEEDS_LOOK } from '../views/listing';
import { Age, Word } from '../views/parts';
import styles from '../views/views.module.css';
import { age, amount, face, healthRank, helmRank, plural, standingFace, statusProps, when } from '../views/words';

import type { Fleet } from './clusters';
import { chartPageIn, releaseIn } from './links';
import { emptyOf, factsOf, isWhole, useClusters } from './parts';
import { grouped, groupingIn, groupOf, type FleetRow, type Grouping, type Homes } from './rows';
import { Versions } from './versions';

export type Columns = { readonly value: DataTableLayout | undefined; readonly onChange: (next: DataTableLayout) => void; readonly fixed?: string | undefined } | undefined;
type ListProps = { readonly homes: Homes; readonly plugin: string; readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly params: Params; readonly setParams: (next: Params) => void; readonly layout: Columns };

export const releaseVisual = { type: RELEASE_VISUAL, fallback: 'package' } as const;
export const tile = { type: RELEASE_VISUAL, icon: 'package', tone: 'blue' } as const;
/** The first column: the release, which opens in its own cluster. */
const releaseColumn = (plugin: string): DataTableColumn<FleetRow> => ({
  id: 'name', header: 'Release', fit: 'id', lead: 26, sortKey: row => `${row.name}/${row.namespace}`, text: row => row.name,
  cell: row => <IdentityCell name={row.name} to={releaseIn(plugin, row.cluster, row)} lead={<ResourceGlyph {...releaseVisual} visual={row.visual} size={20} tone="blue" />} />,
});
const agoOf = ({ since, lost }: FleetRow, now: string) => since && (lost ? `Lost contact ${age(since, now)}` : `${age(since, now)} ago`);
export const clusterCell = (row: FleetRow, now: string) => row.since ? <span {...tip(when(row.since, now))}>{row.clusterLabel} <Text tone="muted">· {agoOf(row, now)}</Text></span> : row.clusterLabel;
export const clusterText = (row: FleetRow, now: string) => [row.clusterLabel, agoOf(row, now)].filter(Boolean).join(' · ');
const clusterColumn = (now: string): DataTableColumn<FleetRow> => ({
  id: 'cluster', header: 'Cluster', fit: 'flex', required: true, sortKey: row => row.clusterLabel, text: row => clusterText(row, now), cell: row => clusterCell(row, now),
});
/** A row has no control of its own for a press beside its link: it presses the link. */
export const pressLink = (_: unknown, event: { readonly target: EventTarget }) => { if (event.target instanceof Element) event.target.closest('tr')?.querySelector('a')?.click(); };

function columnsOf(plugin: string, now: string, health: boolean): readonly DataTableColumn<FleetRow>[] {
  const missing = (row: FleetRow, name: string) => <MissingValue name={name} reason={row.unread} />;
  const helm = (row: FleetRow) => { const shown = standingFace(row.status, row.stuck === true); return row.since ? face('stopped', `Was ${row.status}`) : shown; };
  return [
    releaseColumn(plugin), clusterColumn(now),
    { id: 'namespace', header: 'Namespace', fit: 'flex', sortKey: row => row.namespace, text: row => row.namespace, cell: row => row.namespace },
    { id: 'status', header: 'Helm status', fit: 'fixed', width: 148, required: true, sortKind: 'number', sortKey: row => helmRank(row.status), cell: row => <Word face={helm(row)} /> },
    ...(health ? [{ id: 'health', header: 'Health', fit: 'fixed', width: 142, sortKind: 'number', sortKey: row => healthRank(healthOf(row.health)),
      cell: row => row.health.state === 'unknown' ? <MissingValue name="Not read" /> : <Status {...statusProps(healthFaceOf(row.health))}>{healthFaceOf(row.health).label}</Status> } satisfies DataTableColumn<FleetRow>] : []),
    { id: 'chart', header: 'Chart', fit: 'flex', sortKey: row => row.chart, text: row => row.chart ?? '', cell: row => !row.chart ? missing(row, 'No chart') : row.since ? row.chart : <Link to={chartPageIn(plugin, row.cluster, { page: CHARTS_PAGE, params: { q: row.chart } })}>{row.chart}</Link> },
    { id: 'version', header: 'Version', fit: 'fixed', width: 112, sortKey: row => row.version, cell: row => row.version ?? missing(row, 'No version') },
    { id: 'app', header: 'App version', fit: 'fixed', width: 112, sortKey: row => row.app, cell: row => row.app ?? missing(row, 'No app version') },
    { id: 'updated', header: 'Updated', fit: 'fixed', width: 86, sortKind: 'number', sortKey: row => row.time || undefined, cell: row => row.updated ? <Age at={row.updated} now={now} /> : missing(row, 'No update time') },
  ];
}
/** The column of the group stands before the others, and no column is sorted: the groups have an order of their own. */
function groupedColumns(columns: readonly DataTableColumn<FleetRow>[], by: Grouping | undefined): readonly DataTableColumn<FleetRow>[] {
  if (!by) return columns;
  const plain = columns.map(({ sortKey: _, ...column }): DataTableColumn<FleetRow> => column);
  return [...plain.slice(0, 1), ...plain.filter(({ id }) => id === by), ...plain.slice(1).filter(({ id }) => id !== by)];
}

const stored = (read: (row: FleetRow) => string | undefined) => (row: FleetRow) => row.unread ? 'Unknown' : read(row);
const facetsOf = (health: boolean): readonly Facet<FleetRow>[] => [
  { id: 'cluster', label: 'Cluster', read: row => row.clusterLabel },
  { id: 'attention', label: 'Attention', read: row => needsLook(row) ? NEEDS_LOOK : isGoing(row) ? GOING : 'No known issue' },
  { id: 'status', label: 'Helm status', aliases: ['State', 'Phase'], read: row => row.status },
  { id: 'chart', label: 'Chart', read: stored(row => row.chart) },
  ...(health ? [{ id: 'health', label: 'Health', read: (row: FleetRow) => healthOf(row.health).word }] : []),
  { id: 'namespace', label: 'Namespace', read: row => row.namespace },
  { id: 'version', label: 'Chart version', read: stored(row => row.version) },
  { id: 'app', label: 'App version', read: stored(row => row.app) },
];
const pinned = ['cluster', 'attention', 'status', 'chart'];
const keyOf = (row: FleetRow) => row.key, searched = (row: FleetRow) => row.search;

function ReleaseTable({ plugin, fleet, rows, params, setParams, layout, empty }: ListProps & { readonly empty: ReturnType<typeof emptyOf> }) {
  const { now } = fleet, by = groupingIn(params.group), health = rows.some(({ health }) => health.state !== 'unknown' && health.state !== 'absent');
  const ordered = useMemo(() => by ? grouped(rows, by) : rows, [rows, by]);
  const facets = useMemo(() => facetsOf(health), [health]);
  const columns = useMemo(() => groupedColumns(columnsOf(plugin, now, health), by), [plugin, now, health, by]);
  // The table asks each row in sight whether a group begins with it.
  const starts = useMemo(() => {
    const first = new Set<string>();
    if (by) { let last: string | undefined; for (const row of ordered) { const group = groupOf(row, by); if (group !== last) first.add(row.key); last = group; } }
    return first;
  }, [ordered, by]);
  const menu = useMenu(key => {
    const row = rows.find(item => item.key === key);
    if (!row) return null;
    const { chart, clusterLabel } = row;
    return [
      { kind: 'action', id: 'cluster', icon: 'list-filter', label: `Filter by cluster: ${clusterLabel}`, onSelect: () => { setParams({ cluster: conditionOf(clusterLabel) }); } },
      ...(chart ? [{ kind: 'action', id: 'chart', icon: 'list-filter', label: `Filter by chart: ${chart}`, onSelect: () => { setParams({ chart: conditionOf(chart) }); } } as const] : []),
    ];
  });
  const awaited = useMemo(() => rows.reduce((sum, row) => sum + Number(row.awaited === true), 0), [rows]);
  // Another grouping is another order, which begins at its top.
  return <Collection<FleetRow> key={by ?? 'none'} label="All Helm releases" noun="release" plural="releases" searchLabel="Search releases by name, cluster, namespace, chart or message" params={params} setParams={setParams}
    rows={ordered} facets={facets} pinned={pinned} text={searched} yields={['app', 'updated', 'namespace']} empty={empty} complete={isWhole(fleet)}
    status={awaited > 0 ? `${amount(awaited)} loading` : ''}
    table={{ columns, getRowKey: keyOf, rowGlyph: 20, layout: layout?.value, onLayoutChange: layout && !layout.fixed ? layout.onChange : undefined, groupStart: by && (row => starts.has(row.key)), onRowActivate: pressLink, rowMenu: menu, rowsAreImmutable: true }}
    end={<Stack direction="row" align="center" gap={8}>
      {params.sort && !by && <Button variant="ghost" size="compact" onClick={() => { setParams({ sort: undefined }); }}>Attention first</Button>}
      <SegmentedControl label="Group by" value={by ?? 'none'} onValueChange={next => { setParams({ group: next === 'none' ? undefined : next, sort: undefined }); }}
        options={[{ value: 'none', label: 'No groups' }, { value: 'cluster', label: 'Cluster' }, { value: 'chart', label: 'Chart' }, { value: 'namespace', label: 'Namespace' }]} />
      {layout && <ColumnChooser label="Columns" columns={columns} layout={layout.value} onLayoutChange={layout.onChange} disabledReason={layout.fixed} />}
    </Stack>} />;
}

/** Every release of every connected cluster, as a list or as the versions of each chart. */
export function AllReleases(props: ListProps & { readonly children?: ReactNode }) {
  const { fleet, rows, homes, params, setParams, children } = props, control = useClusters(fleet), versions = params.view === 'versions';
  const count = useMemo(() => countReleases(rows), [rows]), empty = emptyOf(fleet, control, 'No Helm releases');
  const where = (conditions: Params) => ({ page: ALL_RELEASES_PAGE, params: Object.fromEntries(Object.entries(conditions).filter((entry): entry is [string, string] => !!entry[1])) });
  return <div className={styles.page}>
    <PageHeader title={versions ? 'Chart versions' : 'All Helm releases'} tile={tile} facts={factsOf(fleet)} />
    <WorkspaceToolbar label="Totals" end={<Stack direction="row" align="center" gap={8}>
      {control.button}
      <SegmentedControl label="View" value={versions ? 'versions' : 'releases'} onValueChange={view => { setParams({ view: view === 'versions' ? view : undefined, sort: undefined }); }}
        options={[{ value: 'releases', label: 'Releases', icon: 'package' }, { value: 'versions', label: 'Chart versions', icon: 'list-ordered' }]} />
    </Stack>}>
      <Totals total={empty.kind === 'loading' && !rows.length ? 'Loading…' : plural(count.total, 'release')} items={versions ? [] : [
        { count: count.missing, label: 'missing', to: where({ health: 'Missing' }) }, { count: count.degraded, label: 'degraded', to: where({ health: 'Degraded' }) }, { count: count.failed, label: 'failed', to: where({ status: 'Failed' }) },
        { count: count.stuck, label: 'stuck', to: where({ attention: conditionOf(NEEDS_LOOK) }) }, { count: count.running, label: 'running', to: where({ attention: conditionOf(GOING) }) }, { count: count.unreadable, label: 'unreadable', to: where({ status: 'Unreadable' }) },
      ]} />
    </WorkspaceToolbar>
    {versions ? <Versions fleet={fleet} rows={rows} homes={homes} params={params} setParams={setParams} empty={empty} /> : <ReleaseTable {...props} empty={empty} />}
    {control.sheet}
    {children}
  </div>;
}
