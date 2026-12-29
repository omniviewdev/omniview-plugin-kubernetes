import { Button, DataTable, EmptyState, FieldPath, InspectorPanel, KeyValue, Notice, SegmentedControl, Text, TimeAxis, tip, type DataTableColumn, type IconName, type TimeBand, type TimeInstant } from '@omniviewdev/kit';
import { Fragment, useMemo, useState, type ReactNode } from 'react';

import { hasState } from './contents';
import { coverageLine, isUnanswered, match, nameOf, valueOf, whyNot, type Edge, type Member, type Neighbour, type ReleaseAct, type ReleaseFacts, type ReleaseViewProps, type Unanswered } from './facts';
import { edgeId, type Looked } from './looked';
import { Hooks } from './hooks';
import { lostFace, MemberInspector, NeighbourInspector, ReleaseInspector } from './inspector';
import { isFailing, isWorkload, podStatus, podTail, stateWidth, runsPod } from './objects';
import { Age, CopyRequest, Unknown, Word } from './parts';
import { isGroup, OutlineTools, Ownership, ProblemsToggle, RELEASE, useOutline } from './ownership';
import { isFold, LISTED_FROM, pathLine, pathOf, rootOf } from './path';
import { Connections, FoldInspector, PathGraph, PathList } from './pathMap';
import { linkTo, Named, nodeRef, Ref, useLinks, type LinkOf } from './refs';
import styles from './views.module.css';
import { amount, accessRequest, isHookTrouble, plural } from './words';

type Lens = 'ownership' | 'path' | 'placement' | 'hooks';
const lenses: readonly { readonly value: Lens; readonly label: string; readonly icon: IconName }[] = [
  { value: 'ownership', label: 'Ownership', icon: 'folder-tree' }, { value: 'path', label: 'Path', icon: 'route' }, { value: 'placement', label: 'Placement', icon: 'map-pin' }, { value: 'hooks', label: 'Hooks', icon: 'workflow' },
];

/** One more question about the release that its owner can answer, such as how a run of it goes. It stands with the others and shares their place and their clock. */
export type ExtraLens = {
  readonly value: string; readonly label: string; readonly icon: IconName;
  /** Opens by itself, before a person chose a question. */
  readonly first: boolean;
  readonly lane?: ReactNode; readonly view: ReactNode; readonly inspector: ReactNode;
};
/** Earlier moments, for an owner that has watched. The owner gives the facts of the moment; the view only moves it. */
export type TimeControl = {
  /** Undefined: now. */
  readonly past: TimeInstant | undefined; readonly onChange: (at: TimeInstant | undefined) => void;
  /** Where the first step into the past lands. */
  readonly opensAt: TimeInstant;
  readonly range: { readonly from: TimeInstant; readonly to: TimeInstant }; readonly now: TimeInstant; readonly bands: readonly TimeBand[];
  readonly changeAt: (at: TimeInstant, direction: 'next' | 'previous') => TimeInstant | undefined;
  /** Set while the moment shown was not observed. */
  readonly gap?: { readonly title: string; readonly text: string } | undefined;
};
type TopologyProps = ReleaseViewProps & {
  readonly looked?: Looked | undefined;
  readonly time?: TimeControl | undefined; readonly extra?: ExtraLens | undefined;
  /** What a person opened or closed, when the owner keeps it across the tabs. */
  readonly opened: Readonly<Record<string, boolean>>; readonly onOpened: (opened: Readonly<Record<string, boolean>>) => void;
};

const openIf = (member: Member | Neighbour | undefined, act: ReleaseAct) => { if (member && act.link.object?.(member)) act.openObject?.(member); };

// ---- Placement ----

const zoneOf = (pod: Member) => valueOf(pod.live)?.pod?.zone ?? '', nodeOf = (pod: Member) => valueOf(pod.live)?.pod?.node ?? '';
/** The question has no answer because nobody could look, or nobody has looked yet. That is never the same as nothing. */
function NotAnswered({ fact, what, facts, act }: { readonly fact: Unanswered; readonly what: string; readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  if (fact.state !== 'denied') return <div className={styles.message}><EmptyState icon="circle-help" title={`${what} unknown`} hint={whyNot(fact)} /></div>;
  return <div className={styles.message}>
    <EmptyState icon="lock" title={`No access to ${what === 'Pods' ? 'Pods' : what.toLowerCase()}`} hint={whyNot(fact)} />
    <CopyRequest copy={act.copy} text={accessRequest(facts.connection.label, fact.needs, `It shows the ${what.toLowerCase()} of ${nameOf(facts.release)}.`)} />
  </div>;
}

/** The names of nodes without the domain that all of them share: `ip-10-0-12-134` of `ip-10-0-12-134.eu-west-1.compute.internal`. */
function nodeWords(nodes: readonly string[]) {
  const domains = new Set(nodes.filter(Boolean).map(node => node.slice(node.indexOf('.') + 1 || node.length)));
  return (node: string) => domains.size === 1 && node.includes('.') ? node.slice(0, node.indexOf('.')) : node;
}
type PlacementProps = { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly problems: boolean; readonly selected: string | undefined; readonly select: (id: string) => void };
function Placement({ facts, act, problems, selected, select }: PlacementProps) {
  const { members, now, pods: looked, connection } = facts;
  const pods = useMemo(() => members.filter(runsPod), [members]);
  const zoned = pods.some(zoneOf);
  // The node with a failing Pod comes first, and its failing Pod before the others.
  const rows = useMemo(() => {
    const trouble = new Map<string, number>();
    for (const pod of pods) if (isFailing(pod)) trouble.set(nodeOf(pod), (trouble.get(nodeOf(pod)) ?? 0) + 1);
    return pods.filter(pod => !problems || isFailing(pod)).sort((a, b) => (trouble.get(nodeOf(b)) ?? 0) - (trouble.get(nodeOf(a)) ?? 0) || zoneOf(a).localeCompare(zoneOf(b)) || nodeOf(a).localeCompare(nodeOf(b)) || Number(isFailing(b)) - Number(isFailing(a)));
  }, [pods, problems]);
  const nodeWord = useMemo(() => nodeWords(pods.map(nodeOf)), [pods]);
  const columns = useMemo((): readonly DataTableColumn<Member>[] => [
    ...(zoned ? [{ id: 'zone', header: 'Zone', fit: 'fixed', width: 96, cell: zoneOf } satisfies DataTableColumn<Member>] : []),
    { id: 'node', header: 'Node', fit: 'flex', lead: 22, text: pod => nodeWord(nodeOf(pod)), keepEnd: () => 6, cell: pod => nodeOf(pod) ? <span {...tip(nodeOf(pod))}><Named connection={connection} of={nodeRef(nodeOf(pod))} to={linkTo(act, nodeRef(nodeOf(pod)))} tail={6}>{nodeWord(nodeOf(pod))}</Named></span> : <Text tone="muted">Not scheduled</Text> },
    { id: 'pod', header: 'Pod', fit: 'id', lead: 22, text: pod => pod.ref.name, keepEnd: podTail, cell: pod => <Named connection={connection} of={pod.ref} to={act.link.object?.(pod)} tail={podTail()} /> },
    { id: 'status', header: 'Status', fit: 'fixed', width: stateWidth(pods, 196), cell: pod => <Word face={podStatus(pod)} /> },
    { id: 'age', header: 'Age', fit: 'fixed', width: 72, cell: pod => { const at = valueOf(pod.live)?.created; return at ? <Age at={at} now={now} /> : ''; } },
  ], [act, connection, now, nodeWord, pods, zoned]);
  if (!pods.length && isUnanswered(looked)) return <NotAnswered fact={looked} what="Pods" facts={facts} act={act} />;
  if (!rows.length) return <EmptyState icon="map-pin" title={pods.length ? 'No problems' : 'No Pods'} />;
  return <DataTable label="Pods by zone and node" rows={rows} columns={columns} getRowKey={pod => pod.id} groupStart={pod => rows.find(item => nodeOf(item) === nodeOf(pod)) === pod}
    onRowActivate={pod => { select(pod.id); }} onRowFocus={pod => { if (pod && pod.id !== selected) select(pod.id); }} />;
}
function placementLine({ members, pods: looked }: ReleaseFacts) {
  const pods = members.filter(runsPod), placed = pods.filter(nodeOf), read = valueOf(looked);
  const count = (of: readonly string[], one: string) => plural(new Set(of.filter(Boolean)).size, one);
  const budgets = members.flatMap(item => valueOf(item.live)?.keeps ?? []), total = read?.total || pods.length;
  return [total > pods.length && `${plural(total, 'Pod')} · ${amount(pods.length)} listed`, placed.length > 0 && count(placed.map(nodeOf), 'node'), placed.some(zoneOf) && count(placed.map(zoneOf), 'zone'),
    placed.length < pods.length && `${amount(pods.length - placed.length)} not scheduled`, budgets.length === 1 && `min ${budgets[0]} available`].filter(Boolean).join(' · ');
}

// ---- Path ----

/** Somebody looked, and there is nothing that runs or that leads anywhere. */
const NoPath = () => <EmptyState icon="route" title="No workloads" />;
/** `Routes in team-b`, where the other namespaces have an answer. */
const Gaps = ({ facts: { routes, services, needs } }: { readonly facts: ReleaseFacts }) => [...routes.map(gap => ({ kind: 'Routes', ...gap })), ...services.map(gap => ({ kind: 'Services', ...gap })), ...needs.map(gap => ({ kind: 'Needs', ...gap }))].map(({ kind, namespace, why }) =>
  <Fragment key={`${kind}/${namespace ?? ''}`}><Text tone="muted">{namespace ? `${kind} in ${namespace}` : kind}</Text><Unknown word why={whyNot(why)} /></Fragment>);
function EdgeInspector({ edge, lost, linkOf, facts: { members, neighbours, connection } }: { readonly linkOf: LinkOf; readonly edge: Edge; readonly lost?: Looked['lost']; readonly facts: ReleaseFacts }) {
  const end = (id: string) => { const member = [...members, ...neighbours].find(item => item.id === id); return member ? <Ref connection={connection} of={member.ref} to={linkOf(id)} /> : id; };
  return <InspectorPanel title="Connection" icon="link" status={lost && lostFace(lost)} meta={{ routes: 'Routes to', selects: 'Selects', needs: 'Needs' }[edge.kind]} notice={edge.fault ? { tone: 'error', title: edge.fault, message: '' } : undefined}>
    <KeyValue rows={[{ label: 'From', value: end(edge.from) }, { label: 'To', value: end(edge.to) }, { label: 'Proof', value: edge.named ? 'Named' : 'Declared' }, { label: 'Field', value: <FieldPath path={edge.field} /> }]} />
  </InspectorPanel>;
}

// ---- The view ----

/** The first thing to look at: what the health names, then a failed hook, then what runs the Pods. */
function firstOf({ health, members }: ReleaseFacts): string {
  return valueOf(health)?.failing[0] ?? members.find(item => item.relation === 'hook' && isHookTrouble(item.hook.status))?.id ?? members.find(item => item.relation === 'manifest' && isWorkload(item.ref))?.id ?? RELEASE;
}

export function Topology({ facts, act, params, looked, time, extra, opened, onOpened }: TopologyProps) {
  const { members, neighbours, coverage, health } = facts;
  const edges = valueOf(facts.path);
  const pods = members.filter(runsPod), linkOf = useLinks(facts, act);
  const hooks = members.filter(item => item.relation === 'hook').length;
  const wanted = lenses.find(item => item.value === params.lens && (item.value !== 'hooks' || hooks > 0))?.value, outline = useOutline(facts, params);
  const onExtra = extra && (params.lens === extra.value || (extra.first && !params.lens)) ? extra : undefined;
  const lens: Lens = wanted ?? 'ownership';
  const problems = params.problems === '1';
  // One address for what is looked at, in every tab: an object, a group of the tree or a connection.
  const { on } = params, select = (id: string | undefined) => { act.setParams({ on: id }); };
  const lost = looked?.lost, seen = lost && looked.object, seenHere = seen && (seen.relation !== 'neighbour' || lens === 'path') ? seen : undefined, seenLine = lost && lens === 'path' ? looked.edge : undefined;
  // Under the name of one that is gone there can be another. Nobody chose that one.
  const chosen = !lost && on !== undefined && (isGroup(on) || (lens === 'path' && isFold(on)) || members.some(item => item.id === on) || (lens === 'path' && neighbours.some(item => item.id === on))) ? on : undefined;
  const byId = useMemo(() => new Map(members.map(item => [item.id, item])), [members]);
  // What the path begins with is chosen once. An answer that comes later moves nothing under a person who reads.
  const [begun, setBegun] = useState<string>(), kept = lens === 'path' && !chosen && begun !== undefined && [...members, ...neighbours].some(item => item.id === begun) ? begun : undefined;
  // A Pod stands on the card of what runs it.
  const first = chosen ?? kept ?? firstOf(facts), root = rootOf(first, byId);
  const map = useMemo(() => lens === 'path' && edges ? pathOf(facts, edges, { selected: root }) : undefined, [lens, facts, edges, root]);
  // Every workload can be well while its path is broken.
  const placed = map && !chosen && !kept && !valueOf(health)?.failing.length ? map.strands.flatMap(({ cells }) => Object.values(cells).flat()) : [];
  const broken = placed.find(id => map?.nodes.get(id)?.tone === 'error') ?? placed.find(id => map?.nodes.get(id)?.tone === 'attention');
  const focus = broken ?? first, card = broken ?? root;
  if (map && !chosen && !lost && begun !== focus) setBegun(focus);
  const [asList, setAsList] = useState<boolean>(), listed = asList ?? (map !== undefined && map.nodes.size > LISTED_FROM);
  const hook = lens === 'hooks' && !lost ? members.find(item => item.id === on && item.relation === 'hook') : undefined;
  const member = seenHere ? seenHere.relation === 'neighbour' ? undefined : seenHere : members.find(item => item.id === focus);
  const neighbour = seenHere?.relation === 'neighbour' ? seenHere : neighbours.find(item => item.id === focus);
  const line = seenLine ?? (lens === 'path' ? edges?.find(item => edgeId(item) === on) : undefined);
  const open = (id: string) => { openIf([...members, ...neighbours].find(item => item.id === id), act); };
  const near = lens === 'path' && edges && !lost ? <Connections key={card} facts={facts} edges={edges} id={card} select={select} /> : undefined;
  const fold = map?.nodes.get(focus);
  const marked = lost ? undefined : focus;
  const past = time?.past !== undefined, gap = valueOf(facts.pods)?.gap;
  const [refused] = coverage.denied;
  const stored = members.length > 0 && isUnanswered(health) && health.state !== 'denied' && !hasState(members);
  return <section className={styles.fill} data-tall="" aria-label="Release topology">
    <div className={styles.lane}>
      <SegmentedControl<string> label="Question" value={onExtra?.value ?? lens} onValueChange={next => { act.setParams({ lens: next }); }}
        options={[...lenses.flatMap(item => item.value !== 'hooks' ? [item] : hooks ? [{ ...item, count: hooks }] : []), ...(extra ? [{ value: extra.value, label: extra.label, icon: extra.icon }] : [])]} />
      {onExtra ? null : lens === 'ownership' && members.length > 0 ? <OutlineTools facts={facts} act={act} params={params} outline={outline} />
        : lens === 'placement' && pods.length > 0 ? <ProblemsToggle members={pods} pressed={problems} setParams={act.setParams} /> : null}
      {stored && <Unknown word why={isUnanswered(health) ? whyNot(health) : undefined} />}
      <div className={styles.push}>
        {time && <SegmentedControl label="Time" value={past ? 'past' : 'live'} onValueChange={value => { time.onChange(value === 'live' ? undefined : time.opensAt); }} options={[{ value: 'live', label: 'Live' }, { value: 'past', label: 'Past' }]} />}
      </div>
    </div>
    {time?.gap && <Notice tone="warning" title={time.gap.title}>{time.gap.text}</Notice>}
    {onExtra ? onExtra.lane : lens === 'path' && edges ? <div className={styles.group}><Text>{pathLine(facts)}</Text>{map && map.broken > 0 && <Word face={{ role: 'error', label: `${amount(map.broken)} broken` }} />}<Gaps facts={facts} />
        {map && map.nodes.size > 0 && <div className={styles.push}><SegmentedControl label="View" value={listed ? 'list' : 'map'} onValueChange={next => { setAsList(next === 'list'); }} options={[{ value: 'map', label: 'Map', icon: 'waypoints' }, { value: 'list', label: 'List', icon: 'list' }]} /></div>}</div>
      : lens === 'placement' && pods.length ? <div className={styles.group}><Text>{placementLine(facts)}</Text>{gap && <Unknown word why={whyNot(gap)} />}</div> : null}
    <div className={styles.split} data-alone={(lens === 'hooks' && !onExtra && !hook) || undefined}>
      <div className={styles.view}>
        {onExtra ? onExtra.view
          : lens === 'ownership' ? <Ownership facts={facts} outline={outline} selected={marked} select={select} open={open} opened={opened} onOpened={onOpened} />
          : lens === 'hooks' ? <Hooks facts={facts} selected={hook?.id} select={select} />
          : lens === 'placement' ? <Placement facts={facts} act={act} problems={problems} selected={marked} select={select} />
          : edges && map ? !map.nodes.size ? <NoPath /> : listed ? <PathList facts={facts} edges={edges} select={select} open={open} /> : <PathGraph facts={facts} map={map} on={on} card={lost ? undefined : map.nodes.has(card) ? card : undefined} pod={marked} select={select} open={open} />
          : match(facts.path, { known: () => <NoPath />, stale: () => <NoPath />, absent: () => <NoPath />,
            denied: needs => <NotAnswered fact={{ state: 'denied', needs }} what="Path" facts={facts} act={act} />, unknown: reason => <NotAnswered fact={{ state: 'unknown', reason }} what="Path" facts={facts} act={act} /> })}
      </div>
      {(lens !== 'hooks' || onExtra || hook) && <aside className={styles.inspector} aria-label="Selected resource">
        {onExtra ? onExtra.inspector : line ? <EdgeInspector linkOf={linkOf} edge={line} lost={seenLine && lost} facts={facts} />
          : lens === 'hooks' && hook ? <MemberInspector key={hook.id} member={hook} facts={facts} act={act} onClose={() => { select(undefined); }} />
          : member ? <MemberInspector key={member.id} member={member} lost={seenHere && lost} facts={facts} act={act} beside={near} />
          : neighbour ? <NeighbourInspector key={neighbour.id} neighbour={neighbour} lost={seenHere && lost} facts={facts} act={act}>{near}</NeighbourInspector>
          : fold?.fold ? <FoldInspector node={fold} connection={facts.connection} select={select} />
          : <ReleaseInspector facts={facts} act={act} />}
      </aside>}
    </div>
    {time && past && <TimeAxis label="Time shown" size="compact" zone="utc" range={time.range} now={time.now} bands={time.bands} followLive={false} value={time.past}
      changeAt={time.changeAt} onCommit={(_, at) => { time.onChange(at === 'live' ? undefined : at); }} />}
    {!past && !onExtra && lens === 'ownership' && members.length > 0 && <div className={styles.lane}>
      <Text tone="muted">{coverageLine(facts)}</Text>
      {facts.pods.state === 'unknown' && !stored && <><Text tone="muted">Pods</Text><Unknown word why={facts.pods.reason} /></>}
      {refused && <Button size="compact" variant="ghost" icon="lock" onClick={() => { select(refused); }}>Show</Button>}
    </div>}
  </section>;
}
