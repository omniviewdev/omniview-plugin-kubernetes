import type { CanvasEdge, CanvasNode, GraphChip, GraphGroup, GraphKind, GraphLane, IconName } from '@omniviewdev/kit';

import { homeOf, valueOf, type Edge, type Member, type Neighbour, type ObjectId, type ObjectRef, type ReleaseFacts } from './facts';
import { edgeId } from './looked';
import { glyphOf, isFailing, isPod, isWorkload, stateOf } from './objects';
import { amount, plural, unseen } from './words';

// Who leads to what, from the entry of a request to what the app needs.

const LANES = ['Entry', 'Services', 'Workloads', 'Needs'];
const [ENTRY, SERVICE, WORKLOAD, NEED] = [0, 1, 2, 3];
const kind = (label: string, glyph: IconName): GraphKind => ({ label, hue: 'gray', glyph });
/** One hue for all of them: only trouble has a colour. */
export const pathKinds: Readonly<Record<string, GraphKind>> = {
  Ingress: kind('Ingress', 'globe'), Service: kind('Service', 'network'), Deployment: kind('Deployment', 'boxes'), StatefulSet: kind('StatefulSet', 'database'), DaemonSet: kind('DaemonSet', 'layers'), ReplicaSet: kind('ReplicaSet', 'layers'),
  ReplicationController: kind('ReplicationController', 'layers'), Job: kind('Job', 'workflow'), CronJob: kind('CronJob', 'clock'), Pod: kind('Pod', 'box'),
  ConfigMap: kind('ConfigMap', 'file-cog'), Secret: kind('Secret', 'key-round'), PersistentVolumeClaim: kind('PersistentVolumeClaim', 'hard-drive'), ServiceAccount: kind('ServiceAccount', 'user'),
};
/** From this many cards the list opens instead. */
export const LISTED_FROM = 250;
/** Needs of one kind that the same workloads have stand as one card from this many, and so do the parts that are well and that no entry leads to. */
const NEEDS_AT = 2, QUIET_AT = 6;
export const OTHERS = 'others';

type Path = { /** The cards that stand in the frame of the others. */ readonly others: ReadonlySet<string>; readonly nodes: readonly CanvasNode[]; readonly edges: readonly CanvasEdge[]; readonly groups: readonly GraphGroup[]; readonly lanes: readonly GraphLane[] };

const isEntry = ({ kind, group }: ObjectRef) => kind === 'Ingress' && group === 'networking.k8s.io';
const isService = ({ kind, group }: ObjectRef) => kind === 'Service' && group === '';
/** An object that nobody expects to be there any more is no part of a path. */
const isOver = ({ live }: Member | Neighbour) => live.state === 'absent' && !live.expected;

/** What a Pod belongs to, up to the object that the manifest names. */
export function rootOf(id: ObjectId, members: ReadonlyMap<ObjectId, Member>): ObjectId {
  let at = members.get(id);
  while (at?.relation === 'controller' && members.has(at.owner)) at = members.get(at.owner);
  return at?.id ?? id;
}

/** The first Pod that fails, under each workload. */
function troubles(members: readonly Member[]) {
  const byId = new Map(members.map(item => [item.id, item])), out = new Map<ObjectId, Member>();
  for (const pod of members) if (pod.relation === 'controller' && isPod(pod.ref) && isFailing(pod)) { const root = rootOf(pod.id, byId); if (!out.has(root)) out.set(root, pod); }
  return out;
}

/** What is well and has no entry, with what only such parts need. A few of them stand on their own. */
function quietOf(nodes: readonly CanvasNode[], edges: readonly Edge[], selected: string | undefined): ReadonlySet<string> {
  const byId = new Map(nodes.map(node => [node.id, node])), above = new Map<string, string>();
  const top = (id: string) => { let at = id; for (let next = above.get(at); next; next = above.get(at)) at = next; return at; };
  for (const { from, to, kind } of edges) if (kind !== 'needs' && byId.has(from) && byId.has(to)) { const a = top(from), b = top(to); if (a !== b) above.set(b, a); }
  const loud = new Set(nodes.flatMap(node => node.tier === ENTRY || (node.tier !== NEED && (node.status || node.state === 'unknown')) ? [top(node.id)] : []));
  // What a person looks at comes out of the frame, with its way.
  if (selected !== undefined && byId.has(selected)) for (const id of [selected, ...edges.flatMap(({ from, to, kind }) => kind === 'needs' && to === selected ? from : [])]) loud.add(top(id));
  const quiet = nodes.filter(node => node.tier !== NEED && !loud.has(top(node.id)));
  if (new Set(quiet.map(node => top(node.id))).size < QUIET_AT) return new Set();
  const out = new Set(quiet.map(node => node.id)), users = new Map<string, boolean>();
  for (const { from, to } of edges) if (byId.get(to)?.tier === NEED && byId.has(from)) users.set(to, (users.get(to) ?? true) && out.has(from));
  for (const [id, only] of users) if (only && id !== selected && !byId.get(id)!.status) out.add(id);
  return out;
}

/** The parts of the way that need a look come first, so that a list begins with them. */
export function pathOf({ connection, release, members, neighbours, routes }: ReleaseFacts, edges: readonly Edge[], selected?: string): Path {
  const failing = troubles(members), needed = new Set(edges.flatMap(edge => edge.kind === 'needs' ? edge.to : []));
  const leads = new Set(edges.flatMap(edge => edge.kind === 'routes' ? edge.to : []));
  const placed = [...members.filter(item => item.relation === 'manifest'), ...neighbours].filter(item => !isOver(item)).flatMap(item => {
    const { ref } = item, own = item.relation === 'manifest';
    const tier = isEntry(ref) ? ENTRY : isService(ref) ? own || leads.has(item.id) ? SERVICE : NEED : own && isWorkload(ref) ? WORKLOAD : needed.has(item.id) ? NEED : undefined;
    return tier === undefined ? [] : [{ item, tier }];
  });
  const all = placed.map(({ item, tier }) => {
    const { id, ref, live } = item, value = valueOf(live), pod = failing.get(id), shown = stateOf(item);
    const unread = live.state === 'unknown' || live.state === 'denied', stale = live.state === 'stale', loud = pod ? stateOf(pod) : shown;
    const trouble = !unread && !stale && ['attention', 'error', 'progress'].includes(loud.role) ? loud : undefined;
    const count = value?.replicas ?? (value?.endpoints && { ready: value.endpoints.ready, desired: value.endpoints.ready + value.endpoints.notReady });
    const chips: GraphChip[] = count ? [{ id: 'ready', text: count.desired ? `${amount(count.ready)}/${amount(count.desired)} ready` : tier === WORKLOAD ? 'Scaled to zero' : 'No endpoints', ...(tier !== WORKLOAD && !count.ready ? { tone: 'warning' as const } : {}) }] : value?.elsewhere ? [{ id: 'elsewhere', text: value.elsewhere }] : [];
    // Its hosts are known only where the Ingresses were read.
    const label = tier === ENTRY && value && !routes.some(gap => !gap.namespace || gap.namespace === (ref.namespace ?? homeOf(release))) ? value.state.label : ref.name;
    const node: CanvasNode = {
      id, kind: ref.kind, label, tier, step: tier, visual: glyphOf(connection, ref), chips, live: true,
      state: unread ? 'unknown' : stale ? 'last-seen' : 'present',
      ...(tier === ENTRY && label !== ref.name ? { sublabel: ref.name } : {}),
      ...(unread ? { stateLabel: shown.label } : stale ? { reason: `Last: ${value?.state.label ?? ''}` } : trouble ? { status: trouble, reason: trouble.label } : {}),
      fold: { dock: false, stackAt: trouble || (unread && tier !== NEED) ? Number.MAX_SAFE_INTEGER : tier === NEED ? NEEDS_AT : 12 },
      ...(item.relation === 'neighbour' && item.of ? { groupId: `${item.of}#${tier}` } : {}),
    };
    return { node, rank: trouble?.role === 'error' ? 0 : trouble ? 1 : unread ? 2 : 3 };
  }).sort((a, b) => a.rank - b.rank).map(({ node }) => node);
  const others = quietOf(all, edges, selected), nodes = all.map((node): CanvasNode => !others.has(node.id) ? node
    // Kit gives a frame its name only where it knows all of its cards, so an unread one in it says so in its own words.
    : { ...node, groupId: OTHERS, ...(node.state === 'unknown' ? { state: 'present', status: unseen.unknown, reason: unseen.unknown.label } : {}) });
  const drawn = new Map(nodes.map(node => [node.id, node]));
  const lines = edges.filter(({ from, to }) => drawn.has(from) && drawn.has(to)).map((edge): CanvasEdge => {
    const from = drawn.get(edge.from)!, to = drawn.get(edge.to)!, broken = to.status?.role === 'error' && to.tier !== WORKLOAD;
    return { id: edgeId(edge), from: edge.from, to: edge.to, label: { routes: 'routes to', selects: 'selects', needs: 'needs' }[edge.kind], state: to.state === 'last-seen' ? 'last-seen' : 'present',
      // What leads back to an earlier lane says nothing of the order of the lanes.
      role: (to.tier ?? 0) > (from.tier ?? 0) ? 'flow' : 'reference', strength: edge.named ? 'weak' : 'strong', ...(broken ? { status: { role: 'error' as const } } : {}) };
  });
  const groups = [...new Set(nodes.flatMap(node => node.groupId ?? []))].map((id): GraphGroup => id === OTHERS ? { id, label: 'Others', kind: 'custom' } : ({ id, label: id.slice(id.startsWith(`${release.namespace}/`) ? release.namespace.length + 1 : 0, id.lastIndexOf('#')), kind: 'ownership' }));
  return { others, nodes, edges: lines, groups, lanes: LANES.flatMap((label, tier) => nodes.some(node => node.tier === tier) ? [{ tier, label }] : []) };
}

/** `3/4 ready · 2 Services · 1 without Pods · 1 missing` */
export function pathLine({ members, neighbours }: ReleaseFacts) {
  const services = members.filter(item => isService(item.ref) && item.relation === 'manifest' && !isOver(item));
  const counted = services.flatMap(item => valueOf(item.live)?.endpoints ?? []);
  const ready = counted.reduce((sum, item) => sum + item.ready, 0), total = counted.reduce((sum, item) => sum + item.ready + item.notReady, 0), empty = counted.filter(item => !item.ready && !item.notReady).length;
  const missing = [...services, ...neighbours].filter(({ live }) => live.state === 'absent').length;
  return [counted.length > 0 && `${amount(ready)}/${amount(total)} ready`, plural(services.length, 'Service'), empty > 0 && `${amount(empty)} without Pods`, missing > 0 && `${amount(missing)} missing`].filter(Boolean).join(' · ');
}
