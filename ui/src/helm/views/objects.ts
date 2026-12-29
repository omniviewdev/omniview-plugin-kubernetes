import { homeOf, match, valueOf, type Connection, type Known, type LiveObject, type Member, type Neighbour, type ObjectRef, type ReleaseFacts, type ReleaseName, type Shown } from './facts';
import { age, hookFace, lastSeen, plural, rev, unanswered, unseen, type Face } from './words';

/** The glyph of a release: its own, then that of its kind, then one that needs no store. */
export const releaseGlyph = ({ releaseVisual: type }: Connection, visual?: string) => ({ type, visual, fallback: 'package' as const });
/** The same where it stands among other kinds of objects: the glyph of the kind stays in its corner. */
export const releaseAmongOthers = (connection: Connection, visual?: string) => ({ ...releaseGlyph(connection, visual), marked: true });

export const releaseTile = ({ releaseVisual: type }: Connection, visual?: string) => ({ type, icon: 'package' as const, tone: 'blue' as const, visual, marked: true });

/** The name of such a place can be secret, so the answer has a star for it. Without a value it says nothing. */
const isNameless = (path: string) => /(^|[.[])\*($|[\].])/.test(path);
/** The places that can be named, and how many others there are. */
export function namedIn<T extends { readonly path: string }>(places: readonly T[], covered: (place: T) => boolean) {
  const named = places.filter(place => !isNameless(place.path) || !covered(place));
  return { named, unnamed: places.length - named.length };
}
export const unnamedWord = (count: number) => `${count} ${count === 1 ? 'field' : 'fields'} hidden`;
export const shownText = (value: Shown, instead = 'value hidden') => value.masked ? instead : value.text;

// ---- Objects ----

/** The glyph of an object: that of its kind. */
export const glyphOf = ({ objectGlyph }: Pick<Connection, 'objectGlyph'>, ref: Pick<ObjectRef, 'group' | 'kind'>) => objectGlyph?.(ref) ?? { fallback: 'box' as const };

export const titleOf = ({ kind, name }: ObjectRef) => `${kind} ${name}`;

const workloads: Readonly<Record<string, readonly string[]>> = { apps: ['DaemonSet', 'Deployment', 'ReplicaSet', 'StatefulSet'], batch: ['CronJob', 'Job'], '': ['Pod', 'ReplicationController'] };

/** A kind that Kubernetes itself runs Pods for. Another kind can run Pods as well, but nothing stored says so. */
export const isWorkload = ({ group, kind }: ObjectRef) => Object.hasOwn(workloads, group) && workloads[group].includes(kind);

export const isPod = ({ group, kind }: ObjectRef) => group === '' && kind === 'Pod';
/** What the logs of a release can be asked of, and what of it can be restarted. */
const logged = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'] as const, restarted: readonly string[] = ['Deployment', 'StatefulSet', 'DaemonSet'];
export type LoggedKind = (typeof logged)[number];
export const loggedKind = ({ group, kind }: ObjectRef): LoggedKind | undefined => group === 'apps' || group === 'batch' ? logged.find(item => item === kind) : undefined;
export const restarts = ({ group, kind }: ObjectRef) => group === 'apps' && restarted.includes(kind);
/** A Pod that the release runs. The one of a hook, such as a test, is none. */
export const runsPod = ({ ref, relation }: Member) => relation !== 'hook' && isPod(ref);

/** The state alone. How many are ready has a place of its own where this is used. */
export const bareFace = (shown: Face): Face => ({ ...shown, label: shown.label.replace(/\s\d+\/\d+$/, '') });

/** What to say of an object, whether it was read or not. A hook has the result that Helm stored. */
export function stateOf(member: Member | Neighbour): Face {
  if (member.relation === 'hook') return hookFace(member.hook.status);
  return liveFace(member.live);
}

export const liveFace = (live: Known<LiveObject>) =>
  match<LiveObject, Face>(live, { known: value => value.state, stale: value => lastSeen(value.state.label), denied: () => unseen.denied, absent: ({ expected }) => expected ? unseen.missing : unseen.absent, unknown: (_, word) => word ? unanswered(word) : unseen.unknown });

/** How bad it is. The last state that was seen counts as it was then: that nobody sees it now is no trouble of its own. */
export const verdictOf = (member: Member) => (member.relation !== 'hook' && member.live.state === 'stale' ? member.live.value.state : stateOf(member)).role;
/** A verdict that asks for a look. An object that could not be read is one: nobody knows how it is. */
export const isIssue = (member: Member) => ['attention', 'error'].includes(verdictOf(member));
/** Whether what is told of these objects is only the last that was seen. */
export const isPast = (members: readonly Member[]) => members.some(({ live }) => live.state === 'stale');

export const isFailing = (member: Member) => member.relation === 'hook' ? member.hook.status === 'Failed' : verdictOf(member) === 'error' || valueOf(member.live)?.problem !== undefined;

/** What is wrong with an object, and for how long, which is another text each second. */
export function issueOf(member: Member, now: string): { readonly text: string; readonly age?: string | undefined } | undefined {
  const said = (text: string | undefined) => text === undefined ? undefined : { text };
  if (member.relation === 'hook') return said(member.hook.message ?? member.hook.reason);
  if (member.live.state === 'denied') return said(`Needs ${member.live.needs}`);
  if (member.live.state === 'absent') return said(member.live.expected ? undefined : member.live.reason);
  if (member.live.state === 'unknown') return undefined;
  const problem = valueOf(member.live)?.problem;
  return problem && { text: problem.title, age: problem.since && age(problem.since, now) };
}

/** `current` or `previous`, where a workload has more than one ReplicaSet. */
export const rolloutOf = ({ live }: Member) => valueOf(live)?.rollout;

/** Where the release says so: `r42 · deployment.yaml`, `ReplicaSet · r42`, `current · r42 · ReplicaSet`, `r43 · pre-upgrade`. */
export function evidenceOf(member: Member, { coverage, members }: ReleaseFacts): string {
  if (member.relation === 'hook') return `${rev(member.revision)} · ${member.hook.events.join(', ')}`;
  if (member.relation === 'manifest') return `${rev(coverage.revision)} · ${member.file ?? 'manifest'}`;
  const owner = members.find(item => item.id === member.owner);
  // A Pod has the template of the set that owns it.
  const template = member.template ?? (owner?.relation === 'controller' ? owner.template : undefined);
  const kind = owner?.ref.kind ?? 'Unknown owner', number = template && rev(template), rollout = rolloutOf(member) ?? (owner && rolloutOf(owner));
  // During a rollout old and new are what a person looks for, and a narrow column cuts the end.
  return (rollout ? [rollout, number, kind] : [kind, number]).filter(Boolean).join(' · ');
}

const network = ['Service', 'Ingress', 'IngressClass', 'NetworkPolicy', 'HTTPRoute', 'Gateway', 'Endpoints', 'EndpointSlice'];
/** What runs Pods, then what leads to them, then what they need. */
export const stepOf = (ref: ObjectRef) => isWorkload(ref) ? 0 : network.includes(ref.kind) ? 1 : 2;

/** Of a Pod only its end is its own. */
export const podTail = () => 5;
/** So much of the end of any other name stays where there is little room: a longer end would not fit whole. */
export const NAME_END = 8;

/** The state of a Pod in a table. One that runs now and was started again and again is not a quiet one. */
export function podStatus(pod: Member): Face {
  const shown = liveFace(pod.live), restarts = valueOf(pod.live)?.pod?.restarts ?? 0;
  return shown.role === 'healthy' && restarts > 0 ? { ...shown, label: `${shown.label} · ${plural(restarts, 'restart')}` } : shown;
}

/** A column of states is wider while they are only the last that were seen, because each says so. */
export const stateWidth = (members: readonly Member[], usual: number) => isPast(members) ? usual + 44 : usual;

/** The Helm revision whose Pod template a Pod has: its own, or that of the set that owns it. */
export function templateOf(pod: Member, byId: ReadonlyMap<string, Member>) {
  if (pod.relation !== 'controller') return undefined;
  const owner = byId.get(pod.owner);
  return pod.template ?? (owner?.relation === 'controller' ? owner.template : undefined);
}
/** What runs a Pod, from the object that the manifest names. */
export function rootOf(member: Member, members: ReadonlyMap<string, Member>): Member {
  let at = member;
  while (at.relation === 'controller') { const above = members.get(at.owner); if (!above) return at; at = above; }
  return at;
}

/** Widths of the letters at 13 px, each rounded up: a table that is told too little cuts a name off. */
const LETTERS: readonly (readonly [RegExp, number])[] = [[/[Iijl]/, 3.5], [/[frt]/, 4.9], [/[ /:,·.]/, 5.2], [/-/, 6.1], [/s/, 6.9], [/[acekvxyz]/, 7.6], [/[hnou]/, 7.8], [/[bdgpq]/, 8.1], [/[ABEFJKLPRSTVXYZ\d]/, 8.8], [/[CDGHNOQU]/, 9.95], [/w/, 10.6], [/[Mm]/, 11.6]];
/** The room a kind or a namespace is drawn in, never less. */
export const wordRoom = (word: string, scale: number) => Math.ceil([...word].reduce((sum, letter) => sum + (LETTERS.find(([of]) => of.test(letter))?.[1] ?? 12.4), 0) * scale);

/** The namespace of an object that is not in the one of the release. A chart can put objects of one name into several. */
export const awayIn = ({ namespace }: ObjectRef, release: ReleaseName) => namespace !== undefined && namespace !== '' && namespace !== homeOf(release) ? namespace : undefined;
/** Said of an object whose namespace nobody knows: no namespace can have this name. */
export const PLACE_UNKNOWN = 'Unknown';
/** The namespace that an object of the release lies in, and undefined for one of the whole cluster. A chart mostly leaves out that of the release. */
export function placeOf({ ref, relation, space }: Member, { connection, release }: Pick<ReleaseFacts, 'connection' | 'release'>): string | undefined {
  if (space !== undefined) return space || undefined;
  if (relation === 'controller') return ref.namespace ?? homeOf(release);
  const namespaced = connection.isNamespaced?.(ref);
  return namespaced === false ? undefined : ref.namespace ?? (namespaced ? homeOf(release) : PLACE_UNKNOWN);
}
/** The same where it is known and not the one of the release. */
export const awayOf = (member: Member, facts: Pick<ReleaseFacts, 'connection' | 'release'>) => { const place = placeOf(member, facts); return place === PLACE_UNKNOWN || place === homeOf(facts.release) ? undefined : place; };
/** A text and the namespace of its object, for the width of a column. The spaces are about what a chip takes around its word. */
export const withPlace = (text: string, ref: ObjectRef, home: ReleaseName | undefined) => { const namespace = home && awayIn(ref, home); return namespace ? `${text}     ${namespace}` : text; };
/** What a namespace takes beside a name: the gap, the padding and the edges of its chip, and its letters. */
export const placeRoom = (namespace: string | undefined, scale: number) => namespace ? 18 + wordRoom(namespace, scale) : 0;
/**
 * A name for the width of its column. The first line is what the names of a column are judged by, all of them shortened when one does not fit: a namespace gives way
 * first, so it counts with the few characters that stay of it. The second asks for the room of the whole, and for a little more: in a column as wide as its longest name none fits.
 */
export function nameLines(name: string, namespace: string | undefined, scale: number, ahead = 0) {
  const whole = placeRoom(namespace, scale);
  return [{ text: name, extra: ahead + Math.min(whole, 4 + 47 * scale) }, { text: name, extra: ahead + whole + 6 }];
}

/** The insets of a cell, and a glyph with its gap. */
export const INSETS = 20;
const GLYPH = 20;
/** The width of a column of states: the longest that is there, from the usual ones (`CrashLoopBackOff`, `ClusterIP · 2/2 ready`) up to a long one, which can be cut. What is only the last that was seen says "Was" in front. */
export function stateRoom(members: readonly Member[], scale: number) {
  const longest = members.reduce((most, member) => { const { role, label } = stateOf(member); return Math.max(most, (role === 'info' ? 0 : GLYPH) + wordRoom(label.replace(/^Was /, ''), scale)); }, 0);
  return INSETS + Math.ceil(Math.min(176 * scale, Math.max(148 * scale, longest)));
}
/** The width of a column of evidence. An owner and its revision stand whole, and a long path or list of stages ends in its ellipsis. */
export const evidenceRoom = (scale: number) => INSETS + Math.ceil(102 * scale);

/** The widest a table makes a column of names by itself, and the least of a column of issues. */
const NAMES = 520, ISSUE = 72;
/**
 * What the column of issues asks for. An issue comes, goes and counts its age, and no column may move for that, so this knows the names and the width alone.
 * A long namespace counts as one of the usual length. Names that a table fits by itself leave it all that is free. Longer ones get their room by their share of `free`, and it gets what they leave.
 */
export function issueRoom({ members, ...facts }: Pick<ReleaseFacts, 'members' | 'connection' | 'release'>, free: number, scale: number, labelled = true) {
  const need = INSETS + 24 + members.reduce((most, member) => Math.max(most, wordRoom(member.ref.kind, scale) + wordRoom(member.ref.name, scale) + Math.min(110 * scale, placeRoom(labelled ? awayOf(member, facts) : undefined, scale))), 0);
  return need <= NAMES ? NAMES : Math.round(Math.min(NAMES, Math.max(ISSUE, NAMES * free / need - NAMES)));
}
