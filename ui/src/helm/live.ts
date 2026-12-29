import { accessOf } from './access';
import { amountOf, count, each, instant, members, sentence, textOf, texts, type Fields } from './fields';
import { bytesText, quantityOf } from './host';
import { denied, homeOf, idOf, isUnanswered, known, unknown, valueOf, type CauseKind, type Edge, type Gap, type Health, type Known, type LiveObject, type Manager, type Member, type Neighbour, type ObjectId, type ObjectRef, type PodsRead, type ReleaseFacts, type ReleaseName, type Unanswered, type Volume, type Volumes } from './views/facts';
import { isWorkload } from './views/objects';
import { face, healthFace, plural, type Face, type HealthWord } from './views/words';

// The live state of a release, as the backend judged it, in the words of the views. This adds no judgment of its own.

const healthWords: Readonly<Record<string, HealthWord>> = {
  ready: 'Ready', progressing: 'Progressing', degraded: 'Degraded', missing: 'Missing', scaledToZero: 'Scaled to zero', noNodes: 'No matching nodes', noWorkloads: 'No workloads', notObserved: 'Unknown',
};
const stop = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;
/** `ProgressDeadlineExceeded: ReplicaSet "web-1" has timed out progressing.` The words are those of Kubernetes. */
const told = ({ reason, message }: Fields) => [textOf(reason), textOf(message)].filter(Boolean).join(': ') || undefined;
const readyOf = (ready: number, desired: number) => `${ready}/${desired} ready`;
const LONGEST = 72;
/** One line. What it leaves out stands in the description. */
const clip = (text: string) => text.length > LONGEST ? `${text.slice(0, LONGEST - 1).trimEnd()}…` : text;
/** `Container web: ImagePullBackOff. The image could not be pulled.` */
function because(cause: Fields): string {
  const container = textOf(cause.container), message = textOf(cause.message);
  const where = container ? `${cause.init === true ? 'Init container' : 'Container'} ${container}: ` : '';
  return `${where}${stop(textOf(cause.reason) ?? 'Not ready')}${message ? ` ${stop(message)}` : ''}`;
}

const causes: Readonly<Record<string, CauseKind>> = {
  ImagePullBackOff: 'image', ErrImagePull: 'image', InvalidImageName: 'image', ErrImageNeverPull: 'image', RegistryUnavailable: 'image', ImageInspectError: 'image',
  OOMKilled: 'memory', CreateContainerConfigError: 'config', Unschedulable: 'place', CrashLoopBackOff: 'exit', Error: 'exit',
};
/** A container that was ended for its memory waits in the same word as one that ended by itself. */
const causeKindOf = (cause: Fields | undefined): CauseKind | undefined => !cause || cause.problem === false ? undefined
  : /\(OOMKilled\)/.test(textOf(cause.message) ?? '') ? 'memory' : causes[textOf(cause.reason) ?? ''] ?? (count(cause.exitCode) > 0 ? 'exit' : undefined);

/** The cause in one line, and below it where it is, in the word of Kubernetes, with what else was said of it. */
function reasonOf(cause: Fields): { readonly title: string; readonly brief?: string; readonly message: string | undefined } {
  const message = textOf(cause.message), reason = textOf(cause.reason) ?? 'Not ready';
  const end = message?.search(/[.!?](?:\s|$)/) ?? -1, first = end < 0 ? message : message!.slice(0, end);
  if (!first || first === 'Details withheld') return { title: reason, message: because(cause) };
  const image = textOf(cause.image);
  const pull = image && first.endsWith('could not be pulled') ? { title: `Image not pulled: ${image}`, brief: image.slice(image.lastIndexOf('/') + 1).replace(/@.*/, '') } : { title: first, brief: first.split(': ')[0] };
  const code = count(cause.exitCode);
  if (code > 0) {
    const word = /\((\w+)\)/.exec(message ?? '')?.[1], ended = `exit ${code}${word ? ` ${word}` : ''}`;
    return { title: `${reason} · ${ended}`, brief: ended, message: because(cause) };
  }
  if (reason === 'ContainersNotReady') return { title: 'Not ready', message: because(cause) };
  return { ...pull, title: clip(pull.title), message: because({ ...cause, message: message!.slice(first.length + 1).trim() || undefined }) };
}

/** One part of the answer, or why it has none. */
function answered<T>(field: unknown, read: (value: Fields) => T): Known<T> {
  const fields = members(field), value = fields?.state === 'known' ? members(fields.value) : undefined;
  if (value) return known(read(value));
  return fields?.state === 'denied' ? denied(textOf(fields.needs) ?? 'read access to it') : unknown(sentence(textOf(fields?.reason) ?? 'Not read yet'));
}

/** `gone`: the release was uninstalled, so nobody expects its objects. */
function liveObject(fields: Fields, gone: boolean): Known<LiveObject> {
  const said = textOf(fields.reason), reason = said && sentence(said);
  switch (fields.state) {
    case 'observed': break;
    case 'denied': return denied(textOf(fields.needs) ?? 'read access to this object');
    // An absent object with a reason may well have done its work, such as a Job that Kubernetes removes after it.
    case 'absent': return { state: 'absent', reason: reason?.startsWith('It may have finished') ? 'May have finished' : reason, expected: !gone && !reason };
    case 'notServed': return { state: 'unknown', reason: reason ?? 'The cluster does not serve this kind', word: 'Kind not served' };
    case 'unauthenticated': return { state: 'unknown', reason: reason ?? 'The cluster did not accept the login', word: 'Login not accepted' };
    default: return { state: 'unknown', reason: reason ?? 'The cluster gave no usable answer', word: 'No answer' };
  }
  const created = instant(fields.created), verdict = members(fields.health), word = verdict && healthWords[String(verdict.word)];
  const other = fields.owner === 'other' ? textOf(fields.claimedBy) ?? 'another release' : undefined;
  const readAt = fields.followed === false ? instant(fields.at) : undefined;
  const images = texts(fields.images), noted = [
    ...(images.length ? [{ label: images.length > 1 ? 'Images' : 'Image', value: images.join(', '), mono: true }] : []),
    ...(fields.owner === 'unmarked' ? [{ label: 'Helm owner', value: 'Unmarked' }] : []),
  ];
  const facts = noted.length ? noted : undefined, owned = fields.owner === 'release';
  const uid = textOf(fields.uid);
  if (other) return known({ uid, state: face('attention', 'Other release'), problem: { title: `Owned by ${other}` }, readAt, created, facts, owned });
  if (!verdict || !word) return known({ uid, state: fields.deleting === true ? face('progress', 'Deleting') : face('info', 'Present'), readAt, created, facts, owned });
  const ready = amountOf(verdict.ready), desired = amountOf(verdict.desired), problem = verdict.problem === true, cause = members(verdict.cause);
  const replicas = ready === undefined || desired === undefined ? undefined : { ready, desired };
  return known({
    uid, state: healthFace({ word, ready, desired, problem }), readAt, created, facts, owned, replicas, served: members(members(fields.pods)?.value)?.served === true || undefined, images: images.length ? images : undefined,
    ...(problem || word === 'Degraded' ? { problem: { title: replicas && replicas.ready < replicas.desired ? readyOf(replicas.ready, replicas.desired) : textOf(verdict.reason) ?? (word === 'Progressing' ? 'Rollout stopped' : 'Failed'), message: cause ? because(cause) : told(verdict), since: instant(verdict.since) } } : {}),
  });
}

/** Whose the object of a record is, when it is not the release's: what Helm writes on all that it makes. */
export function strangerIn(body: unknown, { namespace, name }: ReleaseName): string | undefined {
  const marks = members(members(members(body)?.metadata)?.annotations), of = textOf(marks?.['meta.helm.sh/release-name']), at = textOf(marks?.['meta.helm.sh/release-namespace']);
  return of === name && at === namespace ? undefined : of ? `belongs to ${at ?? '?'}/${of}` : `has no mark of ${name}`;
}

/** An object of the manifest, as the answer names it: where it was looked for, beside what the manifest says. */
type Placed = { readonly id: ObjectId; readonly kind: string; readonly name: string; readonly namespace: string; readonly fields: Fields };

/** `apps/Deployment//web` as `Deployment web`. A list names no object of a release in any other way. */
function titleIn(id: ObjectId): string {
  const [, kind, , name] = id.split('/');
  return kind && name ? `${kind} ${name}` : 'A workload';
}

/** What the backend says of all the workloads together. `podId` finds the Pod that explains it. */
export function healthIn(field: unknown, notJudged: readonly ObjectId[] = [], podId: (workload: ObjectId, name: string) => ObjectId | undefined = () => undefined): Known<Health> {
  const judged = members(field);
  if (judged?.state === 'denied') return denied(textOf(judged.needs) ?? 'read access to the workloads');
  const value = judged?.state === 'known' ? members(judged.value) : undefined, word = value && healthWords[String(value.word)];
  if (!judged || !value || !word) return unknown(sentence(textOf(judged?.reason) ?? 'The state of the workloads could not be judged'));
  const ready = amountOf(value.ready), desired = amountOf(value.desired), problem = value.problem === true;
  const failing = texts(value.failing), unobserved = texts(judged.unobserved), cause = members(value.cause);
  const first = failing[0] === undefined ? undefined : titleIn(failing[0]);
  const others = failing.length > 1 ? ` +${failing.length - 1}` : '';
  const title = `${cause ? reasonOf(cause).title : word === 'Missing' ? `Missing: ${first ?? 'a workload'}`
    : word === 'Degraded' || (word === 'Progressing' && problem) ? `${first ?? 'A workload'}: ${textOf(value.reason) ?? (word === 'Degraded' ? 'failed' : 'rollout stopped')}`
    : ready !== undefined && desired !== undefined ? readyOf(ready, desired) : word}${others}`;
  const pod = textOf(cause?.pod), workload = textOf(cause?.workload), verdict = told(value);
  const opens = pod && workload ? podId(workload, pod) : undefined;
  const detail = [
    cause ? `${pod ? `Pod ${pod}. ` : ''}${because(cause)}` : first && verdict && `${first}: ${stop(verdict)}`,
    failing.length > 1 && `Also: ${failing.slice(1, 4).map(titleIn).join(', ')}${failing.length > 4 ? ` and ${failing.length - 4} more` : ''}.`,
  ].filter(Boolean).join(' ');
  const gaps = [
    count(value.unmarked) > 0 && `${plural(count(value.unmarked), 'workload')} without Helm marks`,
    unobserved.length > 0 && `${plural(unobserved.length, 'workload')} unknown`,
    notJudged.length > 0 && `Pods not counted: ${notJudged.slice(0, 3).map(titleIn).join(', ')}${notJudged.length > 3 ? ` +${notJudged.length - 3}` : ''}`,
  ].filter(Boolean).join(' · ');
  return known({ word, ready, desired, problem, title, detail: detail || undefined, gaps: gaps || undefined, cause: causeKindOf(cause), since: instant(value.since), failing: opens ? [opens, ...failing] : failing });
}

/** Which tools marked the objects that were seen. It stands beside the health, because both come from one look at the same objects. */
export function managerIn(field: unknown): Known<Manager> {
  const told = members(members(field)?.manager);
  if (!told || !Array.isArray(told.items)) return unknown('What manages it is not read yet');
  const found = each(told.items, ({ tool, kind, namespace, name, objects }) => {
    const of = textOf(kind), called = textOf(name);
    return (tool === 'flux' || tool === 'argo') && of && called ? { kind: tool, object: { kind: of, namespace: textOf(namespace), name: called }, objects: count(objects) } as const : undefined;
  });
  const of = count(told.of);
  // Most of the objects say it, or it is a stray label.
  return known({ tools: found.filter(({ objects }) => objects * 2 > of), stray: found.filter(({ objects }) => objects * 2 <= of), of });
}

// ---- What the workloads made, and what stands around them ----

type Around = {
  /** ReplicaSets and Pods, each under what owns it by UID. */
  readonly made: readonly Member[]; readonly pods: Known<PodsRead>;
  readonly path: Known<readonly Edge[]>; readonly routes: readonly Gap[]; readonly services: readonly Gap[]; readonly needs: readonly Gap[]; readonly neighbours: readonly Neighbour[]; readonly volumes?: Known<Volumes> | undefined;
  /** What is known of an object of the manifest beside its own answer. */
  readonly more: ReadonlyMap<ObjectId, Partial<LiveObject>>;
};

/** An object that is in the namespace of its release says none, as in the manifest. */
const refIn = (release: ReleaseName, namespace: string, ref: Omit<ObjectRef, 'namespace'>): ObjectRef => ({ ...ref, version: 'v1', namespace: namespace === homeOf(release) ? undefined : namespace });

/** Cores are parts of one, so these are no counts. */
const boundOf = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
const amountsOf = (field: unknown) => { const amounts = members(field); return amounts && { cpu: boundOf(amounts.cpu), memory: boundOf(amounts.memory) }; };
function podState(fields: Fields): LiveObject {
  const cause = members(fields.cause), restarts = count(fields.restarts);
  const problem = cause?.problem === true, image = textOf(cause?.image);
  const state: Face = cause ? face(problem ? 'error' : 'progress', textOf(cause.reason) ?? 'Not ready') : face('healthy', 'Ready');
  return {
    state, uid: textOf(fields.uid), created: instant(fields.created), pod: { ready: !cause, neverReady: cause?.neverReady === true || undefined, node: textOf(fields.node), restarts, requests: amountsOf(fields.requests), limits: amountsOf(fields.limits) },
    ...(cause && problem ? { problem: { ...reasonOf(cause), since: instant(cause.since) } } : {}),
    ...(image ? { facts: [{ label: 'Image', value: image, mono: true }] } : {}),
  };
}

/** The one stored revision that a set or a Pod is of. */
const templateOf = ({ template }: Fields) => amountOf(template) || undefined;

function madeBy({ id: owner, kind, namespace, fields }: Placed, release: ReleaseName): readonly Member[] {
  const made: Member[] = [], sets = new Map<string, ObjectId>();
  const listed = <T>(field: unknown, read: (item: Fields) => T | undefined) => valueOf(answered(field, value => each(value.items, read))) ?? [];
  const verdict = members(fields.health), stuck = verdict?.problem === true || verdict?.word === 'degraded';
  const all = listed(fields.replicaSets, item => item);
  all.forEach(item => {
    const name = textOf(item.name);
    if (!name) return;
    const ready = count(item.ready), desired = count(item.desired), ref = refIn(release, namespace, { group: 'apps', kind: 'ReplicaSet', name });
    sets.set(name, idOf(ref));
    made.push({ id: idOf(ref), ref, relation: 'controller', owner, template: templateOf(item), live: known({
      uid: textOf(item.uid), state: healthFace(desired === 0 ? { word: 'Scaled to zero' } : { word: ready < desired ? 'Progressing' : 'Ready', ready, desired, problem: stuck }), created: instant(item.created), replicas: { ready, desired },
      rollout: all.length > 1 ? item.newest === true ? 'current' : 'previous' : undefined,
    }) });
  });
  // A Pod of the manifest is its own workload.
  if (kind === 'Pod') return made;
  listed(fields.pods, item => {
    const name = textOf(item.name);
    if (!name) return undefined;
    const ref = refIn(release, namespace, { group: '', kind: 'Pod', name });
    made.push({ id: idOf(ref), ref, relation: 'controller', owner: sets.get(textOf(item.replicaSet) ?? '') ?? owner, template: templateOf(item), live: known(podState(item)) });
    return undefined;
  });
  return made;
}

/** The first reason why one of these parts has no answer. A refusal comes first, because somebody can do something about it. */
function gapOf(parts: readonly Known<unknown>[]): Unanswered | undefined {
  const refused = parts.find(part => part.state === 'denied'), silent = parts.find(part => part.state === 'unknown');
  return (refused ?? silent);
}

/** Why a kind has no answer, for each namespace that gave none. */
function gapsIn(field: unknown): readonly Gap[] {
  const whole = answered(field, () => undefined), some = each(members(field)?.gaps, (gap): Gap => ({ namespace: textOf(gap.namespace), why: answered(gap, () => undefined) as Unanswered }));
  const more = whole.state === 'known' ? count(members(members(field)?.value)?.more) : 0;
  return some.length ? some : more ? [{ why: unknown(`${more} not listed`) }] : whole.state === 'known' || whole.state === 'stale' ? [] : [{ why: whole }];
}

const portsOf = (field: unknown) => {
  const ports = each(field, ({ port, protocol, name }) => typeof port === 'number' ? `${port}${typeof protocol === 'string' && protocol !== 'TCP' ? `/${protocol}` : ''}${textOf(name) ? ` ${textOf(name)}` : ''}` : undefined);
  return ports.length ? [{ label: 'Ports', value: ports.join(', ') }] : [];
};
/** `spec.rules[0]`. The path is not in the answer: it can be a credential. */
const ruleField = (rule: Fields | undefined) => typeof rule?.index === 'number' ? `spec.rules[${rule.index}]` : rule ? 'spec.defaultBackend' : 'spec.rules';
function volumeOf(item: Fields): Volume | undefined {
  const name = textOf(item.name), phase = textOf(item.phase), asked = textOf(item.size), bytes = quantityOf(asked);
  return name === undefined ? undefined : {
    ref: { group: '', version: 'v1', kind: 'PersistentVolumeClaim', namespace: textOf(item.namespace), name }, size: bytes === undefined ? asked : bytesText(bytes), storageClass: textOf(item.class), usedBy: textOf(item.usedBy),
    state: item.deleting === true ? face('progress', 'Deleting') : phase === 'Bound' ? face('healthy', phase) : phase === 'Lost' || phase === 'Missing' ? face('error', phase) : face('attention', phase ?? 'No state'),
  };
}
function around(body: Fields, objects: readonly Placed[], release: ReleaseName): Around {
  const workloads = objects.filter(({ fields }) => fields.pods !== undefined);
  const made = workloads.flatMap(item => madeBy(item, release));
  const asked = workloads.map(({ fields }) => answered(fields.pods, value => ({ total: count(value.total), ready: count(value.ready), more: count(value.more), ended: count(value.ended) })));
  const judged = objects.some(({ fields }) => fields.state === 'observed' && fields.health !== undefined && fields.owner !== 'other');
  const found = asked.flatMap(part => valueOf(part) ?? []), gap = gapOf(asked);
  const sum = (key: 'total' | 'ready' | 'more' | 'ended') => found.reduce((all, part) => all + part[key], 0);
  const pods = gap && !found.length ? gap : judged && !workloads.length ? unknown('Pods are not in this answer') : known<PodsRead>({ total: sum('total'), ready: sum('ready'), more: sum('more'), ended: sum('ended') || undefined, gap });

  const more = new Map<ObjectId, Partial<LiveObject>>();
  const byName = new Map([...objects].reverse().map(({ id, kind, namespace, name }) => [`${kind}/${namespace}/${name}`, id]));
  const find = (kind: string, { namespace, name }: Fields) => byName.get(`${kind}/${String(namespace)}/${String(name)}`);
  const items = (field: unknown) => answered(field, value => each(value.items, item => item));
  const add = (id: ObjectId, next: Partial<LiveObject>) => { const before = more.get(id); more.set(id, { ...before, ...next, facts: [...before?.facts ?? [], ...next.facts ?? []] }); };
  const edges = new Map<string, Edge>(), neighbours = new Map<ObjectId, Neighbour>(), unread: Gap[] = [...gapsIn(body.services)], needs: Gap[] = [];
  const owners = new Map(made.flatMap(item => item.relation === 'controller' ? [[item.id, item.owner] as const] : []));
  const rootOf = (id: ObjectId) => { let at = id; for (let above = owners.get(at); above; above = owners.get(at)) at = above; return at; };
  const services = items(body.services), ingresses = items(body.ingresses);
  const beside = (item: Neighbour) => { if (!neighbours.has(item.id)) neighbours.set(item.id, item); return item.id; };
  const outside = (kind: string, namespace: string, name: string, live: Known<LiveObject>, of?: string) => {
    const ref = refIn(release, namespace, { group: kind === 'Ingress' ? 'networking.k8s.io' : ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet'].includes(kind) ? 'apps' : '', kind, name });
    return beside({ id: idOf(ref), ref, relation: 'neighbour', of, live });
  };
  // Of several fields that say the same, the one that does not work.
  const lead = (edge: Edge) => { const at = `${edge.from}>${edge.to}`, before = edges.get(at); if (!before || (edge.fault && !before.fault)) edges.set(at, edge); };
  for (const item of valueOf(services) ?? []) {
    const id = find('Service', item), name = textOf(item.name), type = textOf(item.type) ?? 'Service', elsewhere = textOf(item.externalName);
    if (!name || (!id && item.manifest !== false)) continue;
    if (type === 'ExternalName') {
      const live = { state: face('info', elsewhere ?? type), facts: [{ label: 'Type', value: type }], type, elsewhere };
      if (id) add(id, live); else outside('Service', textOf(item.namespace) ?? '', name, known({ ...live, uid: textOf(item.uid) }), textOf(item.claimedBy));
      continue;
    }
    const behind = answered(item.endpoints, value => ({ ready: count(value.ready), notReady: count(value.notReady), pods: each(value.pods, pod => textOf(pod.name)) }));
    if (id && isUnanswered(behind) && !unread.some(gap => gap.namespace === item.namespace)) unread.push({ namespace: textOf(item.namespace), why: behind });
    const seen = valueOf(behind);
    const live = { state: face('info', seen ? `${type} · ${seen.ready + seen.notReady ? `${seen.ready}/${seen.ready + seen.notReady} ready` : 'no endpoints'}` : type), facts: portsOf(item.ports), type, ...(seen ? { endpoints: { ready: seen.ready, notReady: seen.notReady }, others: each(item.others, ({ pods: all }) => count(all)).reduce((sum, all) => sum + all, 0) || undefined } : {}) };
    if (!id) { outside('Service', textOf(item.namespace) ?? '', name, known({ ...live, uid: textOf(item.uid) }), textOf(item.claimedBy)); continue; }
    add(id, live);
    const selected = texts(item.workloads);
    // Of several workloads behind it one can have the port, and another one not.
    const [lost] = each(item.noPort, ({ port, pods, of, names }) => ({ port: textOf(port) ?? '', pods: count(pods), of: count(of), names: texts(names) }));
    const word = lost && `Port ${lost.port} missing${lost.pods < lost.of ? ` · ${lost.pods} of ${plural(lost.of, 'Pod')}` : ''}`, space = textOf(item.namespace) ?? '';
    const without = new Set(lost?.names.flatMap(name => made.find(({ ref }) => ref.kind === 'Pod' && ref.name === name && (ref.namespace ?? homeOf(release)) === space)?.id ?? []).map(rootOf));
    for (const to of selected) lead({ from: id, to, kind: 'selects', field: 'spec.selector', fault: !lost || (without.size > 0 && !without.has(to)) ? undefined : word });
    for (const other of each(item.others, value => value)) {
      const runs = textOf(other.kind), named = textOf(other.name), all = count(other.pods), serving = count(other.ready);
      if (!runs || !named) continue;
      const shown = serving < all ? face('attention', `${serving}/${all} ready here`) : face('info', `${plural(all, 'Pod')} here`);
      lead({ from: id, to: outside(runs, textOf(item.namespace) ?? '', named, known({ state: shown, uid: textOf(other.uid) }), textOf(other.claimedBy)), kind: 'selects', field: 'spec.selector' });
    }
    // One without a selector says in its endpoints alone where it leads.
    if (!selected.length) for (const name of seen?.pods ?? []) {
      const pod = made.find(({ ref }) => ref.kind === 'Pod' && ref.name === name && (ref.namespace ?? homeOf(release)) === item.namespace);
      if (pod) lead({ from: id, to: rootOf(pod.id), kind: 'selects', field: 'endpoints[].targetRef' });
    }
  }
  for (const item of valueOf(ingresses) ?? []) {
    const own = find('Ingress', item), name = textOf(item.name), hosts = texts(item.hosts), namespace = textOf(item.namespace) ?? '';
    if (!name) continue;
    const more = count(item.moreRules);
    const live = { state: face('info', hosts.join(', ') || 'Any host'), facts: [{ label: 'Addresses', value: `${count(item.addresses)}` }, ...(more ? [{ label: 'Rules not listed', value: `${more}` }] : [])] };
    if (own) add(own, live);
    const id = own ?? outside('Ingress', namespace, name, known({ ...live, uid: textOf(item.uid) }), textOf(item.claimedBy));
    for (const rule of each(item.rules, rule => rule)) {
      const service = textOf(rule.service);
      if (!service) continue;
      const to = find('Service', { name: service, namespace });
      // Where the Ingress of somebody else leads to other things than ours is no matter of this release.
      if (to ?? own) lead({ from: id, to: to ?? outside('Service', namespace, service, rule.there === false ? { state: 'absent', expected: true } : rule.there === true ? known({ state: face('info', 'Present') }) : unknown('Not read')), kind: 'routes', field: ruleField(rule), fault: rule.noPort === true ? `Port ${typeof rule.port === 'number' ? rule.port : textOf(rule.port) ?? ''} missing` : undefined });
    }
  }
  const volumes = body.claims === undefined ? undefined : answered(body.claims, value => ({ items: each(value.items, volumeOf), more: count(value.more), gaps: Array.isArray(members(body.claims)?.gaps) ? gapsIn(body.claims) : [] }));
  /** The claim of a Pod by its name: what a workload needs is as well known as its volumes. */
  const claimed = new Map((volumes && valueOf(volumes))?.items.map(({ ref, state }) => [`${ref.namespace}/${ref.name}`, state]));
  let unlooked = 0, claims = 0, silent = 0;
  for (const { id, kind: runs, fields } of objects) {
    const uses = members(fields.uses), left = count(uses?.more);
    unlooked += count(uses?.unreadServices);
    claims += count(uses?.unreadClaims);
    // What runs Pods and does not say what they need, such as a CronJob, whose template nobody reads.
    if (!uses && fields.state !== 'absent' && fields.owner !== 'other' && isWorkload({ group: id.slice(0, id.indexOf('/')), kind: runs, name: '' })) silent += 1;
    if (left) add(id, { facts: [{ label: 'Needs not listed', value: `${left}` }] });
    for (const use of each(uses?.items, use => use)) {
      const kind = textOf(use.kind), name = textOf(use.name), namespace = textOf(use.namespace) ?? '';
      if (!kind || !name) continue;
      const state = kind === 'PersistentVolumeClaim' ? claimed.get(`${namespace}/${name}`) : undefined;
      const to = find(kind, { name, namespace }) ?? outside(kind, namespace, name, use.missing === true || state?.label === 'Missing' ? { state: 'absent', expected: true } : state ? known({ state }) : unknown('Not read'));
      lead({ from: id, to, kind: 'needs', field: textOf(use.field) ?? 'spec.template', named: use.named === true || undefined });
    }
  }
  if (unlooked) unread.push({ why: unknown(`${plural(unlooked, 'address', 'addresses')} not looked for`) });
  const unnamed = [silent > 0 && `${plural(silent, 'workload')} not read`, claims > 0 && `${plural(claims, 'claim')} not known`].filter(Boolean).join(' · ');
  if (unnamed) needs.push({ why: unknown(unnamed) });
  for (const [kind, field] of [['Disruption budgets', body.budgets], ['Autoscalers', body.autoscalers]] as const) for (const gap of gapsIn(field)) if (gap.why.state === 'denied') needs.push({ ...gap, kind });
  for (const item of valueOf(items(body.budgets)) ?? []) {
    const id = find('PodDisruptionBudget', item);
    if (id) add(id, { state: face('info', `${count(item.allowed)} may stop now`), keeps: `${count(item.desired)}`, facts: [{ label: 'Healthy Pods', value: `${count(item.healthy)} of ${count(item.expected)}` }] });
  }
  for (const item of valueOf(items(body.autoscalers)) ?? []) {
    const id = find('HorizontalPodAutoscaler', item), range = `${count(item.min)} to ${count(item.max)}`;
    const target = textOf(item.target) ?? '', [kind = '', name = ''] = target.split('/');
    if (id) add(id, {
      state: item.active === false ? face('attention', 'Not active') : face('info', `${count(item.current)} of ${range}`),
      ...(item.active === false ? { problem: { title: 'Not scaling', message: textOf(item.reason) } } : {}),
      facts: [{ label: 'Scales', value: target.replace('/', ' ') }, { label: 'Replicas', value: range }, ...(item.limited === true ? [{ label: 'Limited', value: 'Out of range' }] : [])],
    });
    else {
      const scaled = find(kind, { name, namespace: item.namespace });
      if (scaled) add(scaled, { facts: [{ label: 'Autoscaler', value: `${textOf(item.name) ?? target}, ${range} (other release)` }] });
    }
  }
  for (const { ref, state } of (volumes && valueOf(volumes))?.items ?? []) {
    const id = find(ref.kind, ref);
    // One with the marks of another release says that, and not how it does.
    if (id && objects.find(object => object.id === id)?.fields.owner !== 'other') add(id, { state });
  }
  return { made, volumes, pods, path: known([...edges.values()]), routes: gapsIn(body.ingresses), services: unread, needs, neighbours: [...neighbours.values()], more };
}

export type Live = Pick<ReleaseFacts, 'health' | 'manager' | 'pods' | 'path' | 'routes' | 'services' | 'needs' | 'neighbours' | 'volumes' | 'access'> & {
  readonly revision: number; readonly at: string;
  readonly objects: ReadonlyMap<ObjectId, Known<LiveObject>>; readonly made: readonly Member[];
  /** The namespaces of the objects whose kind the cluster was asked for: empty for one of the whole cluster. */
  readonly spaces: ReadonlyMap<ObjectId, string>;
};
/** Undefined: the answer cannot be verified. */
export function liveOf(body: unknown, release: ReleaseName, gone: boolean): Live | undefined {
  const fields = members(body), at = instant(fields?.at);
  if (!fields || !at || !members(fields.health) || typeof fields.revision !== 'number') return undefined;
  const placed = each(fields.objects, (item): Placed | undefined => {
    const id = textOf(item.id), kind = textOf(item.kind), name = textOf(item.name);
    return id && kind && name ? { id, kind, name, namespace: textOf(item.namespace) ?? '', fields: item } : undefined;
  });
  const { more, made, ...rest } = around(fields, placed, release);
  const objects = new Map(placed.map(({ id, fields: item }) => {
    const live = liveObject(item, gone), added = more.get(id);
    return [id, live.state === 'known' && added ? known({ ...live.value, ...added, facts: [...live.value.facts ?? [], ...added.facts ?? []] }) : live] as const;
  }));
  // An answer without a namespace says something only where the cluster knew the kind.
  const spaces = new Map(placed.flatMap(({ id, namespace, fields: { state } }) => namespace || state === 'observed' || state === 'absent' || state === 'denied' ? [[id, namespace] as const] : []));
  const podId = (workload: ObjectId, name: string) => {
    const sets = new Set([workload, ...made.filter(item => item.relation === 'controller' && item.owner === workload).map(item => item.id)]);
    return made.find(item => item.ref.kind === 'Pod' && item.ref.name === name && item.relation === 'controller' && sets.has(item.owner))?.id;
  };
  return { revision: fields.revision, at, objects, spaces, made, health: healthIn(fields.health, texts(fields.notJudged), podId), manager: managerIn(fields.health), access: accessOf(fields, release, answered), ...rest };
}

const refused = ({ state }: Fields) => state === 'denied' || state === 'unauthenticated';
/** When a kind was last refused that only tells something of an object, as the Pods of a workload. */
export const partRefusedAt = (body: unknown): string | undefined => instant(members(body)?.refusedAt);
const oldest = (body: unknown, of: (object: Fields) => boolean) => [...each(members(body)?.objects, object => of(object) ? instant(object.at) : undefined)].sort()[0];
/** Since when nobody looked again at some object, of those that no watch tells about. A login that was refused is asked again only at a press: the question can start a program. */
export const oldestRead = (body: unknown): string | undefined =>
  [partRefusedAt(body), oldest(body, object => object.state === 'denied' || (object.state === 'observed' && object.followed === false))].filter(at => at !== undefined).sort()[0];
/** Since when nobody asked again for an object that was refused. */
export const refusedAt = (body: unknown): string | undefined => oldest(body, refused);

/** The moments of an answer that a page tells an age of. */
export function momentsOf(body: unknown): readonly (string | undefined)[] {
  const fields = members(body);
  const pods = each(fields?.objects, object => each(members(members(object.pods)?.value)?.items, pod => instant(members(pod.cause)?.since) ?? instant(pod.created)));
  return [instant(fields?.at), ...pods.flat()];
}
