import { Button, ColumnChooser, IdentityCell, Link, MissingValue, PageHeader, ResourceGlyph, SegmentedControl, Stack, Status, Text, tip, useMenu, WorkspaceToolbar, type DataTableColumn, type DataTableLayout } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { CHARTS_PAGE } from '../charts/model';
import { ALL_RELEASES_PAGE, RELEASE_VISUAL, VERSIONS_PAGE } from '../releases';
import { Collection, Totals, type Facet } from '../views/collection';
import { conditionOf } from '../views/conditions';
import { healthFaceOf, healthOf, type Params } from '../views/facts';
import { countReleases, GOING, isGoing, needsLook, NEEDS_LOOK } from '../views/listing';
import { Age, Named, Word } from '../views/parts';
import styles from '../views/views.module.css';
import { age, amount, face, healthRank, helmRank, standingFace, statusProps, when } from '../views/words';
import { countWord } from '../grasp';

import type { Fleet } from './clusters';
import { releaseIn } from './links';
import { emptyOf, graspOfFleet, factsOf, isWhole, useClusters } from './parts';
import { grouped, groupingIn, groupOf, type FleetRow, type Grouping } from './rows';

export type Columns = { readonly value: DataTableLayout | undefined; readonly onChange: (next: DataTableLayout) => void; readonly fixed?: string | undefined } | undefined;
type ListProps = { readonly plugin: string; readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly params: Params; readonly setParams: (next: Params) => void; readonly layout: Columns };

export const releaseVisual = { type: RELEASE_VISUAL, fallback: 'package' } as const;
export const tile = { type: RELEASE_VISUAL, icon: 'package', tone: 'blue' } as const;
/** The first column: the release, which opens in its own cluster. */
const releaseColumn = (plugin: string): DataTableColumn<FleetRow> => ({
  id: 'name', header: 'Release', fit: 'id', lead: 28, sortKey: row => `${row.name}/${row.namespace}`, text: row => row.name,
  cell: row => <IdentityCell name={row.name} to={releaseIn(plugin, row.cluster, row)} lead={<ResourceGlyph {...releaseVisual} visual={row.visual} size={20} tone="blue" />} />,
});
const agoOf = ({ since, lost }: FleetRow, now: string) => since && (lost ? `Lost contact ${age(since, now)}` : `${age(since, now)} ago`);
export const clusterCell = (row: FleetRow, now: string) => <Named identity={row.tile}>{row.since ? <span {...tip(when(row.since, now))}>{row.clusterLabel} <Text tone="muted">· {agoOf(row, now)}</Text></span> : row.clusterLabel}</Named>;
export const clusterText = (row: FleetRow, now: string) => [row.clusterLabel, agoOf(row, now)].filter(Boolean).join(' · ');
/** As wide as the longest name of a cluster behind its tile, within reason: names often differ only at their ends. */
const widthOf = (rows: readonly FleetRow[]) => Math.min(212, Math.max(122, 46 + 7 * rows.reduce((most, { clusterLabel }) => Math.max(most, clusterLabel.length), 0)));
const clusterColumn = (now: string, width: number): DataTableColumn<FleetRow> => ({
  id: 'cluster', header: 'Cluster', fit: 'fixed', width, required: true, sortKey: row => row.clusterLabel, text: row => clusterText(row, now), cell: row => clusterCell(row, now),
});
/** A row has no control of its own for a press beside its link: it presses the link. */
export const pressLink = (_: unknown, event: { readonly target: EventTarget }) => { if (event.target instanceof Element) event.target.closest('tr')?.querySelector('a')?.click(); };

function columnsOf(plugin: string, now: string, health: boolean, width: number): readonly DataTableColumn<FleetRow>[] {
  const missing = (row: FleetRow, name: string) => <MissingValue name={name} reason={row.unread} />;
  const helm = (row: FleetRow) => { const shown = standingFace(row.status, row.stuck === true); return row.since ? face('stopped', `Was ${row.status}`) : shown; };
  return [
    releaseColumn(plugin), clusterColumn(now, width),
    { id: 'namespace', header: 'Namespace', fit: 'flex', sortKey: row => row.namespace, text: row => row.namespace, cell: row => row.namespace },
    { id: 'status', header: 'Helm status', fit: 'fixed', width: 150, required: true, sortKind: 'number', sortKey: row => helmRank(row.status), cell: row => <Word face={helm(row)} /> },
    ...(health ? [{ id: 'health', header: 'Health', fit: 'fixed', width: 142, sortKind: 'number', sortKey: row => healthRank(healthOf(row.health)),
      cell: row => row.health.state === 'unknown' ? <MissingValue name="Not read" /> : <Status {...statusProps(healthFaceOf(row.health))}>{healthFaceOf(row.health).label}</Status> } satisfies DataTableColumn<FleetRow>] : []),
    { id: 'chart', header: 'Chart', fit: 'flex', sortKey: row => row.chart, text: row => row.chart ?? '', cell: row => !row.chart ? missing(row, 'No chart') : row.since ? row.chart : <Link to={{ page: CHARTS_PAGE, params: { q: row.chart, cluster: row.cluster } }}>{row.chart}</Link> },
    { id: 'version', header: 'Version', fit: 'fixed', width: 88, sortKey: row => row.version, cell: row => row.version ?? missing(row, 'No version') },
    { id: 'app', header: 'App version', fit: 'fixed', width: 98, sortKey: row => row.app, cell: row => row.app ?? missing(row, 'No app version') },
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
  const width = widthOf(rows), columns = useMemo(() => groupedColumns(columnsOf(plugin, now, health, width), by), [plugin, now, health, width, by]);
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

/** The two pages about the releases of all clusters, each a press away from the other. */
export const Views = ({ page }: { readonly page: typeof ALL_RELEASES_PAGE | typeof VERSIONS_PAGE }) => page === ALL_RELEASES_PAGE ? <Link to={{ page: VERSIONS_PAGE }}>Chart versions</Link> : <Link to={{ page: ALL_RELEASES_PAGE }}>All releases</Link>;

/** Every release of every connected cluster. */
export function AllReleases(props: ListProps) {
  const { fleet, rows } = props, control = useClusters(fleet);
  const count = useMemo(() => countReleases(rows), [rows]), empty = emptyOf(fleet, control, 'No Helm releases');
  const where = (conditions: Params) => ({ page: ALL_RELEASES_PAGE, params: Object.fromEntries(Object.entries(conditions).filter((entry): entry is [string, string] => !!entry[1])) });
  return <div className={styles.page}>
    <PageHeader title="All Helm releases" tile={tile} facts={factsOf(fleet)} />
    <WorkspaceToolbar label="Totals" end={<Stack direction="row" align="center" gap={8}>{control.button}<Views page={ALL_RELEASES_PAGE} /></Stack>}>
      <Totals total={countWord(graspOfFleet(fleet), count.total, 'release')} items={[
        { count: count.missing, label: 'missing', to: where({ health: 'Missing' }) }, { count: count.degraded, label: 'degraded', to: where({ health: 'Degraded' }) }, { count: count.failed, label: 'failed', to: where({ status: 'Failed' }) },
        { count: count.stuck, label: 'stuck', to: where({ attention: conditionOf(NEEDS_LOOK) }) }, { count: count.running, label: 'running', to: where({ attention: conditionOf(GOING) }) }, { count: count.unreadable, label: 'unreadable', to: where({ status: 'Unreadable' }) },
      ]} />
    </WorkspaceToolbar>
    <ReleaseTable {...props} empty={empty} />
    {control.sheet}
  </div>;
}
