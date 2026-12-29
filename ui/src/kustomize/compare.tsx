import { Button, Chip, DataTable, EmptyState, FieldPath, IconButton, LoadingBody, Notice, PageHeader, RichSelect, Select, Text, ViewFrame, type DataTableColumn, type RichSelectOption } from '@omniviewdev/kit';
import type { ConnectionsViewV1, CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { Unknown } from '../helm';

import { useAnswer } from './ask';
import { textOf, told, type Difference } from './differences';
import { Counts, FieldSide, fieldWidth, pathWidth, ObjectName, Sign, useWayBack, Value } from './entries';
import { comparisonIn, KUSTOMIZE_PAGE, type Folder, type Kustomization, type Problem } from './facts';
import styles from './kustomize.module.css';
import { LiveComparison } from './live';
import { YamlOfBoth } from './objects';
import { Problems } from './problems';
import { absentWord } from './says';
import { choicesOf, groupWords, namesOf, titleOf } from './words';

const unsaid = <Text tone="muted">–</Text>;
/** What one of the two has. */
function Side({ of: { sign, field, before, after }, side }: { readonly of: Difference; readonly side: 'from' | 'to' }) {
  if (sign === 'unknown') return (side === 'from' ? before : after) ? <Text>Here</Text> : <Unknown word why="Presence unknown" />;
  if (sign !== 'changed') return (side === 'from' ? before : after) ? <Text>Only here</Text> : unsaid;
  if (!field) return null;
  return <FieldSide field={field} side={side} />;
}
const widthOf = ({ sign, field }: Difference, side: 'from' | 'to') => sign !== 'changed' || !field ? 'Only here' : fieldWidth(field, side);
const columnsOf = (from: string, to: string, open: (key: string) => void, narrow: boolean): readonly DataTableColumn<Difference>[] => [
  { id: 'object', header: 'Object', fit: 'id', required: true, lead: 56, text: ({ object }) => narrow ? object.name : [titleOf(object), object.namespace].filter(Boolean).join('  '), cell: ({ key, first, sign, object }) => first && <span className={styles.line}>{sign === 'unknown' ? <Unknown why="Match unknown" /> : <Sign of={sign} />}<ObjectName object={object} open={() => { open(key); }} narrow={narrow} /></span> },
  { id: 'field', header: 'Field', fit: 'flex', text: ({ field }) => field ? pathWidth(field) : 'New name', cell: ({ field, renamed, more }) => field ? <FieldPath path={field.path} /> : renamed ? <Chip size="small" tone="muted">New name</Chip> : more ? <Text tone="muted">{`+${more} fields`}</Text> : null },
  { id: 'from', header: from, fit: 'flex', text: row => widthOf(row, 'from'), cell: row => <Side of={row} side="from" /> },
  { id: 'to', header: to, fit: 'flex', text: row => widthOf(row, 'to'), cell: row => <Side of={row} side="to" /> },
];

type DifferencesProps = { readonly plugin: string; readonly folder: string; readonly turn: number; readonly found: ReturnType<typeof told>; readonly from: string; readonly to: string; /** What the two are called. */ readonly title: string; readonly other: string };
function Differences({ plugin, folder, turn, found: { rows, change, moved }, from, to, title, other }: DifferencesProps) {
  const [chosen, choose] = useState<string>(), open = rows.find(({ key }) => key === chosen), narrow = open !== undefined, columns = useMemo(() => columnsOf(title, other, choose, narrow), [title, other, narrow]), within = useWayBack(open?.object);
  if (!rows.length) return change.more || moved ? null : <EmptyState icon="check" title={change.order ? 'Other order' : 'No differences'} />;
  return <div ref={within} className={styles.objects} data-open={open !== undefined || undefined}>
    <div className={styles.table}><DataTable label="Differences" rows={rows} columns={columns} getRowKey={({ key }) => key} rowsAreImmutable onRowActivate={({ key }) => { choose(key); }} /></div>
    {open && <aside className={styles.side} aria-label={textOf(open)}><YamlOfBoth plugin={plugin} folder={folder} turn={turn} from={from} to={to} before={open.before} after={open.after} differs={rows.some(({ object, field }) => object === open.object && field?.hidden)} close={() => { choose(undefined); }} /></aside>}
  </div>;
}

/** Whether a kustomization is the one of this file, or uses it. */
function reaches(items: readonly Kustomization[], path: string, file: string): boolean {
  const seen = new Set([path]);
  for (const at of seen) { const item = items.find(one => one.path === at); if (at === file || item?.file === file) return true; for (const use of item?.uses ?? []) seen.add(use.path); }
  return false;
}

/** Before the key of a connection among the paths of the kustomizations, of which none begins so. */
const CLUSTER = '\ncluster ', none: ConnectionsViewV1 = { loaded: true, failed: false, connections: [] }, noClusters = () => none, never = () => () => undefined;

type Props = { readonly context: CustomPageContextV1; readonly folder: Folder; readonly items: readonly Kustomization[]; /** Those that have a result of their own. */ readonly comparable: readonly Kustomization[]; readonly whole: boolean; readonly turn: number; readonly refresh: () => void };
/** What another kustomization of the folder makes otherwise: `path` is the one to compare with, `to` the one that is looked at. */
export function Compare({ context: { plugin, route: { params }, setParams, openPage, connections }, folder: { id: folder, name: top }, items, comparable, whole, turn, refresh }: Props) {
  const there = (path: string | undefined) => comparable.some(item => item.path === path) ? path : undefined, from = there(params.path), to = params.cluster || params.to === from ? undefined : there(params.to), both = from !== undefined && to !== undefined;
  const { connections: clusters } = useSyncExternalStore(connections?.subscribe ?? never, connections?.getSnapshot ?? noClusters), cluster = clusters.find(({ key }) => key === params.cluster);
  const pair = `${from} ${to}`, [stopped, stop] = useState<string>(), held = stopped === `${turn} ${pair}`;
  const { value, fault, reading } = useAnswer(plugin, 'kustomize.compare', both ? { folder, path: from, to } : undefined, comparisonIn, turn, { paused: held }), change = value?.change;
  // Both can stand on one broken base, and then each of them says so.
  const problems = [...new Map(value?.problems.map(problem => [JSON.stringify(problem), problem])).values()];
  const found = useMemo(() => change && told(change), [change]), moved = found?.moved;
  const names = namesOf(items.map(({ path }) => path), top), nameOf = (path: string) => names.get(path)?.name ?? path;
  const go = (path: string | undefined, other: string | undefined) => { setParams({ folder, view: 'compare', ...(path ? { path } : {}), ...(other ? { to: other } : {}) }, { history: 'push' }); };
  const inCluster = (path: string | undefined, key: string, home?: string) => { setParams({ folder, view: 'compare', ...(path ? { path } : {}), cluster: key, ...(home ? { home } : {}) }, { history: 'push' }); };
  const one = (path: string) => { setParams({ folder, path }, { history: 'push' }); };
  const paths = choicesOf(comparable, top);
  /** What the first is compared with: another kustomization, or a cluster behind its tile. */
  const others: readonly RichSelectOption[] = [
    ...paths.map(({ value: path, label, group }) => ({ value: path, label, description: group === groupWords.overlay ? undefined : group, disabledReason: path === from ? 'Compared already' : undefined })),
    ...clusters.filter(item => item.state === 'connected' || item === cluster).map(({ key, name, identity }) => ({ value: CLUSTER + key, label: name, description: 'Cluster', identity })),
  ];
  const sidesOf = ({ file }: Problem) => [from, to].filter(path => path !== undefined).filter(path => reaches(items, path, file)), sideOf = (problem: Problem) => sidesOf(problem).map(nameOf).join(', ') || undefined;
  const again = <Button size="compact" icon="refresh" onClick={refresh}>Retry</Button>;
  return <ViewFrame label="Compare" fill resetKey={folder} header={<PageHeader title="Compare" tile={{ icon: 'git-compare', tone: 'blue' }} path={[{ label: 'Kustomize', onSelect: () => { openPage?.({ page: KUSTOMIZE_PAGE, params: {} }); } }, { label: top, onSelect: () => { const path = to ?? from; setParams({ folder, ...(path ? { path } : {}) }, { history: 'push' }); } }, { label: 'Compare' }]}
    commands={{ secondary: [{ id: 'refresh', label: 'Refresh', icon: 'refresh', busy: reading && value !== undefined, onSelect: refresh }] }} />}>
    <div className={styles.compare}>
      <div className={styles.object}>
        <Select label="Compare" value={from ?? ''} onValueChange={path => { if (params.cluster) inCluster(path, params.cluster, params.home); else go(path, to); }} options={[...(from ? [] : [{ value: '', label: 'Choose…', disabled: true }]), ...paths.map(choice => ({ ...choice, disabled: choice.value === to }))]} />
        <IconButton icon="git-compare" label="Swap" disabledReason={both ? undefined : 'Choose two overlays'} onClick={() => { go(to, from); }} />
        <div className={styles.with}><RichSelect label="With" value={cluster ? CLUSTER + cluster.key : to ?? ''} placeholder="Choose…" options={others} onValueChange={path => { if (path.startsWith(CLUSTER)) inCluster(from, path.slice(CLUSTER.length)); else go(from, path); }} /></div>
        {found && <><Counts change={found.change} />{found.alike > 0 && <Text tone="muted">{`${found.alike.toLocaleString('en-US')} same but for namespace`}</Text>}<Text tone="muted">{`${found.change.same.toLocaleString('en-US')} same`}</Text></>}
        {held && value && <Text tone="muted">Stopped</Text>}
        {both && reading && <Button size="compact" icon="square" onClick={() => { stop(`${turn} ${pair}`); }}>Stop</Button>}
      </div>
      {moved && <div className={styles.object}><Text tone="muted">Namespace</Text><Value value={moved.from} /><Text tone="muted">→</Text><Value value={moved.to} /><Text tone="muted">{`· ${moved.count.toLocaleString('en-US')} objects`}</Text></div>}
      {problems.length > 0 && <><div className={styles.line}><Unknown word why="Needs both results" /></div><div className={styles.problems}><Problems problems={problems} own="" of={sideOf} label="Open" retry={refresh} show={problem => { const sides = sidesOf(problem); return sides.length === 1 ? () => { one(sides[0]); } : undefined; }} /></div></>}
      {params.cluster ? !cluster ? <EmptyState icon="server" title="Cluster not listed" /> : !from || !connections ? <EmptyState icon="git-compare" title={params.path ? absentWord(whole) : 'Choose an overlay'} />
        : <LiveComparison key={JSON.stringify([from, cluster.key, cluster.labels['kubeconfig.cluster'], cluster.labels['kubeconfig.user']])} plugin={plugin} folder={folder} path={from} title={nameOf(from)} connection={cluster} connect={connections.connect} home={params.home} setHome={home => { inCluster(from, cluster.key, home); }} turn={turn} refresh={refresh} />
        : !both ? <EmptyState icon="git-compare" title={[params.path, params.to].some(path => path && !items.some(item => item.path === path)) ? absentWord(whole) : 'Choose two overlays'} /> : held && !value ? <EmptyState icon="square" title="Stopped" action={{ label: 'Retry', icon: 'refresh', onSelect: refresh }} />
        : fault ? <Notice tone="warning" live="status" title={fault} actions={again} /> : problems.length ? null : !found ? <LoadingBody label="Differences" columns={4} /> : <Differences key={pair} plugin={plugin} folder={folder} turn={turn} found={found} from={from} to={to} title={nameOf(from)} other={nameOf(to)} />}
    </div>
  </ViewFrame>;
}
