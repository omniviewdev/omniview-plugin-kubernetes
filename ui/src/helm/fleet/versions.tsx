import { EmptyState, LoadingBody, Matrix, PageHeader, SearchField, SegmentedControl, Stack, Text, WorkspaceToolbar, type DataViewState, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import { useCallback, useMemo } from 'react';

import { CHART_VISUAL } from '../look';
import { ALL_RELEASES_PAGE, VERSIONS_PAGE } from '../releases';
import { conditionOf } from '../views/conditions';
import type { Params } from '../views/facts';
import styles from '../views/views.module.css';
import { amount, plural } from '../views/words';

import type { Fleet } from './clusters';
import { emptyOf, factsOf, standWord, useClusters } from './parts';
import { tile, Views } from './releases';
import { chartsIn, standOf, type FleetRow, type Homes } from './rows';

const BEHIND = '#behind';
type VersionsProps = { readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly homes: Homes; readonly params: Params; readonly setParams: (next: Params) => void };

/** One row for each chart, one column for each cluster, and in the cell the version that runs there. What is older than another one of the same chart that runs is marked. A cluster that gave nothing keeps its column, with the reason. */
export function Versions(props: VersionsProps) {
  const { fleet, rows } = props, control = useClusters(fleet);
  return <div className={styles.page}>
    <PageHeader title="Chart versions" tile={{ ...tile, icon: 'list-ordered' }} facts={factsOf(fleet)} />
    <WorkspaceToolbar label="Totals" end={<Stack direction="row" align="center" gap={8}>{control.button}<Views page={VERSIONS_PAGE} /></Stack>}><Text>{plural(rows.length, 'release')}</Text></WorkspaceToolbar>
    <Grid {...props} empty={emptyOf(fleet, control, 'No Helm releases')} />
    {control.sheet}
  </div>;
}
function Grid({ fleet: { clusters, now }, rows, homes, params, setParams, empty }: VersionsProps & { readonly empty: DataViewState }) {
  const { lines, byChart, behind, differ } = useMemo(() => chartsIn(rows, homes), [rows, homes]);
  const needle = (params.q ?? '').trim().toLowerCase(), only = params.differs === '1';
  const shown = useMemo(() => lines.filter(line => (!only || line.differs) && line.chart.toLowerCase().includes(needle)), [lines, only, needle]);
  const columns = useMemo(() => clusters.filter(({ state, rows: own }) => own.length > 0 || state !== 'away').map((cluster): MatrixHeader => ({
    id: cluster.id, label: ['live', 'reading'].includes(standOf(cluster)) ? cluster.label : `${cluster.label} · ${standWord(cluster, now)}`, to: { page: ALL_RELEASES_PAGE, params: { cluster: conditionOf(cluster.label)! } },
  })), [clusters, now]);
  const silent = useMemo(() => new Set(clusters.filter(({ rows: own }) => !own.length).filter(cluster => standOf(cluster) !== 'live').map(({ id }) => id)), [clusters]);
  const names = useMemo(() => new Map(columns.map(({ id, label }) => [id, label])), [columns]);
  const heads = useMemo((): readonly MatrixHeader[] => [
    ...(behind.size && !needle ? [{ id: BEHIND, label: 'Charts behind' }] : []),
    ...shown.map(({ chart, visual }) => ({ id: chart, label: chart, visual: { visual, type: CHART_VISUAL, fallback: 'archive' as const }, to: { page: ALL_RELEASES_PAGE, params: { chart: conditionOf(chart)! } }})),
  ], [shown, behind, needle]);
  const cell = useCallback((chart: string, cluster: string): readonly MatrixMark[] | MatrixMark | 'not-applicable' | null => {
    if (silent.has(cluster)) return 'not-applicable';
    const where = names.get(cluster) ?? '';
    if (chart === BEHIND) { const count = behind.get(cluster); return count ? { label: `${where}: ${plural(count, 'chart')} behind`, text: amount(count), icon: 'arrow-down', tone: 'warning' } : null; }
    return byChart.get(chart)?.cells.get(cluster)?.map(({ version, behind: newer, releases }): MatrixMark => ({
      label: `${where}: ${chart} ${version}${newer ? `, behind ${newer}` : ''}`, text: version, ...(newer ? { icon: 'arrow-down', tone: 'warning' } : {}), details: { label: `${chart} ${version}`, values: releases },
    })) ?? null;
  }, [names, behind, byChart, silent]);
  if (!lines.length) return empty.kind === 'loading' ? <LoadingBody label="Chart versions" columns={2} />
    : <div className={styles.message}><EmptyState icon="list-ordered" title={empty.kind === 'empty' && empty.title ? empty.title : 'Connections not read'} action={empty.kind === 'empty' ? empty.action : undefined} /></div>;
  return <div className={styles.fill}>
    <WorkspaceToolbar label="Charts" end={<SegmentedControl label="Charts" value={only ? 'differs' : 'all'} onValueChange={next => { setParams({ differs: next === 'differs' ? '1' : undefined }); }}
      options={[{ value: 'all', label: `All ${amount(lines.length)}` }, { value: 'differs', label: `Differs ${amount(differ)}` }]} />}>
      <SearchField label="Search charts" placeholder="Search charts" value={params.q ?? ''} onValueChange={q => { setParams({ q: q || undefined }); }} />
    </WorkspaceToolbar>
    {shown.length ? <Matrix label="Chart versions by cluster" corner="Chart" layout="expanded" columnSizing="content" rows={heads} columns={columns} cell={cell} viewport={{ height: 'fill', resetKey: `${needle} ${String(only)}` }} />
      : <div className={styles.message}><EmptyState icon="search-x" title="No matching charts" action={{ label: 'Clear filters', onSelect: () => { setParams({ q: undefined, differs: undefined }); } }} /></div>}
  </div>;
}
