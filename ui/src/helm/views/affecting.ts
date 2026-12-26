import type { ChipTone } from '@omniviewdev/kit';

import type { ObjectId, ObjectRef, Unanswered } from './facts';
import { saidOf, type CardLine, type Tone } from './layerCard';
import type { LayerLine, Strand } from './layers';
import { shownText } from './objects';
import type { ChangePlan, PlannedField, PlannedObject } from './operations';
import { amount, face, plural, unseen, type Face } from './words';

// What a plan touches beside the objects that it writes: from what changes, over the Pods that feel it, to what depends on them.

/** The worst first. */
const kinds = {
  pods: { label: count => `${amount(count)} ${count === 1 ? 'loses its Pods' : 'lose their Pods'}`, tone: 'error' },
  unreached: { label: count => `${amount(count)} no longer reached`, tone: 'error' },
  target: { label: count => `${amount(count)} ${count === 1 ? 'loses its target' : 'lose their target'}`, tone: 'error' },
  spare: { label: count => `${amount(count)} without a spare Pod`, tone: 'warning' },
  host: { label: count => `${amount(count)} ${count === 1 ? 'loses' : 'lose'} a host`, tone: 'warning' },
  path: { label: count => `${amount(count)} ${count === 1 ? 'loses' : 'lose'} a path`, tone: 'warning' },
  unscaled: { label: count => `${amount(count)} no longer ${count === 1 ? 'scales' : 'scale'}`, tone: 'warning' },
  idle: { label: count => `${amount(count)} no longer ${count === 1 ? 'runs' : 'run'}`, tone: 'warning' },
  leads: { label: count => `${amount(count)} ${count === 1 ? 'leads' : 'lead'} to other Pods`, tone: 'neutral' },
  fewer: { label: count => `${amount(count)} with fewer Pods`, tone: 'neutral' },
  back: { label: count => `${amount(count)} ${count === 1 ? 'gets its' : 'get their'} Pods back`, tone: 'success' },
  entry: { label: count => `${amount(count)} with another entry`, tone: 'neutral' },
  port: { label: count => `${amount(count)} with another port`, tone: 'neutral' },
  old: { label: count => `${amount(count)} ${count === 1 ? 'keeps' : 'keep'} old config`, tone: 'warning' },
  may: { label: count => `${amount(count)} may restart`, tone: 'neutral' },
  waits: { label: count => `${plural(count, 'Pod')} ${count === 1 ? 'waits' : 'wait'}`, tone: 'warning' },
  restart: { label: count => `${plural(count, 'Pod')} ${count === 1 ? 'restarts' : 'restart'}`, tone: 'neutral' },
  renews: { label: count => `${amount(count)} ${count === 1 ? 'updates by itself' : 'update by themselves'}`, tone: 'neutral' },
  scale: { label: count => `${amount(count)} autoscaled`, tone: 'neutral' },
  stop: { label: count => `${plural(count, 'Pod')} ${count === 1 ? 'stops' : 'stop'}`, tone: 'neutral' },
  kept: { label: count => `${plural(count, 'volume')} ${count === 1 ? 'stays' : 'stay'}`, tone: 'neutral' },
} satisfies Readonly<Record<string, { readonly label: (count: number) => string; readonly tone: ChipTone }>>;
export type EffectKind = keyof typeof kinds;
export const isEffect = (kind: unknown): kind is EffectKind => typeof kind === 'string' && Object.hasOwn(kinds, kind);

const reasons = { rule: 'No rule', hook: 'Hook', tried: 'Not tried', list: 'List not read', beyond: 'Webhooks, other namespaces' } as const;
export type Reason = keyof typeof reasons;
export const isReason = (why: unknown): why is Reason => typeof why === 'string' && Object.hasOwn(reasons, why);
/** `No rule · annotations.example.com/x +2` */
export const reasonOf = ({ why, field, more }: Affected['notJudged'][number]) => [reasons[why], field && `${field}${more ? ` +${amount(more)}` : ''}`].filter(Boolean).join(' · ');

export type Touched = { /** Of an object of the plan the one that its manifest gives it. */ readonly id: ObjectId; readonly ref: ObjectRef; /** The release that it belongs to, when that is another one. */ readonly of?: string | undefined };
export type Effect = {
  readonly kind: EffectKind; readonly object: Touched; /** The objects of the plan that do it. */ readonly by: readonly ObjectId[]; readonly count: number;
  /** The field that says so. */
  readonly field: string;
  /** The text of a variable says so, and no field declares it. */
  readonly named: boolean;
  /** The API server did not try the object, so what it will be is a guess. */
  readonly unsure: boolean;
  readonly down?: number | undefined; readonly replicas?: { readonly from: number; readonly to: number } | undefined; readonly range?: { readonly least: number; readonly most: number } | undefined;
};
export type Affected = {
  readonly effects: readonly Effect[]; readonly totals: Readonly<Partial<Record<EffectKind, number>>>;
  /** What leads to a workload whose Pods restart or stop. */
  readonly followers: readonly { readonly object: Touched; readonly of: ObjectId; readonly field: string }[];
  /** How many effects and followers the answer leaves out. */
  readonly more: number;
  /** Objects and hooks of the plan of which nobody can say that they do nothing else, with the first field that no rule has looked at. */
  readonly notJudged: readonly { readonly id: ObjectId; readonly why: Reason; readonly field?: string | undefined; readonly more: number }[]; readonly moreNotJudged: number;
  /** A Service goes, or a port of one. */
  readonly beyond: boolean;
  /** Kinds of which nobody could say who is touched, and objects of the plan that nobody could read. */
  readonly unread: readonly { readonly kind: string; readonly namespace: string; readonly why: Unanswered }[]; readonly unreadObjects: readonly ObjectId[];
};

/** The counts of an answer, as filters. */
export const totalsOf = ({ totals }: Affected) => (Object.keys(kinds) as EffectKind[]).flatMap(kind => totals[kind] ? [{ kind, label: kinds[kind].label(totals[kind]), tone: kinds[kind].tone }] : []);

/** `Restarts · 2 → 4 Pods` */
export function wordOf({ kind, count, replicas, range, field }: Effect): string {
  switch (kind) {
    case 'pods': return field === 'spec.selector' ? 'Loses its Pods' : 'Port without Pods';
    case 'target': return 'Loses its target';
    case 'unreached': return 'No longer reached';
    case 'host': return 'Loses a host';
    case 'path': return 'Loses a path';
    case 'leads': return 'Leads to other Pods';
    case 'fewer': return 'Leads to fewer Pods';
    case 'back': return 'Gets its Pods back';
    case 'entry': return 'Other entry';
    case 'port': return 'Other port';
    case 'unscaled': return 'No longer scales';
    case 'idle': return 'No longer runs';
    case 'may': return 'May restart';
    case 'renews': return 'Updates by itself';
    case 'spare': return 'No spare Pod';
    case 'old': return 'Keeps old config';
    case 'waits': return field === 'spec.paused' ? 'Rollout paused' : field.endsWith('.partition') ? `${plural(count, 'Pod')} held back` : 'Updates on delete';
    case 'restart': return `Restarts · ${replicas ? `${amount(replicas.from)} → ${amount(replicas.to)} Pods` : plural(count, 'Pod')}`;
    case 'scale': return range ? `Autoscaler sets ${amount(range.least)} to ${amount(range.most)}` : 'Autoscaled';
    case 'stop': return `Stops · ${plural(count, 'Pod')}`;
    case 'kept': return `${plural(count, 'volume')} ${count === 1 ? 'stays' : 'stay'}`;
  }
}

const lanes = ['change', 'pods', 'on'] as const;
export type AffectedLane = typeof lanes[number];
export const laneNames: Readonly<Record<AffectedLane, string>> = { change: 'Changes', pods: 'Pods', on: 'Depends on them' };
/** One object can stand in two lanes, so its cards have ids of their own. */
const cardOf = (lane: AffectedLane, id: string) => `${lane}:${id}`;
export const objectIn = (card: string) => card.replace(/^(?:change|pods|on):/, '');

export type AffectedNode = {
  readonly id: string; readonly lane: AffectedLane; readonly ref: ObjectRef; readonly title: string; readonly lines: readonly CardLine[]; readonly tone?: Tone | undefined; readonly state?: Face | undefined;
  readonly of?: string | undefined; /** Of an object that changes. */ readonly change?: PlannedObject | undefined; readonly effects: readonly EffectKind[];
};
export type AffectedMap = { readonly nodes: ReadonlyMap<string, AffectedNode>; readonly lines: readonly LayerLine[]; readonly strands: readonly Strand[]; /** Changed objects that nothing else feels. */ readonly quiet: number };

const isMarked = ({ action }: PlannedObject) => action === 'create' || action === 'change' || action === 'delete';
const tail = (path: string) => path.replace(/\[[^\]]*\]$/, '').split('.').at(-1) ?? path;
/** `image 2.8.1 → 2.9.0`: the name of an image stands on both sides, and says nothing here. */
function stepOf({ path, stored, live, after }: PlannedField): CardLine {
  if ((live ?? stored)?.masked || after?.masked) return { text: tail(path), hidden: true };
  const [from, to] = [live ?? stored, after].map(value => value && shownText(value)), at = (from?.lastIndexOf(':') ?? -1) + 1;
  const short = at > 0 && to?.startsWith(from!.slice(0, at)) ? [from!.slice(at), to.slice(at)] : [from, to];
  return `${tail(path)} ${from === to ? to ?? '' : short.map(value => value ?? 'not set').join(' → ')}`.trim();
}
const STEPS = 2;
function stepsOf({ fields, more }: PlannedObject): readonly CardLine[] {
  // An upgrade is about the image. A label that names the version says it once more.
  const rank = ({ path }: PlannedField) => /\.image$/.test(path) ? 0 : /(?:^|\.)(?:labels|annotations)(?:[.[]|$)/.test(path) ? 2 : 1;
  const own = fields.filter(({ change }) => change === 'changes').sort((a, b) => rank(a) - rank(b)), left = own.length - STEPS + more;
  return [...new Map(own.slice(0, STEPS).map(stepOf).map(line => [saidOf(line), line])).values(), ...(left > 0 ? [`+${plural(left, 'field')}`] : [])];
}

/** What stops carrying requests. */
export const isLost = (kind: EffectKind) => kind === 'target' || kind === 'pods' || kind === 'unreached';
/** It stands behind the Pods, and so does a Service that has none for a moment. */
export const laneOf = ({ kind, object }: Effect): AffectedLane => isLost(kind) || object.ref.kind === 'Service' ? 'on' : 'pods';
/** What changes, the Pods that feel it, and what stands on them. Of the cards that belong together the worst come first. */
export function mapOf({ effects, followers, unread, notJudged, moreNotJudged }: Affected, { objects }: ChangePlan, own: string): AffectedMap {
  const changed = new Map(objects.filter(isMarked).map(object => [object.id, object])), nodes = new Map<string, AffectedNode>(), lines = new Map<string, LayerLine>(), rows = new Map<string, string>();
  const order = Object.keys(kinds) as EffectKind[], ranks = new Map<string, number>();
  const line = (from: string, to: string, tone?: LayerLine['tone']) => { const id = `${from}>${to}`; if (!lines.has(id)) lines.set(id, { id, from, to, tone }); };
  const put = (node: AffectedNode, row: string) => { if (!nodes.has(node.id)) { nodes.set(node.id, node); rows.set(node.id, row); } return node.id; };
  const other = ({ of }: Touched) => of === own ? undefined : of;
  const source = (id: ObjectId, row: string) => { const change = changed.get(id); return change && put({ id: cardOf('change', id), lane: 'change', ref: change.ref, title: change.ref.name, lines: stepsOf(change), change, effects: [] }, row); };
  const felt = new Map<string, Effect[]>();
  for (const effect of effects) { const id = cardOf(laneOf(effect), effect.object.id), all = felt.get(id); if (all) all.push(effect); else felt.set(id, [effect]); }
  // The answer begins with the worst effects, and so does each of these.
  for (const [id, all] of felt) {
    const [first] = all, { tone } = kinds[first.kind], lost = isLost(first.kind), down = all.find(effect => effect.down)?.down;
    ranks.set(id, order.indexOf(first.kind));
    put({
      id, lane: laneOf(first), ref: first.object.ref, title: first.object.ref.name, of: other(first.object), effects: all.map(({ kind }) => kind),
      lines: [...all.map(wordOf), ...(down ? [`At most ${amount(down)} down`] : []), ...(all.some(({ unsure }) => unsure) ? ['Not tried'] : [])],
      ...(tone === 'error' ? { tone, state: face('error', wordOf(first)) } : tone === 'warning' ? { tone: 'attention', state: face('attention', wordOf(first)) } : {}),
    }, id);
    for (const { by, named } of all) for (const from of by) { const card = source(from, id); if (card) line(card, id, lost ? named ? 'weak' : 'broken' : undefined); }
  }
  for (const { object, of } of followers) {
    const from = cardOf('pods', of);
    // One that loses its target stands there already, and says so.
    if (nodes.has(from)) line(from, put({ id: cardOf('on', object.id), lane: 'on', ref: object.ref, title: object.ref.name, lines: [object.ref.kind], of: other(object), effects: [] }, from));
  }
  for (const { kind, namespace, why } of unread) {
    const id = cardOf('on', `unread:${kind}/${namespace}`);
    put({ id, lane: 'on', ref: { group: '', kind, name: kind, namespace }, title: kind, lines: [why.state === 'denied' ? unseen.denied.label : unseen.unknown.label, `In ${namespace}`], tone: 'unknown', effects: [] }, 'unread');
  }
  const placed = new Map<string, string[]>(), left = new Set(notJudged.map(({ id }) => id));
  for (const [id, row] of rows) { const all = placed.get(row); if (all) all.push(id); else placed.set(row, [id]); }
  return {
    nodes, lines: [...lines.values()], quiet: Math.max(0, [...changed.keys()].filter(id => !nodes.has(cardOf('change', id)) && !left.has(id)).length - moreNotJudged),
    strands: [...placed].sort(([a], [b]) => (ranks.get(a) ?? order.length) - (ranks.get(b) ?? order.length)).map(([id, all]) => ({ id, cells: Object.fromEntries(lanes.map(lane => [lane, all.filter(card => nodes.get(card)!.lane === lane)])) })),
  };
}
