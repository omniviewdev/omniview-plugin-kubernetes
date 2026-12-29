import { Button, DataTable, IconButton, Link, LoadingBody, PageHeader, SectionCard, Stack, Status, Text, type DataTableColumn, type DataViewState } from '@omniviewdev/kit';
import type { SetParamsOptionsV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { newestOf, useNow } from '../source';
import { PlaceTable } from '../views/changes';
import { hooksOf } from '../views/compared';
import { Collection, type Facet } from '../views/collection';
import { isSame } from '../views/compared';
import { valueOf, type ObjectGlyph, type Params } from '../views/facts';
import { chartOf } from '../views/listing';
import { ClusterName, Marks, Unknown, Word } from '../views/parts';
import styles from '../views/views.module.css';
import { age, amount, face, healthFace, plural, rev, statusProps, type Face, type HealthFact } from '../views/words';

import { isAt, pairName, placeIn, placeParams, useBeside, type Beside, type Place, type Stored } from './beside';
import type { Fleet } from './clusters';
import { healthAt, type HealthCheck } from './health';
import { releaseIn } from './links';
import { emptyOf, faces, isWhole, standWord, useClusters } from './parts';
import { tile } from './releases';
import { isKnown, mayKeep, standOf, type Cluster, type FleetRow } from './rows';

const unread = <Unknown word />;
type Fact = { readonly id: string; readonly label: string; readonly one: ReactNode; readonly other: ReactNode; /** What a column measures of each. */ readonly text: { readonly one: string; readonly other: string } };
const healthOf = ({ health, checking, gap }: Side): ReactNode => gap ? <Word face={gap.face} /> : health ? <Status {...statusProps(healthFace(health))}>{healthFace(health).label}</Status> : checking ? 'Checking' : unread;
function factsOf(sides: readonly [Side, Side], now: string): readonly Fact[] {
  const line = (id: string, label: string, read: (side: Side) => string | undefined): Fact => { const [one, other] = sides.map(read), [first, second] = sides.map(side => side.reading ? 'Reading' : unread); return { id, label, one: one ?? first, other: other ?? second, text: { one: one ?? '', other: other ?? '' } }; };
  const [one, other] = sides.map(healthOf);
  return [
    line('chart', 'Chart', ({ stored }) => stored && [stored.chart, stored.version].filter(Boolean).join(' ') || undefined),
    line('app', 'App', ({ stored }) => stored?.app),
    line('kube', 'Kubernetes', ({ kube }) => kube),
    { id: 'health', label: 'Health', one, other, text: { one: 'Degraded 5/6', other: 'Degraded 5/6' } },
    line('revision', 'Revision', ({ stored }) => stored && [rev(stored.revision), stored.at && `${age(stored.at, now)} ago`].filter(Boolean).join(' · ')),
  ];
}
type Side = { readonly kube?: string | undefined; readonly stored?: Stored | undefined; readonly health?: HealthFact | undefined; readonly checking: boolean; /** What is not known can still come. */ readonly reading: boolean; readonly gap?: Gap | undefined };
/** Why a release cannot be compared now. Each asks for something else. */
type Gap = { readonly face: Face; /** Its cluster waits for a press on Connect. */ readonly away?: Cluster | undefined };
function gapOf({ clusters, state, now }: Fleet, { cluster: id, namespace }: Place, row: FleetRow | undefined, seen: boolean): Gap | 'reading' | undefined {
  const cluster = clusters.find(item => item.id === id);
  if (!cluster) return state === 'reading' ? 'reading' : { face: face('attention', state === 'failed' ? 'Not read' : 'Unknown connection') };
  const stand = standOf(cluster), away = cluster.state === 'away';
  if (away || cluster.state === 'denied') return { face: { ...faces[stand], label: standWord(cluster, now) }, away: away ? cluster : undefined };
  if (row) return row.removed ? { face: face('stopped', 'Removed') } : undefined;
  if (stand === 'reading') return 'reading';
  if (stand === 'lost' || stand === 'noAnswer') return { face: { ...faces[stand], label: standWord(cluster, now) } };
  // Only a cluster that was read whole can say that it is not there.
  return { face: !isKnown(cluster, namespace) ? face('attention', 'Not read') : seen ? face('stopped', 'Removed') : face('stopped', 'Not found') };
}

/** Two clusters are told apart by their names, and two releases in one by their own. */
const titlesOf = (one: Place, other: Place, label: (cluster: string) => string): readonly [string, string] => {
  const at = ({ cluster, namespace }: Place) => `${label(cluster)} / ${namespace}`, alike = at(one) === at(other);
  return alike ? [one.name, other.name] : [at(one), at(other)];
};

type CompareProps = { readonly plugin: string; readonly fleet: Fleet; readonly rows: readonly FleetRow[]; readonly params: Params; readonly setParams: (next: Params, options?: SetParamsOptionsV1) => void; readonly health: HealthCheck; readonly objectGlyph: ObjectGlyph };

/** Two releases side by side: what runs, and what differs in their values and objects. Without a second one it asks for it. */
export function Compare(props: CompareProps) {
  const { params, setParams, rows, fleet } = props, one = placeIn(params, 'one'), other = placeIn(params, 'other'), control = useClusters(fleet);
  const { clusters } = fleet, listed = (place: Place | undefined) => !place || clusters.some(({ id }) => id === place.cluster), label = (id: string) => clusters.find(cluster => cluster.id === id)?.label ?? id;
  // The tab says the pair by the address. It follows a cluster that a person gave another name.
  const pair = one && listed(one) && listed(other) ? pairName(one, other, label) : params.pair;
  useEffect(() => { if (pair !== params.pair) setParams({ pair }); }, [pair, params.pair]); // oxlint-disable-line react/exhaustive-deps
  /** Back goes to the pair of before, or to the choice. */
  const go = (first: Place, second: Place | undefined, more: Params = {}) => { setParams({ ...more, ...placeParams(first, second), pair: pairName(first, second, label) }, { history: 'push' }); };
  return <div className={styles.page}>
    <PageHeader title={one && other && one.name !== other.name ? `${one.name} and ${other.name}` : one ? other ? one.name : `Compare ${one.name} with…` : 'Compare releases'} tile={{ ...tile, icon: 'git-compare', type: undefined }} facts={[]}
      commands={one && other ? { secondary: [{ id: 'swap', label: 'Swap', icon: 'git-compare', onSelect: () => { go(other, one); } }, { id: 'choose', label: 'Compare with…', onSelect: () => { go(one, undefined); } }] } : undefined} />
    {one && other ? <Pair key={JSON.stringify([one, other])} {...props} one={one} other={other} /> : <Picker {...props} first={one} rows={rows} empty={emptyOf(fleet, control, 'No Helm releases')} button={control.button}
      choose={row => { const chosen = { cluster: row.cluster, namespace: row.namespace, name: row.name }; go(one ?? chosen, one && chosen, { q: undefined, chart: undefined, inCluster: undefined, inNamespace: undefined }); }} />}
    {control.sheet}
  </div>;
}

function Pair({ plugin, fleet, rows, health, objectGlyph, one, other }: CompareProps & { readonly one: Place; readonly other: Place }) {
  const { clusters } = fleet, [turn, again] = useState(0), a = rows.find(row => isAt(row, one)), b = rows.find(row => isAt(row, other));
  // A release that this page had is removed when it is there no more. One that it never had is not found.
  const [seen, see] = useState({ one: false, other: false });
  if ((a && !seen.one) || (b && !seen.other)) see({ one: seen.one || !!a, other: seen.other || !!b });
  const gaps = [gapOf(fleet, one, a, seen.one), gapOf(fleet, other, b, seen.other)] as const, open = !gaps[0] && !gaps[1];
  const runs = JSON.stringify([a?.revision, a?.status, b?.revision, b?.status]), of = [one, other].map(({ cluster }) => clusters.find(({ id }) => id === cluster));
  const kept = of.every(cluster => !cluster || (mayKeep(cluster.connection) && cluster.state !== 'denied')) ? JSON.stringify(of.map(cluster => cluster && [cluster.connection.labels['kubeconfig.cluster'], cluster.connection.labels['kubeconfig.user']])) : undefined;
  const found = useBeside(plugin, one, other, open ? `${turn} ${runs}` : undefined, kept);
  const label = (id: string) => clusters.find(cluster => cluster.id === id)?.label ?? id, titles = titlesOf(one, other, label);
  // A person who opens two releases wants to know which one is well. It is read once for each revision, and at a press.
  const { check } = health;
  useEffect(() => { if (open) check(); }, [open, runs, turn]); // oxlint-disable-line react/exhaustive-deps
  // An upgrade ends some time after its revision is there. It is looked at for two minutes at most, and only while it goes on.
  const settling = open && !health.checking && [a, b].some(row => row && healthAt(health.found, row)?.word === 'Progressing'), [looks, look] = useState({ of: runs, count: 0 });
  const count = looks.of === runs ? looks.count : 0;
  useEffect(() => {
    if (!settling || count >= 12) return;
    const timer = window.setTimeout(() => { look({ of: runs, count: count + 1 }); check(); }, 10_000);
    return () => { window.clearTimeout(timer); };
  }, [settling, runs, count]); // oxlint-disable-line react/exhaustive-deps
  const { last } = found, tick = useNow(newestOf([last?.at, a?.updated, b?.updated])), now = newestOf([fleet.now, tick])!;
  const sideOf = (cluster: Cluster | undefined, row: FleetRow | undefined, gap: Gap | 'reading' | undefined, stored: Stored | undefined): Side => ({ kube: cluster?.kube ?? row?.kube, checking: health.checking || gap === 'reading' || (open && !health.asked), reading: gap === 'reading' || (!gap && !stored && found.state === 'reading'), gap: gap === 'reading' ? undefined : gap, health: row && healthAt(health.found, row),
    // Until the records are read the list has what is known of the newest revision.
    stored: found.state !== 'ready' && row?.status === 'Deployed' ? { revision: row.revision, status: row.status, at: row.updated, chart: row.chart, version: row.version, app: row.app } : stored });
  const sides = [sideOf(of[0], a, gaps[0], last?.one), sideOf(of[1], b, gaps[1], last?.other)] as const;
  const facts = factsOf(sides, now), columns = useMemo((): readonly DataTableColumn<Fact>[] => {
    const head = (id: 'one' | 'other', title: string): DataTableColumn<Fact> => ({ id, header: title, fit: 'flex', text: row => row.text[id], cell: row => row[id] });
    return [{ id: 'label', header: 'Fact', hideHeader: true, fit: 'fixed', width: 120, cell: row => <Text tone="muted">{row.label}</Text> }, head('one', titles[0]), head('other', titles[1])];
  }, [titles[0], titles[1]]); // oxlint-disable-line react/exhaustive-deps
  return <Stack gap={12}>
    <SectionCard title="Releases" actions={<Stack direction="row" gap={12}>{[[one, titles[0]], [other, titles[1]]].map(([place, title], at) => <ClusterName key={at} identity={of[at]?.connection.identity}><Link to={releaseIn(plugin, (place as Place).cluster, place as Place)} label={`Open ${(place as Place).name} in ${title as string}`}>{`Open ${title as string}`}</Link></ClusterName>)}</Stack>}>
      <DataTable label="Both releases" rows={facts} columns={columns} getRowKey={row => row.id} />
    </SectionCard>
    <Differences objectGlyph={objectGlyph} found={found} titles={titles} now={now} gaps={gaps} of={of} connect={fleet.connect} retry={() => { again(turn + 1); }} />
  </Stack>;
}

type DifferencesProps = { readonly objectGlyph: ObjectGlyph; readonly found: Beside; readonly titles: readonly [string, string]; readonly now: string; readonly gaps: readonly [Gap | 'reading' | undefined, Gap | 'reading' | undefined]; /** The clusters of both. */ readonly of: ReadonlyArray<Cluster | undefined>; readonly connect: Fleet['connect']; readonly retry: () => void };
function Differences({ objectGlyph, found, titles, now, gaps, of, connect, retry }: DifferencesProps) {
  const [refused, refuse] = useState<string>(), [names, showNames] = useState(false), { last } = found, missing = gaps.flatMap((gap, at) => gap && gap !== 'reading' ? [{ ...gap, title: titles[at], identity: of[at]?.connection.identity }] : []);
  const press = (id: string) => { refuse(undefined); void connect(id).then(answer => { if (!answer.ok && !answer.cancelled) refuse(answer.reason); }); };
  const lines = <>
    {missing.map(({ title, identity, face: word, away }) => { const busy = !!away && (away.connection.busy !== undefined || away.connection.state === 'connecting');
      return <Stack key={title} direction="row" align="center" gap={12}><ClusterName identity={identity}>{title}</ClusterName><Word face={word} />{away && <Button size="row" disabledReason={busy ? away.connection.word : undefined} onClick={() => { press(away.id); }}>Connect</Button>}</Stack>; })}
    {missing.length > 0 && refused !== undefined && <Status role="error">{refused}</Status>}
    {missing.length === 0 && found.state === 'failed' && <Stack direction="row" align="center" gap={12}><Status role="error">{found.why}</Status><Button size="row" onClick={retry}>Retry</Button></Stack>}
  </>, told = missing.length > 0 || found.state === 'failed';
  if (!last) return <SectionCard title="Differences" pad={told}>{told ? <Stack gap={8}>{lines}</Stack> : <LoadingBody label="Differences" columns={3} />}</SectionCard>;
  const { change, own, at } = last, values = valueOf(change.values), objects = change.objects && valueOf(change.objects);
  const partial = !values || !objects || objects.unidentified || change.withheld, old = found.state !== 'ready';
  const meta = [old && `${age(at, now)} ago`, values && `Values ${amount(values.settings)}`, objects && `Objects ${amount(objects.added + objects.removed + objects.differs)}`, objects && hooksOf(objects) > 0 && `Hooks ${amount(hooksOf(objects))}`].filter(Boolean).join(' · ');
  return <SectionCard title="Differences" meta={meta} actions={<>{found.state === 'reading' && <Status role="progress" motion="auto">Comparing</Status>}{missing.length === 0 && <IconButton size="row" icon="refresh" label="Compare again" onClick={retry} />}{own.count > 0 && <Button size="row" variant="ghost" pressed={names} onClick={() => { showNames(!names); }}>{plural(own.count, 'own name')}</Button>}{objects && <Marks added={objects.added} changed={objects.differs} removed={objects.removed} />}</>}>
    {(told || partial) && <Stack pad={12} gap={8}>
      {lines}
      {!values && <Stack direction="row" gap={8}><Text>Values</Text><Unknown word why={change.values.state === 'unknown' ? change.values.reason : undefined} /></Stack>}
      {(!objects || objects.unidentified) && <Stack direction="row" gap={8}><Text>Objects</Text><Unknown word why={!objects && change.objects?.state === 'unknown' ? change.objects.reason : 'Some documents were not compared'} /></Stack>}
      {change.withheld && <Status role="attention">Values withheld</Status>}
    </Stack>}
    {isSame(change) && <Stack pad={12}><Status role="healthy">Same</Status></Stack>}
    {(!isSame(change) || names) && <PlaceTable connection={{ objectGlyph }} change={change} titles={titles} own={{ ...own, open: names }} />}
  </SectionCard>;
}

/** The releases to compare with: those of the same chart first. */
function Picker({ first, fleet, rows, empty, choose, button, params, setParams }: CompareProps & { readonly first: Place | undefined; readonly empty: DataViewState; readonly choose: (row: FleetRow) => void; readonly button: ReactNode }) {
  const chart = rows.find(row => isAt(row, first))?.chart;
  const shown = useMemo(() => rows.filter(row => !isAt(row, first) && !row.removed).sort((a, b) => Number(b.chart === chart) - Number(a.chart === chart) || Number(b.name === first?.name) - Number(a.name === first?.name)), [rows, first?.cluster, first?.namespace, first?.name, chart]); // oxlint-disable-line react/exhaustive-deps
  const columns = useMemo((): readonly DataTableColumn<FleetRow>[] => [
    { id: 'name', header: 'Release', fit: 'id', text: row => row.name, cell: row => <Button size="row" variant="ghost" onClick={() => { choose(row); }}>{row.name}</Button> },
    { id: 'cluster', header: 'Cluster', fit: 'flex', lead: 22, text: row => row.clusterLabel, cell: row => <ClusterName identity={row.tile}>{row.clusterLabel}</ClusterName> },
    { id: 'namespace', header: 'Namespace', fit: 'flex', text: row => row.namespace, cell: row => row.namespace },
    { id: 'chart', header: 'Chart', fit: 'flex', text: row => chartOf(row), cell: row => chartOf(row) || <Unknown word /> },
  ], [choose]);
  return <Collection<FleetRow> label={first ? `Compare ${first.name} with` : 'Choose a release'} noun="release" plural="releases" searchLabel="Search releases" params={params} setParams={setParams}
    rows={shown} facets={facets} pinned={pinned} yields={['namespace']} status="" text={textIn} empty={empty} complete={isWhole(fleet)} table={{ columns, getRowKey: row => row.key, onRowActivate: choose, rowsAreImmutable: true }} end={button} />;
}
// The address of the page names two releases by `cluster` and `namespace` already.
const pinned = ['chart', 'inCluster'];
const facets: readonly Facet<FleetRow>[] = [{ id: 'chart', label: 'Chart', read: row => row.chart }, { id: 'inCluster', label: 'Cluster', read: row => row.clusterLabel }, { id: 'inNamespace', label: 'Namespace', read: row => row.namespace }];
const textIn = (row: FleetRow) => row.search;
