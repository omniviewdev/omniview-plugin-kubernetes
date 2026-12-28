import { Button, EmptyState, Link, LoadingBody, Matrix, PageHeader, SearchField, SegmentedControl, Stack, Status, Text, WorkspaceToolbar, type DataViewState, type MatrixHeader, type MatrixMark, type PageHeaderFact } from '@omniviewdev/kit';
import { useCallback, useMemo, useState } from 'react';

import { environmentWord } from '../host';
import { CHART_VISUAL } from '../look';
import { ALL_RELEASES_PAGE, COMPARE_PAGE } from '../releases';
import { conditionOf } from '../views/conditions';
import type { Params } from '../views/facts';
import styles from '../views/views.module.css';
import { age, amount, healthFace, healthRank, plural, statusProps, type HealthFact } from '../views/words';
import { countWord } from '../grasp';

import type { Fleet } from './clusters';
import { healthAt, uncheckedIn, unknownIn, unknownWord, type Checked, type HealthCheck } from './health';
import { holdRefusal, type Holds } from './holds';
import { releaseIn } from './links';
import { emptyOf, graspOfFleet, factsOf, HoldNotice, isWhole, standWord, useClusters } from './parts';
import { tile } from './releases';
import { appsIn, chartsIn, isKnown, standOf, type AppCell, type Cluster, type FleetRow, type Homes } from './rows';
import { compareVersions } from './semver';

const BEHIND = '#behind', PLACE = '#place ';
/** The way that a version takes through the environments. A cluster without one stands at the end. */
const way = ['development', 'testing', 'staging', 'production'];
const wayOf = (place: string | undefined) => { const at = way.indexOf(place ?? ''); return at < 0 ? way.length : at; };
type VersionsProps = {
  readonly plugin: string; readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly homes: Homes; readonly holds: Holds; readonly health: HealthCheck;
  /** The environment that a person said each connection is. */
  readonly places: ReadonlyMap<string, string>; readonly params: Params; readonly setParams: (next: Params) => void;
};

/** When the last look at the health was, and how much it does not say. */
function healthFact({ found }: HealthCheck, notKnown: string | undefined, now: string): readonly PageHeaderFact[] {
  if (!found.size) return [];
  const all = [...found.values()], reading = all.filter(({ state }) => state === 'reading').length;
  if (reading) return [{ text: `Checking ${reading}`, icon: 'heart-pulse' }];
  const oldest = all.flatMap(({ state, at }) => at && (state === 'ready' || state === 'partial') ? [at] : []).sort()[0];
  return [...(oldest ? [{ text: Date.parse(now) - Date.parse(oldest) < 60_000 ? 'Health just now' : `Health ${age(oldest, now)} ago`, icon: 'heart-pulse' as const }] : []), ...(notKnown ? [{ text: notKnown, icon: 'status-warning' as const }] : [])];
}
/** One row for each chart or each app, one column for each cluster, and in the cell the version that runs there. What is older than another one of the same chart that runs is marked. A cluster that gave nothing keeps its column, with the reason. */
export function Versions(props: VersionsProps) {
  const { fleet, rows, health, holds, params } = props, control = useClusters(fleet), apps = params.by === 'apps', notKnown = useMemo(() => apps && health.found.size ? unknownWord(unknownIn(health.found, rows, fleet.clusters)) : undefined, [apps, health.found, rows, fleet.clusters]), [notHeld, setNotHeld] = useState<string>();
  return <div className={styles.page}>
    <PageHeader title="Chart versions" tile={{ ...tile, icon: 'list-ordered' }} facts={[...factsOf(fleet), ...(apps ? healthFact(health, notKnown, fleet.now) : [])]}
      commands={apps && control.connected ? { secondary: [{ id: 'health', label: 'Check health', icon: 'heart-pulse', busy: health.checking, onSelect: health.check }] } : undefined} />
    <HoldNotice holds={holds} refused={notHeld} />
    <WorkspaceToolbar label="Totals" end={<Stack direction="row" align="center" gap={8}>{control.button}<Link to={{ page: ALL_RELEASES_PAGE }}>All releases</Link></Stack>}><Text>{countWord(graspOfFleet(fleet), rows.length, 'release')}</Text></WorkspaceToolbar>
    <Grid {...props} notKnown={notKnown} setNotHeld={setNotHeld} apps={apps} whole={isWhole(fleet)} empty={emptyOf(fleet, control, 'No Helm releases')} />
    {control.sheet}
  </div>;
}

function groupsOf<T>(items: readonly T[], by: (item: T) => string): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) { const key = by(item), group = groups.get(key); if (group) group.push(item); else groups.set(key, [item]); }
  return groups;
}
/** What a cell stands for: one version, and where it runs. */
type Item = { /** Named where an app has different charts. */ readonly chart?: string | undefined; readonly version: string; readonly behind: string | undefined; readonly held?: boolean | undefined; readonly releases: readonly string[]; readonly cell?: AppCell | undefined; readonly health?: HealthFact | undefined; readonly count: number };
const versionMark = (where: string, what: string, { chart, version: plain, behind, held, count, releases }: Item, many: boolean): MatrixMark => { const version = chart ? `${chart} ${plain}` : plain; return {
  label: `${where}: ${what} ${version}${many ? `, ${plural(count, 'release')}` : ''}${held ? ', held' : behind ? `, behind ${behind}` : ''}`, text: many && count > 1 ? `${version} ×${amount(count)}` : version,
  ...(held ? { icon: 'pin' } : behind ? { icon: 'arrow-down', tone: 'warning' } : {}), details: { label: `${what} ${version}`, values: releases },
}; };
const isUnwell = (health: HealthFact | undefined) => health !== undefined && healthRank(health) <= 1;
/** Only what is not well catches the eye. That the rest is well is told by a quiet dot. */
function healthMark(where: string, app: string, items: readonly Item[]): MatrixMark | undefined {
  const known = items.flatMap(({ health }) => health ? [health] : []).sort((a, b) => healthRank(a) - healthRank(b)), [worst] = known;
  if (!worst || worst.word === 'No workloads') return undefined;
  const { role, label } = healthFace(worst), unwell = known.filter(isUnwell).length;
  return { label: `${where}: ${app} ${label}${known.length > 1 && unwell ? `, ${unwell} of ${known.length}` : ''}`, ...(role === 'error' ? { icon: 'status-error', tone: 'error' } : role === 'attention' ? { icon: 'status-warning', tone: 'warning' } : role === 'healthy' ? { icon: 'dot', tone: 'muted' } : { icon: worst.word === 'Unknown' ? 'circle-help' : 'circle-dashed', tone: 'muted' }) };
}
/** One release of an app: how it is, and what can be done with it. */
function AppDetails({ plugin, cell: { row, version, behind, held }, health, hold }: { readonly plugin: string; readonly cell: AppCell; readonly health: HealthFact | undefined; readonly hold: (on: boolean) => void }) {
  const refusal = held ? undefined : holdRefusal(row);
  const face = health && healthFace(health);
  return <Stack gap={8}>
    <Text>{[row.chart, version].join(' ')}</Text>
    {held ? <Text tone="muted">Held</Text> : behind && <Status role="attention">{`Behind ${behind}`}</Status>}
    {face && <Status {...statusProps(face)}>{face.label}</Status>}
    <Stack direction="row" align="center" gap={8}>
      <Link to={releaseIn(plugin, row.cluster, row)} label={`Open ${row.name} in ${row.clusterLabel}`}>Open release</Link>
      <Link to={{ page: COMPARE_PAGE, params: { cluster: row.cluster, namespace: row.namespace, name: row.name, pair: row.name } }} label={`Compare ${row.name} in ${row.clusterLabel} with…`}>Compare with…</Link>
      <Button size="row" icon="pin" disabledReason={refusal} onClick={() => { hold(!held); }}>{held ? 'Release hold' : 'Hold'}</Button>
      {refusal && <Text tone="muted">{refusal}</Text>}
    </Stack>
  </Stack>;
}

type Change = (row: FleetRow, on: boolean) => void;
type Drawn = { readonly where: string; readonly health: HealthFact | undefined; readonly change: Change; readonly marks: readonly MatrixMark[] };
/** What was drawn of a cell. One cluster that says something new makes no marks of the others again. */
const drawn = new WeakMap<AppCell, Drawn>();
function marksOf(plugin: string, id: string, where: string, item: Item, cell: AppCell, change: Change): readonly MatrixMark[] {
  const { health } = item, last = drawn.get(cell);
  if (last?.where === where && last.health === health && last.change === change) return last.marks;
  const ill = healthMark(where, id, [item]), marks: readonly MatrixMark[] = [...(ill ? [ill] : []), { ...versionMark(where, id, item, false), detailContent: { label: `${id} in ${where}`, width: 320, render: () => <AppDetails plugin={plugin} cell={cell} health={health} hold={on => { change(cell.row, on); }} /> } }];
  drawn.set(cell, { where, health, change, marks });
  return marks;
}

type Column = { readonly header: MatrixHeader; readonly where: string; readonly clusters: readonly string[] };
/** What came of the health check, where that is not the whole answer. */
const checkWords: Partial<Record<Checked['state'], string>> = { reading: 'Checking', slow: 'No answer', failed: 'Not checked', partial: 'Partly checked' };
/** The clusters in the way of the environments, or one column for each environment. A head says what its cells cannot vouch for. */
function columnsOf(clusters: readonly Cluster[], places: VersionsProps['places'], checked: HealthCheck['found'], folded: boolean, now: string): readonly Column[] {
  const shown = clusters.filter(({ state, rows: own }) => own.length > 0 || state !== 'away').map((cluster, at) => ({ cluster, at, place: places.get(cluster.id) })).sort((a, b) => wayOf(a.place) - wayOf(b.place) || (b.place ?? '').localeCompare(a.place ?? '') || a.at - b.at);
  if (folded) return [...groupsOf(shown, ({ place }) => place ?? '')].map(([place, own]) => {
    const all = own.map(({ cluster }) => cluster), known = all.filter(cluster => isKnown(cluster)).length, unchecked = checked.size ? uncheckedIn(checked, all) : 0;
    const word = `${environmentWord(place || undefined) ?? 'No environment'} ${known < all.length ? `${known} of ${all.length}` : all.length}`;
    return { header: { id: `${PLACE}${place}`, label: unchecked ? `${word} · ${unchecked} not checked` : word }, where: word, clusters: all.map(({ id }) => id) };
  });
  const named = Matrix.supportsColumnGroups && shown.some(({ place }) => environmentWord(place));
  return shown.map(({ cluster, place }) => {
    const { id, label } = cluster, word = environmentWord(place), check = checked.get(id)?.state, stands = [!['live', 'reading'].includes(standOf(cluster)) && standWord(cluster, now), check && checkWords[check]].filter(Boolean).join(' · ');
    return { header: { id, ...(named ? { group: { id: word ?? '', label: word ?? 'No environment' } } : {}), label: [word && !named ? `${word} / ${label}` : label, stands].filter(Boolean).join(' · '), to: { page: ALL_RELEASES_PAGE, params: { cluster: conditionOf(label)! } } }, where: label, clusters: [id] };
  });
}

function Grid({ plugin, fleet: { clusters, now }, rows, homes, holds: { holdOf, hold }, health: { found }, places, params, setParams, setNotHeld, notKnown, apps, whole, empty }: VersionsProps & { readonly whole: boolean; readonly notKnown: string | undefined; readonly setNotHeld: (why: string | undefined) => void; readonly apps: boolean; readonly empty: DataViewState }) {
  const charts = useMemo(() => apps ? undefined : chartsIn(rows, homes, holdOf), [apps, rows, homes, holdOf]);
  const byApp = useMemo(() => appsIn(apps ? rows : [], homes, holdOf), [apps, rows, homes, holdOf]);
  const unwell = useMemo(() => new Set([...byApp.values()].filter(({ cells }) => [...cells.values()].some(({ row }) => isUnwell(healthAt(found, row)))).map(({ app }) => app)), [byApp, found]);
  const needle = (params.q ?? '').trim().toLowerCase(), only = params.differs === '1' ? 'differs' : apps && params.unwell === '1' ? 'unwell' : 'all', folded = params.place === '1' && places.size > 0;
  const all = useMemo(() => !charts ? [...byApp.values()].map(({ app, visual, charts: of, differs }) => ({ id: app, visual, search: `${app} ${of.join(' ')}`.toLowerCase(), differs, unwell: unwell.has(app), to: { q: app.split('/')[1] } })) : charts.lines.map(({ chart, visual, differs }) => ({ id: chart, visual, search: chart.toLowerCase(), differs, unwell: false, to: { chart: conditionOf(chart)! } })), [byApp, charts, unwell]);
  const shown = useMemo(() => all.filter(line => (only === 'all' || (only === 'differs' ? line.differs : line.unwell)) && line.search.includes(needle)), [all, only, needle]);
  const columns = useMemo(() => columnsOf(clusters, places, apps ? found : new Map(), folded, now), [clusters, places, apps, found, folded, now]);
  const clusterOf = useMemo(() => new Map(clusters.map(cluster => [cluster.id, cluster])), [clusters]);
  const byId = useMemo(() => new Map(columns.map(column => [column.header.id, column])), [columns]), behind = charts?.behind;
  const heads = useMemo((): readonly MatrixHeader[] => [
    ...(behind?.size && !needle && !folded ? [{ id: BEHIND, label: 'Charts behind' }] : []),
    ...shown.map(({ id, visual, to }) => ({ id, label: id, visual: { visual, type: CHART_VISUAL, fallback: 'archive' as const }, to: { page: ALL_RELEASES_PAGE, params: to } })),
  ], [shown, behind, needle, folded]);
  const itemsAt = useCallback((id: string, cluster: string): readonly Item[] => {
    const line = byApp.get(id), cell = line?.cells.get(cluster);
    if (cell) return [{ chart: line!.charts.length > 1 ? cell.chart : undefined, version: cell.version, behind: cell.behind, held: cell.held, releases: [cell.row.clusterLabel], cell, health: healthAt(found, cell.row), count: 1 }];
    return charts?.byChart.get(id)?.cells.get(cluster)?.map(item => ({ ...item, count: item.releases.length })) ?? [];
  }, [byApp, charts, found]);
  const change = useCallback((row: FleetRow, on: boolean) => { void hold([row], on).then(setNotHeld); }, [hold, setNotHeld]);
  const cell = useCallback((id: string, column: string): readonly MatrixMark[] | 'not-applicable' | null => {
    const { where, clusters: own } = byId.get(column)!;
    if (id === BEHIND) { const count = behind?.get(own[0]); return count ? [{ label: `${where}: ${plural(count, 'chart')} behind`, text: amount(count), icon: 'arrow-down', tone: 'warning' }] : isKnown(clusterOf.get(own[0])!) ? null : 'not-applicable'; }
    const items = own.flatMap(cluster => itemsAt(id, cluster)), [one] = items;
    // Only where all of them were read is an app that is not there not installed.
    if (!one) return own.every(cluster => isKnown(clusterOf.get(cluster)!, apps ? id.split('/')[0] : undefined)) ? null : 'not-applicable';
    if (!folded && one.cell) return marksOf(plugin, id, where, one, one.cell, change);
    const ill = healthMark(where, id, items);
    if (!folded) return items.map(item => versionMark(where, id, item, false));
    const same = [...groupsOf(items, item => `${item.chart ?? ''} ${item.version} ${item.behind ?? ''} ${String(item.held)}`).values()].map((group): Item => ({ ...group[0], cell: undefined, releases: group.flatMap(({ releases }) => releases), count: group.reduce((sum, { count }) => sum + count, 0) }));
    return [...(ill ? [ill] : []), ...same.sort((a, b) => compareVersions(a.version, b.version)).map(item => versionMark(where, id, item, true))];
  }, [byId, clusterOf, apps, behind, itemsAt, folded, plugin, change]);
  // Rows are drawn as they come into view, so each column is given the room of its longest cell before.
  const sized = useMemo(() => columns.map(({ header }): MatrixHeader => {
    let sample: MatrixHeader['markSample'], most = 0;
    for (const { id } of heads) {
      const marks = cell(id, header.id);
      if (!marks || marks === 'not-applicable') continue;
      const length = marks.reduce((sum, { icon, text }) => sum + (icon ? 3 : 1) + (text?.length ?? 0), 0);
      if (length > most) { most = length; sample = marks.map(({ icon, text }) => ({ icon: icon !== undefined, ...(text ? { text } : {}) })); }
    }
    return sample ? { ...header, markSample: sample } : header;
  }), [columns, heads, cell]);
  if (!all.length) return empty.kind === 'loading' ? <LoadingBody label="Chart versions" columns={2} />
    : <div className={styles.message}><EmptyState icon="list-ordered" title={empty.kind === 'empty' && empty.title ? empty.title : 'Connections not read'} action={empty.kind === 'empty' ? empty.action : undefined} /></div>;
  const noun = apps ? 'apps' : 'charts', apart = all.filter(line => line.differs).length, count = (test: (line: (typeof all)[number]) => boolean) => amount(all.filter(test).length);
  // None is said only where every release was read.
  const differs = whole ? `Differs ${amount(apart)}` : apart ? `Differs ${amount(apart)} known` : 'Differs not known';
  return <div className={styles.fill} data-grid="">
    <WorkspaceToolbar label={apps ? 'Apps' : 'Charts'} end={<div className={styles.facts}>
      {places.size > 0 && <SegmentedControl label="Columns" value={folded ? 'places' : 'clusters'} onValueChange={next => { setParams({ place: next === 'places' ? '1' : undefined }); }} options={[{ value: 'clusters', label: 'Clusters' }, { value: 'places', label: 'Environments' }]} />}
      <SegmentedControl label={`Which ${noun}`} value={only} onValueChange={next => { setParams({ differs: next === 'differs' ? '1' : undefined, unwell: next === 'unwell' ? '1' : undefined }); }}
        options={[{ value: 'all', label: `All ${amount(all.length)}` }, { value: 'differs', label: differs }, ...(apps && found.size ? [{ value: 'unwell', label: `Not healthy ${count(line => line.unwell)}${notKnown ? ` · ${notKnown}` : ''}` }] : [])]} />
    </div>}>
      <Stack direction="row" align="center" gap={8}>
        <SegmentedControl label="Rows" value={apps ? 'apps' : 'charts'} onValueChange={next => { setParams({ by: next === 'apps' ? 'apps' : undefined, unwell: undefined }); }} options={[{ value: 'charts', label: 'Charts' }, { value: 'apps', label: 'Apps' }]} />
        <SearchField label={`Search ${noun}`} placeholder={`Search ${noun}`} value={params.q ?? ''} onValueChange={q => { setParams({ q: q || undefined }); }} />
      </Stack>
    </WorkspaceToolbar>
    {shown.length ? <Matrix label={`Chart versions by ${folded ? 'environment' : 'cluster'}`} corner={apps ? 'App' : 'Chart'} layout="expanded" columnSizing={folded ? 'stretch' : 'content'} markAlign="start" rows={heads} columns={sized} cell={cell} viewport={{ height: 'fill', resetKey: `${needle} ${only} ${noun} ${String(folded)}` }} />
      : <div className={styles.message}><EmptyState icon="search-x" title={whole ? `No matching ${noun}` : `No matching ${noun} known`} action={{ label: 'Clear filters', onSelect: () => { setParams({ q: undefined, differs: undefined, unwell: undefined }); } }} /></div>}
  </div>;
}
