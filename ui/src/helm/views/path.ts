import { homeOf, valueOf, type Edge, type Member, type Neighbour, type ObjectId, type ObjectRef, type ReleaseFacts } from './facts';
import type { LayerLine, Strand } from './layers';
import { edgeId } from './looked';
import { isFailing, isPod, isWorkload, stateOf } from './objects';
import { age, amount, face, plural, unseen, type Face } from './words';

// Who leads to what, from the entry of a request to what the app needs.

const lanes = ['entry', 'service', 'workload', 'need'] as const;
export type PathLane = typeof lanes[number];
export const laneNames: Readonly<Record<PathLane, string>> = { entry: 'Entry', service: 'Services', workload: 'Workloads', need: 'Needs' };

export type Tone = 'error' | 'attention' | 'unknown' | 'stale';
export type Pip = { readonly id: ObjectId; readonly name: string; readonly state: Face };
export type PathNode = {
  readonly id: string; readonly lane: PathLane; readonly ref: ObjectRef; readonly title: string; readonly lines: readonly string[];
  readonly tone?: Tone | undefined; /** What is wrong with it, or what is under way. */ readonly state?: Face | undefined; /** Why it is not one that was read and is well. */ readonly apart?: string | undefined;
  /** The release that it belongs to, where that is another one. */
  readonly of?: string | undefined;
  readonly count?: string | undefined; /** Its Pods, the ones that fail first. */ readonly pods?: readonly Pip[] | undefined;
  /** When it was read, where nobody follows it. */
  readonly read?: string | undefined;
  /** It stands for these. */
  readonly fold?: readonly { readonly id: ObjectId; readonly ref: ObjectRef; readonly state: Face }[] | undefined;
};
/** How old a read may be before its card says so. */
const OLD = 60_000;
export type PathLine = LayerLine & { /** Absent where one line stands for several. */ readonly edge?: Edge | undefined };
export type PathMap = { readonly nodes: ReadonlyMap<string, PathNode>; readonly lines: readonly PathLine[]; readonly strands: readonly Strand[]; readonly broken: number };

/** From this many cards the list opens instead, and before that the parts that are well stand as one card for each kind. */
export const LISTED_FROM = 30;
/** So many needs of one kind that the same workloads have stand as one card, and so many parts that are well and that no entry leads to. */
const NEEDS_AT = 3, QUIET_AT = 6;
const FOLD = 'fold:';
export const isFold = (id: string | undefined) => id?.startsWith(FOLD) ?? false;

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
function grouped<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) { const at = key(item), own = out.get(at); if (own) own.push(item); else out.set(at, [item]); }
  return out;
}
/** The Pods under each workload, the ones that fail first. */
function podsOf(members: readonly Member[]) {
  const byId = new Map(members.map(item => [item.id, item])), out = grouped(members.filter(item => item.relation === 'controller' && isPod(item.ref)), item => rootOf(item.id, byId));
  for (const pods of out.values()) pods.sort((a, b) => Number(isFailing(b)) - Number(isFailing(a)));
  return out;
}
/** `web:1.2` of `registry.example.com/shop/web:1.2@sha256:…` */
const imageName = (image: string) => image.slice(image.lastIndexOf('/') + 1).replace(/@.*/, '');

const ageOf = (read: string | undefined, now: string) => read !== undefined && Date.parse(now) - Date.parse(read) >= OLD && `Read ${age(read, now)} ago`;
function nodesOf({ release, members, neighbours, routes, now }: ReleaseFacts, edges: readonly Edge[]): readonly PathNode[] {
  const pods = podsOf(members), needed = new Set(edges.flatMap(edge => edge.kind === 'needs' ? edge.to : [])), leads = new Set(edges.flatMap(edge => edge.kind === 'routes' ? edge.to : []));
  const faults = new Map(edges.flatMap(({ from, fault }) => fault ? [[from, fault] as const] : [])), runs = new Set(edges.flatMap(({ from, to, kind }) => kind === 'selects' ? [from, to] : []));
  return [...members.filter(item => item.relation === 'manifest'), ...neighbours].filter(item => !isOver(item)).flatMap((item): PathNode | [] => {
    const { id, ref, live } = item, own = item.relation === 'manifest', value = valueOf(live);
    const lane = isEntry(ref) ? 'entry' : isService(ref) ? own || leads.has(id) ? 'service' : 'need' : isWorkload(ref) && (own || runs.has(id)) ? 'workload' : needed.has(id) ? 'need' : undefined;
    if (!lane) return [];
    const fault = faults.get(id);
    const mine = lane === 'workload' ? pods.get(id) ?? [] : [], failing = mine.find(isFailing);
    // A Service that picks nothing has no way on. One whose workload is scaled to zero has.
    const idle = lane === 'service' && value?.endpoints && !value.endpoints.ready && !value.endpoints.notReady && !runs.has(id);
    // Whoever needs a Service gets no answer from one without a ready Pod.
    const ends = value?.endpoints, all = ends && ends.ready + ends.notReady, served = ends && (all ? `${amount(ends.ready)}/${amount(all)} ready` : 'No endpoints'), dead = needed.has(id) && ends?.ready === 0 && served;
    const shown = fault ? face('error', fault) : dead ? face('error', dead) : failing ? stateOf(failing) : idle ? face('attention', 'No endpoints') : stateOf(item);
    const stale = live.state === 'stale', unread = live.state === 'denied' || (live.state === 'unknown' && live.word !== undefined);
    const tone: Tone | undefined = unread ? 'unknown' : stale ? 'stale' : shown.role === 'error' || shown.role === 'attention' ? shown.role : undefined;
    const loud = tone === 'error' || tone === 'attention' || (!unread && !stale && shown.role === 'progress');
    // Its hosts are known only where the Ingresses were read.
    const hosts = lane === 'entry' && value && !routes.some(gap => !gap.namespace || gap.namespace === (ref.namespace ?? homeOf(release))) ? value.state.label.split(', ') : [];
    const [image, ...others] = value?.images ?? [];
    const lines = [
      hosts.length > 0 && ref.name,
      image && `${imageName(image)}${others.length ? ` +${others.length}` : ''}`,
      lane === 'need' && ref.kind,
      // A count of ready Pods says nothing where none of them has the port.
      isService(ref) && !fault && !dead && (value?.elsewhere ?? (!idle && served)),
      value?.others !== undefined && `+${plural(value.others, 'Pod')} of others`,
      ageOf(value?.readAt, now),
      lane === 'need' && live.state === 'unknown' && !unread && 'Not read',
      item.relation === 'neighbour' && lane === 'workload' && shown.role === 'info' && shown.label,
      unread || loud ? shown.label : stale ? stateOf(item).label : lane === 'workload' && value?.replicas?.desired === 0 ? 'Scaled to zero' : undefined,
    ].filter(line => typeof line === 'string');
    return {
      apart: unread || loud ? shown.label : live.state === 'known' ? undefined : live.state === 'stale' ? 'Stale' : 'Not read',
      id, lane, ref, title: hosts.length ? `${hosts[0]}${hosts.length > 1 ? ` +${hosts.length - 1}` : ''}` : ref.name, lines, tone, state: loud ? shown : undefined,
      read: value?.readAt, of: item.relation === 'neighbour' ? item.of : undefined, count: value?.replicas?.desired ? `${amount(value.replicas.ready)}/${amount(value.replicas.desired)}` : undefined,
      pods: mine.length ? mine.map(pod => ({ id: pod.id, name: pod.ref.name, state: stateOf(pod) })) : undefined,
    };
  });
}

const words: Readonly<Record<string, readonly [string, string?]>> = { Ingress: ['Ingress', 'Ingresses'], PersistentVolumeClaim: ['claim'] };
/** The states of several, the most frequent first: `38 ready`, `2 scaled to zero`. */
function tally(items: readonly PathNode[], states: ReadonlyMap<string, Face>) {
  const said = [...grouped(items, ({ id }) => { const { role, label } = states.get(id)!; return role === 'healthy' ? 'ready' : label.toLowerCase().replace(/ \d+\/\d+$/, ''); })].sort(([, a], [, b]) => b.length - a.length);
  // Of a lost connection: what they were.
  return said.length === 1 ? [said[0][0].startsWith('was ') ? `Was ${said[0][0].slice(4)}` : `All ${said[0][0]}`] : said.slice(0, 2).map(([word, { length }]) => `${amount(length)} ${word}`);
}

/** The strands of a path: what leads to one another stands in one, and the ones that need a look come first. `whole` folds nothing, for a list. */
export function pathOf(facts: ReleaseFacts, edges: readonly Edge[], { selected, whole = false }: { readonly selected?: string | undefined; readonly whole?: boolean } = {}): PathMap {
  const all = nodesOf(facts, edges), nodes = new Map(all.map(node => [node.id, node])), drawn = edges.filter(({ from, to }) => nodes.has(from) && nodes.has(to));
  // ---- What stands together ----
  const above = new Map<string, string>();
  const top = (id: string) => { let at = id; for (let next = above.get(at); next; next = above.get(at)) at = next; return at; };
  const join = (from: string, to: string) => { const a = top(from), b = top(to); if (a !== b) above.set(b, a); };
  for (const { from, to, kind } of drawn) if (kind !== 'needs') join(from, to);
  const rankOf = ({ tone, lane, state }: PathNode) => tone === 'error' ? lane === 'workload' ? 0 : 1 : tone === 'attention' || state ? 2 : tone === 'unknown' ? 3 : lane === 'entry' ? 4 : lane === 'workload' ? 5 : 6;
  const users = grouped(drawn.filter(({ to }) => nodes.get(to)!.lane === 'need'), ({ to }) => to), ranks = new Map<string, number>();
  const worsen = (id: string, rank: number) => { ranks.set(id, Math.min(ranks.get(id) ?? 9, rank)); };
  for (const node of all) if (node.lane !== 'need') worsen(top(node.id), rankOf(node));
  // What is missing, or not of this release, makes everybody loud who needs it.
  for (const node of all) if (node.lane === 'need' && (node.tone === 'error' || node.tone === 'attention')) for (const { from } of users.get(node.id) ?? []) worsen(top(from), node.tone === 'error' ? 1 : 2);
  const looked = selected === undefined ? undefined : users.has(selected) ? top(users.get(selected)![0].from) : top(selected);
  // A need stands beside the first who has it.
  const places = new Map<string, string>();
  for (const node of all) {
    if (node.lane !== 'need') { places.set(node.id, top(node.id)); continue; }
    places.set(node.id, (users.get(node.id) ?? []).map(({ from }) => top(from)).sort((a, b) => (ranks.get(a) ?? 9) - (ranks.get(b) ?? 9))[0] ?? node.id);
  }

  // ---- What folds ----
  const states = new Map([...facts.members, ...facts.neighbours].map(item => [item.id, stateOf(item)])), into = new Map<string, string>();
  const roots = [...new Set(places.values())], isCalm = (root: string, from: number) => { const rank = ranks.get(root) ?? 9; return rank >= from && rank !== 9 && root !== looked; };
  const cards = (quiet: ReadonlySet<string>) => all.filter(({ id }) => !quiet.has(places.get(id)!)).length;
  let quiet = new Set<string>();
  if (!whole) {
    const inner = roots.filter(root => isCalm(root, 5));
    if (inner.length >= QUIET_AT) quiet = new Set(inner);
    if (cards(quiet) > LISTED_FROM) quiet = new Set(roots.filter(root => isCalm(root, 4)));
    if (quiet.size < 2) quiet = new Set();
    // One card stands only for what was read and is well. Everything else is under its own word. The card of workloads counts theirs.
    const alike = ({ lane, ref, apart, of }: PathNode) => [`${lane}:${ref.kind}`, lane !== 'workload' && apart, lane === 'need' && of].filter(Boolean).join(':');
    for (const [id, some] of grouped(all.filter(node => quiet.has(places.get(node.id)!)), alike)) if (some.length > 1 || some[0].lane !== 'need' || id === `need:${some[0].ref.kind}`) for (const node of some) into.set(node.id, `${FOLD}${id}`);
    // The needs of one kind that the same workloads have.
    const beside = all.filter(({ id, lane, tone }) => lane === 'need' && !into.has(id) && id !== selected && tone !== 'error' && tone !== 'attention');
    for (const some of grouped(beside, node => `${alike(node)}:${(users.get(node.id) ?? []).map(({ from }) => from).sort().join()}`).values()) if (some.length >= NEEDS_AT) for (const { id } of some) into.set(id, `${FOLD}${some[0].ref.kind}:${some[0].id}`);
  }
  const cardOf = (id: string) => into.get(id) ?? id, shown = new Map<string, PathNode>();
  for (const [id, some] of grouped(all, node => cardOf(node.id))) {
    const [first] = some;
    if (!isFold(id)) { shown.set(id, first); continue; }
    const [one, many] = words[first.ref.kind] ?? [first.ref.kind];
    shown.set(id, { id, lane: first.lane, ref: first.ref, title: plural(some.length, one, many), lines: [...(first.lane === 'workload' ? tally(some, states) : first.lines.filter(line => line !== first.ref.kind && !line.startsWith('Read ') && some.every(item => item.lines.includes(line)))), ageOf(some.flatMap(({ read }) => read ?? []).sort()[0], facts.now)].filter(line => typeof line === 'string'), tone: first.tone, of: first.of, fold: some.map(({ id: item, ref }) => ({ id: item, ref, state: states.get(item) ?? unseen.unknown })) });
  }

  // ---- Lines and rows ----
  const lines = new Map<string, PathLine>();
  for (const edge of drawn) {
    const from = cardOf(edge.from), to = cardOf(edge.to), id = `${from}>${to}`, before = lines.get(id), end = nodes.get(edge.to)!, broken = edge.fault !== undefined || (end.tone === 'error' && end.lane !== 'workload' && (edge.kind === 'needs' || end.lines.includes(unseen.missing.label)));
    if (from === to) continue;
    lines.set(id, before ? { ...before, edge: undefined, tone: before.tone === 'weak' && !edge.named ? undefined : before.tone } : { id: isFold(from) || isFold(to) ? id : edgeId(edge), from, to, edge, tone: broken ? 'broken' : edge.named ? 'weak' : undefined });
  }
  const strands = [...grouped([...shown.values()], node => { const place = places.get(node.fold?.[0].id ?? node.id)!; return quiet.has(place) ? FOLD : place; })]
    .sort(([a], [b]) => (a === FOLD ? 10 : ranks.get(a) ?? 9) - (b === FOLD ? 10 : ranks.get(b) ?? 9))
    .map(([id, some]): Strand => ({ id, cells: Object.fromEntries(lanes.map(lane => [lane, some.filter(node => node.lane === lane).sort((a, b) => rankOf(a) - rankOf(b)).map(node => node.id)])) }));
  return { nodes: shown, lines: [...lines.values()], strands, broken: all.filter(({ tone }) => tone === 'error').length };
}

/** `3/4 ready · 2 Services · 1 without Pods · 1 missing` */
export function pathLine({ members, neighbours }: ReleaseFacts) {
  const services = members.filter(item => isService(item.ref) && item.relation === 'manifest' && !isOver(item));
  const counted = services.flatMap(item => valueOf(item.live)?.endpoints ?? []);
  const ready = counted.reduce((sum, item) => sum + item.ready, 0), total = counted.reduce((sum, item) => sum + item.ready + item.notReady, 0), empty = counted.filter(item => !item.ready && !item.notReady).length;
  const missing = [...services, ...neighbours].filter(({ live }) => live.state === 'absent').length;
  return [counted.length > 0 && `${amount(ready)}/${amount(total)} ready`, plural(services.length, 'Service'), empty > 0 && `${amount(empty)} without Pods`, missing > 0 && `${amount(missing)} missing`].filter(Boolean).join(' · ');
}
