import { Button, DataTable, EmptyState, GraphCanvas, InspectorPanel, MiddleEllipsis, Notice, SegmentedControl, Text, TimeAxis, ToolbarToggle, Tree, tip, type CanvasEdge, type CanvasNode, type DataTableColumn, type GraphGroup, type GraphKind, type IconName, type TimeBand, type TimeInstant, type TreeNode } from '@omniviewdev/kit';
import { Fragment, useMemo, useRef, type ReactNode } from 'react';

import { hasState } from './contents';
import { coverageLine, homeOf, isUnanswered, match, nameOf, valueOf, whyNot, type Edge, type Member, type Neighbour, type ReleaseAct, type ReleaseFacts, type ReleaseViewProps, type Unanswered } from './facts';
import { edgeId, type Looked } from './looked';
import { lostFace, MemberInspector, NeighbourInspector, ReleaseInspector } from './inspector';
import { glyphOf, isFailing, isIssue, isPod, isWorkload, stateOf, rolloutOf, titleOf, podStatus, podTail, stateWidth, runsPod, releaseAmongOthers } from './objects';
import { Age, CopyRequest, NoContents, PodName, Unknown, Word } from './parts';
import { headFace } from './standing';
import styles from './views.module.css';
import { amount, accessRequest, attemptWord, nouns, plural, rev, revRange, type Face } from './words';

type Lens = 'ownership' | 'traffic' | 'placement';
const lenses: readonly { readonly value: Lens; readonly label: string; readonly icon: IconName }[] = [
  { value: 'ownership', label: 'Ownership', icon: 'folder-tree' }, { value: 'traffic', label: 'Traffic', icon: 'route' }, { value: 'placement', label: 'Placement', icon: 'map-pin' },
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

// ---- Ownership ----

type Owned = Omit<TreeNode, 'children'> & { readonly face?: Face | undefined; readonly children?: readonly Owned[] };
const RELEASE = 'release', HOOKS = 'hooks';
/** From this many objects of one kind with nothing under them and nothing wrong, the kind stands for them. */
const FOLD_AT = 8;
const childrenOf = (members: readonly Member[]) => {
  const owned = new Map<string, Member[]>();
  for (const member of members) if (member.relation === 'controller') owned.set(member.owner, [...owned.get(member.owner) ?? [], member]);
  return owned;
};
const wrong = (member: Member) => stateOf(member).role === 'error';
function ownership(facts: ReleaseFacts, problems: boolean): readonly Owned[] {
  const { connection, release, visual, head, deployed, members } = facts;
  const owned = childrenOf(members);
  const failing = (member: Member): boolean => isFailing(member) || (owned.get(member.id) ?? []).some(failing);
  const place = (member: Member): Owned => {
    const below = (owned.get(member.id) ?? []).filter(item => !problems || failing(item)).sort((a, b) => Number(wrong(b)) - Number(wrong(a)) || (templateOf(b) - templateOf(a)));
    const problem = valueOf(member.live)?.problem, state = stateOf(member);
    const detail = [member.relation === 'controller' && member.template && revRange(member.template), member.ref.namespace && member.ref.namespace !== homeOf(release) && `in ${member.ref.namespace}`,
      rolloutOf(member), isPod(member.ref) && (problem?.brief ?? problem?.title.split(': ')[0])].filter(Boolean).join(' · ');
    // Nobody asked for the state of this object. Its absence says so once, below the tree, and not on every row.
    const shown = member.live.state === 'unknown' && !member.live.word && member.relation !== 'hook' ? undefined : state;
    return { id: member.id, label: titleOf(member.ref), face: shown, detail: detail || undefined, visual: glyphOf(connection, member.ref), spoken: shown?.label, ...(below.length ? { children: below.map(place) } : {}) };
  };
  const roots = members.filter(item => item.relation === 'manifest' && (!problems || failing(item)));
  const rank = (member: Member) => owned.has(member.id) || isWorkload(member.ref) ? 0 : isIssue(member) ? 1 : 2;
  const alone = new Map<string, Member[]>();
  for (const root of roots) if (!owned.has(root.id) && !failing(root)) alone.set(root.ref.kind, [...alone.get(root.ref.kind) ?? [], root]);
  const folds = new Set([...alone].filter(([, list]) => list.length >= FOLD_AT).map(([kind]) => kind));
  const jobs = members.filter(item => item.relation === 'hook' && (!problems || failing(item)));
  const orphans = members.filter(item => item.relation === 'controller' && !members.some(above => above.id === item.owner) && (!problems || failing(item)));
  const tree: Owned[] = [
    ...[...roots].filter(root => !(folds.has(root.ref.kind) && alone.get(root.ref.kind)!.includes(root))).sort((a, b) => rank(a) - rank(b)).map(place), ...orphans.map(place),
    ...[...folds].sort((a, b) => Number(isWorkload(alone.get(b)![0].ref)) - Number(isWorkload(alone.get(a)![0].ref)) || a.localeCompare(b)).map((kind): Owned => ({ id: `kind:${kind}`, label: kind, count: alone.get(kind)!.length, visual: glyphOf(connection, alone.get(kind)![0].ref), children: alone.get(kind)!.map(place) })),
    ...(jobs.length ? [{ id: HOOKS, label: 'Hooks', detail: rev(head.number), visual: { fallback: 'workflow' }, children: jobs.map((job): Owned => ({ ...place(job),
      detail: job.relation === 'hook' ? [job.hook.events, job.live.state === 'absent' && job.hook.status !== 'Not run' && 'removed'].filter(Boolean).join(' · ') : undefined })) } satisfies Owned] : []),
  ];
  if (!tree.length) return [];
  const status = deployed === undefined || deployed === head ? rev(head.number) : `${rev(deployed.number)} deployed · ${rev(head.number)} ${attemptWord(head.status)}`;
  const own = headFace(facts);
  return [{ id: RELEASE, label: `Release ${release.name}`, face: own, spoken: own.label, detail: status, visual: releaseAmongOthers(connection, visual), emphasis: 'strong', children: tree }];
}
const templateOf = (member: Member) => member.relation === 'controller' ? member.template?.[1] ?? 0 : 0;
const branches = (rows: readonly Owned[]): Owned[] => rows.flatMap(row => row.children ? [row, ...branches(row.children)] : []);
/** Everything is open except a group that stands for many, unless it holds what is selected, and a ready set of Pods beside one that is not. */
function opensItself(row: Owned, siblings: ReadonlyMap<string, number>, selected: string | undefined) {
  if (row.id.startsWith('kind:')) return !!row.children?.some(child => child.id === selected);
  return (siblings.get(row.id) ?? 1) === 1 || !!row.children?.some(child => child.face?.role !== 'healthy');
}
const trailing = ({ face: shown }: Owned): ReactNode => shown && <span className={styles.state}><Word face={shown} /></span>;

type Lensed = { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly problems: boolean; readonly selected: string | undefined; readonly select: (id: string | undefined) => void };
function Ownership({ facts, act, problems, selected, select, opened, onOpened }: Lensed & Pick<TopologyProps, 'opened' | 'onOpened'>) {
  const { members, release } = facts;
  const nodes = useMemo(() => ownership(facts, problems), [facts, problems]);
  const open = useMemo(() => {
    const siblings = new Map([...childrenOf(members).values()].flatMap(list => list.map(item => [item.id, list.length] as const)));
    return new Set(branches(nodes).filter(row => problems || (opened[row.id] ?? opensItself(row, siblings, selected))).map(row => row.id));
  }, [nodes, opened, problems, members, selected]);
  if (!members.length) return <NoContents title="Ownership" facts={facts} />;
  if (!nodes.length) return <EmptyState icon="circle-check" title="No problems" hint={coverageLine(facts) || undefined} />;
  return <Tree<Owned> label={`Ownership of ${release.name}`} nodes={nodes} open={open} selected={selected} onSelect={select} trailing={trailing}
    onOpenChange={next => { onOpened({ ...opened, ...Object.fromEntries(branches(nodes).filter(row => next.has(row.id) !== open.has(row.id)).map(row => [row.id, next.has(row.id)])) }); }}
    onActivate={id => { openIf(members.find(item => item.id === id), act); }} />;
}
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
function Placement({ facts, act, problems, selected, select }: Lensed) {
  const { members, now, pods: looked } = facts;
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
    { id: 'node', header: 'Node', fit: 'flex', text: pod => nodeWord(nodeOf(pod)), keepEnd: () => 6, cell: pod => nodeOf(pod) ? <span {...tip(nodeOf(pod))}><MiddleEllipsis tail={6}>{nodeWord(nodeOf(pod))}</MiddleEllipsis></span> : <Text tone="muted">Not scheduled</Text> },
    { id: 'pod', header: 'Pod', fit: 'id', text: pod => pod.ref.name, keepEnd: podTail, cell: pod => <PodName pod={pod} to={act.link.object?.(pod)} /> },
    { id: 'status', header: 'Status', fit: 'fixed', width: stateWidth(pods, 196), cell: pod => <Word face={podStatus(pod)} /> },
    { id: 'age', header: 'Age', fit: 'fixed', width: 72, cell: pod => { const at = valueOf(pod.live)?.created; return at ? <Age at={at} now={now} /> : ''; } },
  ], [act, now, nodeWord, pods, zoned]);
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

// ---- Traffic ----

const kinds = {
  route: { label: 'Route', hue: 'cyan', glyph: 'globe' }, service: { label: 'Service', hue: 'cyan', glyph: 'network' }, pod: { label: 'Pod', hue: 'blue', glyph: 'box' },
} satisfies Record<string, GraphKind>;
/** What tells a Pod from its siblings. The ordinal of a StatefulSet's Pod says nothing alone. */
const ownPart = (pod: string) => pod.split('-').slice(/-\d{1,3}$/.test(pod) ? -2 : -1).join('-');
function traffic({ connection, members, neighbours }: ReleaseFacts, edges: readonly Edge[]) {
  const all = [...members, ...neighbours], byId = new Map(all.map(item => [item.id, item]));
  const tierOf = (member: Member | Neighbour) => isPod(member.ref) ? 2 : member.ref.kind === 'Service' ? 1 : 0;
  const used = new Set(edges.flatMap(({ from, to }) => [from, to]));
  const nodes = all.filter(item => used.has(item.id) || item.ref.kind === 'Service' && item.relation === 'manifest').map((item): CanvasNode => {
    const tier = tierOf(item), kind = (['route', 'service', 'pod'] as const)[tier], stale = item.live.state === 'stale';
    const state = valueOf(item.live)?.state ?? stateOf(item);
    return { id: item.id, kind, label: tier === 2 ? ownPart(item.ref.name) : item.ref.name, tier, step: tier, visual: glyphOf(connection, item.ref), state: stale ? 'last-seen' : item.live.state === 'denied' ? 'unknown' : 'present', stateLabel: state.label,
      fold: { dock: false, stackAt: 12 }, ...(item.relation === 'neighbour' && item.of ? { groupId: item.of } : {}), ...(stale ? { reason: `Last: ${state.label}` } : state.role === 'info' || state.role === 'stopped' ? { reason: state.label } : { status: { role: state.role, label: state.label } }) };
  });
  const lines = edges.filter(({ from, to }) => byId.has(from) && byId.has(to)).map((edge): CanvasEdge => ({ id: edgeId(edge), from: edge.from, to: edge.to, label: edge.kind === 'routes' ? 'routes to' : 'selects', role: 'flow', state: byId.get(edge.to)!.live.state === 'stale' ? 'last-seen' : 'present' }));
  const groups = [...new Set(neighbours.flatMap(item => item.of ?? []))].map((id): GraphGroup => ({ id, label: id, kind: 'ownership' }));
  return { nodes, groups, edges: lines, lanes: [{ tier: 0, label: 'Routes' }, { tier: 1, label: 'Services' }, { tier: 2, label: 'Pods' }].filter(({ tier }) => nodes.some(node => node.tier === tier)) };
}
/** `3/4 ready · 2 Services · 1 without Pods` */
function trafficLine({ members }: ReleaseFacts, edges: readonly Edge[]) {
  const services = members.filter(item => item.ref.kind === 'Service' && item.relation === 'manifest');
  // A Service that says how many Pods stand behind it is believed before the Pods that are listed: a list can be shorter.
  const counted = members.flatMap(item => valueOf(item.live)?.endpoints ?? []), selecting = edges.filter(edge => edge.kind === 'selects');
  const pods = new Set(selecting.map(edge => edge.to)), from = new Set(selecting.map(edge => edge.from));
  const ready = counted.length ? counted.reduce((sum, item) => sum + item.ready, 0) : members.filter(item => pods.has(item.id) && valueOf(item.live)?.pod?.ready).length;
  const total = counted.length ? ready + counted.reduce((sum, item) => sum + item.notReady, 0) : pods.size;
  const empty = counted.length ? counted.filter(item => !item.ready && !item.notReady).length : services.filter(item => !from.has(item.id)).length;
  return [`${amount(ready)}/${amount(total)} ready`, plural(Math.max(services.length, from.size), 'Service'), empty > 0 && `${amount(empty)} without Pods`].filter(Boolean).join(' · ');
}
/** A Service with Pods behind it is an answer, also where none of them can be named. */
const isBacked = ({ live }: Member) => valueOf(live)?.endpoints !== undefined;
/** Somebody looked, and no route and no Service leads anywhere. */
const NoTraffic = ({ facts: { members, pods } }: { readonly facts: ReleaseFacts }) => pods.state === 'known' && !members.some(runsPod)
  ? <EmptyState icon="route" title="No Pods" /> : <EmptyState icon="route" title="No traffic" />;
/** `Routes in team-b`, where the other namespaces have an answer. */
const Gaps = ({ facts: { routes, services } }: { readonly facts: ReleaseFacts }) => [...routes.map(gap => ({ kind: 'Routes', ...gap })), ...services.map(gap => ({ kind: 'Services', ...gap }))].map(({ kind, namespace, why }) =>
  <Fragment key={`${kind}/${namespace ?? ''}`}><Text tone="muted">{namespace ? `${kind} in ${namespace}` : kind}</Text><Unknown word why={whyNot(why)} /></Fragment>);
/** Kit takes back the card when it gives a connection, and the other way round. Both have one address here, so one press is one change. */
function usePress(select: (id: string | undefined) => void) {
  const pressed = useRef<{ id?: string | undefined }>(undefined);
  return (id: string | undefined) => {
    if (!pressed.current) {
      pressed.current = {};
      queueMicrotask(() => { const last = pressed.current?.id; pressed.current = undefined; select(last); });
    }
    if (id !== undefined) pressed.current.id = id;
  };
}
function EdgeInspector({ edge, lost, facts: { members, neighbours } }: { readonly edge: Edge; readonly lost?: Looked['lost']; readonly facts: ReleaseFacts }) {
  const end = (id: string) => { const member = [...members, ...neighbours].find(item => item.id === id); return member ? titleOf(member.ref) : id; };
  return <InspectorPanel title="Connection" icon="link" status={lost && lostFace(lost)} meta={edge.kind === 'routes' ? 'Routes to' : 'Selects'} rows={[{ label: 'From', value: end(edge.from) }, { label: 'To', value: end(edge.to) }, { label: 'Field', value: edge.field, mono: true }]} />;
}

// ---- The view ----

/** What could not be read is not a problem, and it is not the absence of one. */
const tally = (count: number, one: string, problems: number, unread: number, moving: number) => `${plural(count, one)}, ${problems > 0 ? plural(problems, 'problem') : unread > 0 ? `${unread} unknown` : moving > 0 ? `${moving} in progress` : 'no problems'}`;
const moving = (members: readonly Member[]) => members.filter(item => item.relation !== 'hook' && valueOf(item.live)?.state.role === 'progress').length;
/** The first thing to look at: what the health names, then a failed hook, then what runs the Pods. */
function firstOf({ health, members }: ReleaseFacts): string {
  return valueOf(health)?.failing[0] ?? members.find(item => item.relation === 'hook' && item.hook.status === 'Failed')?.id ?? members.find(item => item.relation === 'manifest' && isWorkload(item.ref))?.id ?? RELEASE;
}

export function Topology({ facts, act, params, looked, time, extra, opened, onOpened }: TopologyProps) {
  const { members, neighbours, coverage, health, head } = facts;
  const edges = valueOf(facts.traffic);
  const pods = members.filter(runsPod);
  const wanted = lenses.find(item => item.value === params.lens)?.value;
  const onExtra = extra && (params.lens === extra.value || (extra.first && !params.lens)) ? extra : undefined;
  const lens: Lens = wanted ?? 'ownership';
  const problems = params.problems === '1';
  // One address for what is looked at, in every tab: an object, a group of the tree or a connection.
  const { on } = params, select = (id: string | undefined) => { act.setParams({ on: id }); };
  const pick = usePress(select);
  const failing = members.filter(isFailing);
  // Of a chain from a Deployment down to its Pod, the Pod is the one problem.
  const count = failing.filter(item => isPod(item.ref) || item.relation === 'hook' || !failing.some(other => other.relation === 'controller' && isBelow(other, item, members))).length;
  const scene = useMemo(() => lens === 'traffic' && edges && (edges.length || members.some(isBacked)) ? traffic(facts, edges) : undefined, [lens, edges, facts, members]);
  const lost = looked?.lost, seen = lost && looked.object, seenHere = seen && (seen.relation !== 'neighbour' || lens === 'traffic') ? seen : undefined, seenLine = lost && lens === 'traffic' ? looked.edge : undefined;
  // Under the name of one that is gone there can be another. Nobody chose that one.
  const chosen = !lost && on !== undefined && (on === RELEASE || on === HOOKS || on.startsWith('kind:') || members.some(item => item.id === on) || (lens === 'traffic' && neighbours.some(item => item.id === on))) ? on : undefined;
  const focus = chosen ?? (lens === 'traffic' && !failing.length ? edges?.find(item => item.kind === 'selects')?.from : undefined) ?? firstOf(facts);
  const member = seenHere ? seenHere.relation === 'neighbour' ? undefined : seenHere : members.find(item => item.id === focus);
  const neighbour = seenHere?.relation === 'neighbour' ? seenHere : neighbours.find(item => item.id === focus);
  const line = seenLine ?? (lens === 'traffic' ? edges?.find(item => edgeId(item) === on) : undefined);
  const marked = lost ? undefined : focus;
  const past = time?.past !== undefined, gap = valueOf(facts.pods)?.gap;
  const [refused] = coverage.denied;
  const stored = members.length > 0 && isUnanswered(health) && health.state !== 'denied' && !hasState(members);
  return <section className={styles.fill} data-tall="" aria-label="Release topology">
    <div className={styles.lane}>
      <SegmentedControl<string> label="Question" value={onExtra?.value ?? lens} onValueChange={next => { act.setParams({ lens: next }); }}
        options={[...lenses, ...(extra ? [{ value: extra.value, label: extra.label, icon: extra.icon }] : [])]} />
      {!onExtra && !stored && (lens === 'ownership' || (lens === 'placement' && pods.length > 0)) && <div className={styles.group}>
        <ToolbarToggle label="Only problems" icon="list-filter" pressed={problems} onPressedChange={pressed => { act.setParams({ problems: pressed ? '1' : undefined }); }} />
        <Text>{lens === 'ownership' ? tally(members.length, 'resource', count, members.filter(item => item.relation !== 'hook' && (item.live.state === 'denied' || (item.live.state === 'unknown' && item.live.word !== undefined))).length, moving(members)) : tally(pods.length, 'Pod', pods.filter(isFailing).length, 0, moving(pods))}</Text>
      </div>}
      {stored && <><Text>{plural(members.length, 'resource')}</Text><Unknown word why={isUnanswered(health) ? whyNot(health) : undefined} /></>}
      <div className={styles.push}>
        {time && <SegmentedControl label="Time" value={past ? 'past' : 'live'} onValueChange={value => { time.onChange(value === 'live' ? undefined : time.opensAt); }} options={[{ value: 'live', label: 'Live' }, { value: 'past', label: 'Past' }]} />}
      </div>
    </div>
    {time?.gap && <Notice tone="warning" title={time.gap.title}>{time.gap.text}</Notice>}
    {onExtra ? onExtra.lane : scene && edges ? <div className={styles.group}><Text>{trafficLine(facts, edges)}</Text><Gaps facts={facts} /></div>
      : lens === 'placement' && pods.length ? <div className={styles.group}><Text>{placementLine(facts)}</Text>{gap && <Unknown word why={whyNot(gap)} />}</div> : null}
    <div className={styles.split}>
      <div className={styles.view}>
        {onExtra ? onExtra.view
          : lens === 'ownership' ? <Ownership facts={facts} act={act} problems={problems} selected={marked} select={select} opened={opened} onOpened={onOpened} />
          : lens === 'placement' ? <Placement facts={facts} act={act} problems={problems} selected={marked} select={select} />
          : scene ? <GraphCanvas state="ready" label={`Traffic to ${facts.release.name}`} layout="flow" direction="right" kinds={kinds} nouns={nouns} {...scene} animate={!past} time={time?.gap ? 'gap' : past ? 'past' : 'live'}
            // Kit keeps the camera while a graph changes. A new number of Pods is a new drawing, so none of them lands outside it.
            fit={`traffic:${scene.nodes.length}`} selectedId={chosen} selectedEdgeId={line && on} onSelect={pick} onSelectEdge={pick} onActivate={id => { openIf([...members, ...neighbours].find(item => item.id === id), act); }} />
          : match(facts.traffic, {
            known: () => <NoTraffic facts={facts} />, stale: () => <NoTraffic facts={facts} />, absent: () => <NoTraffic facts={facts} />,
            denied: needs => <NotAnswered fact={{ state: 'denied', needs }} what="Traffic" facts={facts} act={act} />, unknown: reason => <NotAnswered fact={{ state: 'unknown', reason }} what="Traffic" facts={facts} act={act} /> })}
      </div>
      <aside className={styles.inspector} aria-label="Selected resource">
        {onExtra ? onExtra.inspector : line ? <EdgeInspector edge={line} lost={seenLine && lost} facts={facts} />
          : member ? <MemberInspector key={member.id} member={member} lost={seenHere && lost} facts={facts} act={act} />
          : neighbour ? <NeighbourInspector key={neighbour.id} neighbour={neighbour} lost={seenHere && lost} facts={facts} act={act} />
          : focus === HOOKS ? <InspectorPanel title="Hooks" icon="workflow" meta={rev(head.number)} rows={members.flatMap(item => item.relation === 'hook' ? [{ label: item.ref.name, value: item.hook.status }] : [])} />
          : <ReleaseInspector facts={facts} act={act} />}
      </aside>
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
function isBelow(low: Member, high: Member, members: readonly Member[]): boolean {
  let at: Member | undefined = low;
  while (at?.relation === 'controller') { const owner: string = at.owner; if (owner === high.id) return true; at = members.find(item => item.id === owner); }
  return false;
}
