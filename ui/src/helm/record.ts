import { count, each, instant, members, sentence, textOf, texts, type Fields, oneOf } from './fields';
import { healthIn, liveOf, managerIn, partRefusedAt, refusedAt } from './live';
import { absent, apiVersionOf, idOf, isUnanswered, known, masked, text as shown, unknown, valueOf, type ChangeSet, type ChangedObject, type Connection, type FieldChange, type HookMember, type HookRun, type Operation, type Known, type LiveObject, type Member, type Neighbour, type ObjectId, type ObjectRef, type Place, type Reading, type ReleaseFacts, type ReleaseName, type ReleaseRow, type Revision, type StoredObject, type StoredText, type Twin } from './views/facts';
import { helmStatusOf, hookStatusOf, isPending, isStuck, quietAt, unseen } from './views/words';

// The one way from a record of the backend to what the views may know. It copies display fields
// by name and keeps nothing of the body, so a field that the backend should not have sent never gets further.

/** Everything that a stored record cannot answer. */
const notRead = {
  health: { ...unknown('The state of the workloads is not read yet'), word: 'Loading' }, manager: unknown('What manages it is not read yet'),
  pods: unknown('The Pods are not read yet'), path: unknown('The path is not read yet'), access: unknown('Its addresses are not read yet'),
  live: unknown('Its state is not read yet'), logs: unknown('Its logs are not read here'), change: unknown('What it changed is not read yet'),
} as const;

type Stored = Pick<Revision, 'number' | 'status' | 'at' | 'chart' | 'version' | 'app' | 'note' | 'comment' | 'unread' | 'by' | 'origin'>;
/** Why the record behind a label was not read. An answer from before there was such a word holds read records only. */
function unreadOf({ payload, problem }: Fields): string | undefined {
  if (payload === undefined || payload === 'read' || payload === 'unreadable') return undefined;
  if (payload === 'pending' || payload === 'skipped') return 'The record is not read yet';
  return textOf(problem)?.replace(/\.$/, '') ?? 'The record could not be read';
}
function storedOf(fields: Fields): Stored | undefined {
  const { revision } = fields;
  const word = textOf(fields.status);
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || !word) return undefined;
  const status = helmStatusOf(word);
  // Nothing is known of a record that was not decoded. An older chart never stands in for it.
  if (status === 'Unreadable') return { number: revision, status, unread: 'The record could not be decoded' };
  const unread = status === 'Not read' ? 'The record is not read yet' : unreadOf(fields);
  if (unread) return { number: revision, status, unread };
  const said = textOf(fields.description), note = said === 'Details withheld.' ? 'Withheld' : said;
  return { number: revision, status, at: instant(fields.updated), chart: textOf(fields.chart), version: textOf(fields.chartVersion), app: textOf(fields.appVersion), note, comment: textOf(fields.note), by: textOf(fields.by), origin: originOf(fields.from) };
}
const storageOf = (word: unknown) => word === 'configmap' ? 'ConfigMaps' : 'Secrets';
function alsoOf(value: unknown): Twin | undefined {
  const fields = members(value), stored = fields && storedOf(fields);
  return stored && { storage: storageOf(fields.storage), revision: stored.number, status: stored.status };
}
/** The source of a chart, as the plugin names it. */
export function originOf(value: unknown): { readonly id: string; readonly mark: string } | undefined {
  const fields = members(value), id = textOf(fields?.source);
  return id ? { id, mark: textOf(fields?.mark) ?? '' } : undefined;
}
export function rowOf(body: unknown, { key, visual }: { readonly key: string; readonly visual?: string }): ReleaseRow | undefined {
  const fields = members(body), metadata = members(fields?.metadata);
  const name = textOf(metadata?.name), namespace = textOf(metadata?.namespace);
  const stored = fields && storedOf(fields);
  if (!name || !namespace || !stored) return undefined;
  const { number, status, at, chart, version, app, note, comment, unread, origin } = stored;
  return { key, visual, name, namespace, revision: number, status, updated: at, firstDeployed: instant(fields.firstDeployed), origin, chart, version, app, note: comment ?? note, unread, installedIn: textOf(fields.installedIn), storage: storageOf(fields.storage), also: alsoOf(fields.also), quiet: instant(fields.stale), over: fields.over === true || undefined, awaited: fields.payload === 'pending' || undefined, health: status === 'Uninstalled' ? absent : fields.health === undefined ? notRead.health : healthIn(fields.health), manager: managerIn(fields.health), refused: members(fields.health)?.refused === true || undefined };
}

function refOf(item: Fields): ObjectRef | undefined {
  const kind = textOf(item.kind), name = textOf(item.name);
  if (!kind || !name) return undefined;
  const [group, version] = /^(?:(.*)\/)?([^/]*)$/.exec(textOf(item.apiVersion) ?? '')?.slice(1) ?? [];
  return { group: group ?? '', version: version || undefined, kind, name, namespace: textOf(item.namespace) };
}

const partial = 'One of the two records was not read whole';
const chartOf = ({ chart, version }: Stored) => [chart, version].filter(Boolean).join(' ');
/** The chart and the app version of two records, where they moved. */
function movedOf(row: Stored, older: Stored): readonly FieldChange[] {
  const moved = (field: FieldChange['field'], label: string, from = 'none stated', to = 'none stated'): readonly FieldChange[] => from === to ? [] : [{ field, label, from: shown(from), to: shown(to) }];
  const sameChart = row.chart === older.chart;
  return [...moved('chart', 'Chart', sameChart ? older.version : chartOf(older), sameChart ? row.version : chartOf(row)), ...moved('app', 'App', older.app, row.app)];
}
/** The images and the numbers of replicas that moved, as the backend tells them of what runs Pods. What it masks is only said to have changed. */
function mainOf(objects: readonly Fields[]): readonly FieldChange[] {
  const found = objects.flatMap(object => {
    const name = textOf(object.name), ref = refOf(object), of = name && `${name}${object.kind === 'Deployment' ? '' : ` (${textOf(object.kind)})`}`;
    return each(object.fields, placeOf).flatMap(({ path, from = shown('not set'), to = shown('not set') }) => {
      const container = /\bcontainers\[(.*)\]\.image$|\binitContainers\[(.*)\]\.image$/.exec(path)?.slice(1).find(Boolean);
      const field = container ? 'image' as const : path === 'spec.replicas' ? 'replicas' as const : undefined;
      return field ? [{ field, from, to, id: ref && idOf(ref), of: [of, container !== '*' && container].filter(Boolean).join('/') }] : [];
    });
  });
  return (['image', 'replicas'] as const).flatMap(field => {
    const label = field === 'image' ? 'Image' : 'Replicas', all = found.filter(item => item.field === field);
    // One release often runs one image in several workloads. The same step is told once.
    const steps = new Map<string, typeof all>();
    for (const item of all) { const step = item.from.masked || item.to.masked ? item.of : `${item.from.text} ${item.to.text}`; steps.set(step, [...steps.get(step) ?? [], item]); }
    return [...steps.values()].map(items => { const { from, to, of } = items.at(-1)!; return { field, label: steps.size > 1 ? `${label} ${of}` : label, from, to, in: items.flatMap(({ id }) => id ?? []) }; });
  });
}
function changedObject(object: Fields): ChangedObject | undefined {
  const ref = refOf(object);
  const { change } = object;
  return ref && (change === 'added' || change === 'removed' || change === 'differs' || change === 'kept' || change === 'mayRemain') ? { id: `${idOf(ref)}${object.hook === true ? '#hook' : ''}`, ref, change, hook: object.hook === true, was: textOf(object.was) } : undefined;
}
const hooksIn = (value: unknown) => { const fields = members(value); return fields && { added: count(fields.added), removed: count(fields.removed), differs: count(fields.differs) }; };
const behindIn = (value: unknown) => { const fields = members(value), all = fields && count(fields.count); return all ? { count: all, of: (Array.isArray(fields.of) ? fields.of : []).filter(item => typeof item === 'number'), listed: each(fields.objects, refOf) } : undefined; };
const operationOf = (fields: Fields): Operation => ({ operation: oneOf(fields.operation, 'install', 'upgrade', 'rollback', 'delete'), finished: fields.finished === true, stoppedAt: oneOf(fields.stoppedAt, 'before', 'after') });
/** `against`: the last revision before it that finished, which the plugin names. It need not be the one before. */
function changeOf(row: Stored, stored: readonly Stored[], item: unknown, omitted: number): Known<ChangeSet> {
  const fields = members(item), against = count(fields?.against), older = stored.find(({ number }) => number === against);
  if (!fields || !against || !older) {
    const unproven = count(fields?.unproven);
    return row.number === 1 || fields?.first === true ? absent
      : unknown(against ? partial : stored.some(({ number }) => number === unproven) ? `Whether r${unproven} finished is unknown` : omitted ? 'Older records are stored but were not read' : 'No older record is stored, so what it changed is unknown');
  }
  if (!row.chart || !older.chart) return unknown(partial);
  return known({
    against, fields: [...mainOf(each(fields.objects, object => object)), ...movedOf(row, older)],
    unlisted: each(fields.objects, object => count(object.moreFields)).reduce((sum, more) => sum + more, 0),
    values: fields.valuesKnown === true ? known({ settings: count(fields.settings), names: each(fields.values, value => { const name = textOf(value.name); return name ? { name, settings: count(value.settings) } : undefined; }) }) : unknown(partial),
    objects: fields.objectsKnown === true ? known({
      added: count(fields.added), removed: count(fields.removed), differs: count(fields.differs), kept: count(fields.kept), mayRemain: count(fields.mayRemain), behind: behindIn(fields.behind), hooks: hooksIn(fields.hooks), unidentified: fields.unidentified === true,
      listed: each(fields.objects, changedObject),
    }) : unknown(partial),
  });
}

function placeOf(field: Fields): Place | undefined {
  const path = textOf(field.path), { change, hidden } = field;
  if (!path || (change !== 'added' && change !== 'removed' && change !== 'differs' && change !== 'order')) return undefined;
  // A side without its text is masked, whatever else the answer says of it.
  const side = (value: unknown) => hidden === false && typeof value === 'string' ? shown(value) : masked;
  return { path, change, from: change === 'added' || change === 'order' ? undefined : side(field.from), to: change === 'removed' || change === 'order' ? undefined : side(field.to) };
}
/** Two stored revisions, place by place. Undefined: the answer is not about these two. */
export function comparisonOf(body: unknown, { namespace, name }: ReleaseName, from: number, to: number): Known<ChangeSet> | undefined {
  const fields = members(body), metadata = members(fields?.metadata);
  const older = members(fields?.from), newer = members(fields?.to), manifest = members(fields?.manifest), values = members(fields?.values);
  const before = older && storedOf(older), after = newer && storedOf(newer);
  if (!fields || !manifest || !values || metadata?.name !== name || metadata.namespace !== namespace || before?.number !== from || after?.number !== to) return undefined;
  const part = <T>(source: Fields, read: (value: Fields) => T): Known<T> => {
    const value = source.state === 'known' ? members(source.value) : undefined;
    return value ? known(read(value)) : unknown(sentence(textOf(source.reason) ?? partial));
  };
  return known({
    against: from, fields: before.unread || after.unread ? [] : [...mainOf(manifest.state === 'known' ? each(members(manifest.value)?.objects, object => object) : []), ...movedOf(after, before)], notes: fields.notesDiffer === true, withheld: textOf(fields.withheld),
    values: part(values, value => {
      const places = each(value.fields, placeOf);
      return { settings: places.length + count(value.moreFields), names: [], places };
    }),
    objects: part(manifest, value => ({
      added: count(value.added), removed: count(value.removed), differs: count(value.differs), hooks: hooksIn(value.hooks), unidentified: value.unidentified === true,
      listed: each(value.objects, object => { const changed = changedObject(object); return changed && { ...changed, places: each(object.fields, placeOf), more: count(object.moreFields) }; }),
    })),
  });
}

/** The stored text of one object. Undefined: the answer is not about it. */
export function storedTextOf(body: unknown, { namespace, name }: ReleaseName, revision: number, { ref }: StoredObject): Known<StoredText> | undefined {
  const fields = members(body), metadata = members(fields?.metadata);
  if (!fields || metadata?.name !== name || metadata.namespace !== namespace || fields.revision !== revision || typeof fields.yaml !== 'string'
    || fields.kind !== ref.kind || fields.name !== ref.name || fields.apiVersion !== apiVersionOf(ref) || (fields.namespace || undefined) !== ref.namespace) return undefined;
  return known({ text: fields.yaml, hidden: count(fields.hidden), cut: fields.cut === true, withheld: textOf(fields.withheld) });
}

/** Revisions from 1 to the latest that storage no longer holds, as ranges. Unknown, and empty, when older records were left out. */
function missingRevisions(stored: readonly number[], omitted: number): readonly string[] {
  if (omitted) return [];
  const ranges: string[] = [];
  let next = 1;
  for (const number of [...stored].reverse()) {
    if (number > next) ranges.push(number - 1 === next ? `r${next}` : `r${next} to r${number - 1}`);
    next = number + 1;
  }
  return ranges;
}

const stagesIn = (value: unknown): HookRun['stages'] => Object.fromEntries(Object.entries(members(value) ?? {}).flatMap(([stage, word]) => { const said = oneOf(word, 'passed', 'notRun', 'last', 'unknown'); return said ? [[stage, said]] : []; }));
/** Two templates can hold a hook of one name. Each of them is a thing of its own. */
function distinct<T extends Member>(list: readonly T[]): readonly T[] {
  const seen = new Map<string, number>();
  return list.map(item => {
    const before = seen.get(item.id) ?? 0;
    seen.set(item.id, before + 1);
    return before ? { ...item, id: `${item.id}~${before}` } : item;
  });
}

/** How long a state that was read once stands for the state of now, in milliseconds. */
export const OLD_AFTER = 120_000;
type Context = {
  readonly connection: Connection; readonly now: string; readonly reading: Reading;
  /** The body of the answer about the live objects, or why there is none. It can be older than the record. */
  readonly live?: Known<unknown> | undefined;
  /** The answer about the live objects comes again by itself, so it is of now. */
  readonly followed?: boolean | undefined;
};
export function factsOf(row: ReleaseRow, body: unknown, { connection, now, reading, live: answer = notRead.health, followed }: Context): ReleaseFacts {
  const fields = members(body) ?? {};
  const release: ReleaseName = { namespace: row.namespace, name: row.name, installedIn: row.installedIn };
  const omitted = count(fields.omitted), moreObjects = count(fields.moreObjects);
  const gone = row.status === 'Uninstalled' || row.status === 'Uninstalling';
  const live = isUnanswered(answer) ? undefined : liveOf(valueOf(answer), release, gone);
  const why = isUnanswered(answer) ? answer : unknown('The answer about the live state could not be verified');
  // It was true at its moment. Nothing vouches for it after another revision, a lost watch or a failed read.
  // A read that nobody follows is not of now for long either.
  const old = live && (reading.state === 'stale' || answer.state === 'stale' || live.revision !== row.revision || (!followed && Date.parse(now) - Date.parse(live.at) > OLD_AFTER));
  const dated = <T>(fact: Known<T>): Known<T> => old && fact.state === 'known' ? { state: 'stale', value: fact.value, since: live.at } : fact;
  // One object of a followed release can be read once only: a person may get it and not list its kind. That a ConfigMap is there is no verdict, so it does not get old.
  const aged = (fact: Known<LiveObject>): Known<LiveObject> => fact.state === 'known' && fact.value.readAt && fact.value.state.role !== 'info' && Date.parse(now) - Date.parse(fact.value.readAt) > OLD_AFTER ? { state: 'stale', value: fact.value, since: fact.value.readAt } : fact;
  const liveAt = (id: ObjectId): Known<LiveObject> => live ? aged(dated(live.objects.get(id) ?? notRead.live)) : answer === notRead.health ? notRead.live : why;
  const objects = each(fields.objects, (item): Member | undefined => { const ref = refOf(item); return ref && { id: idOf(ref), ref, relation: 'manifest', use: item.use === 'login' || item.use === 'secret' || item.use === 'other' ? item.use : undefined, live: liveAt(idOf(ref)), space: live?.spaces.get(idOf(ref)) }; });
  // Helm notes the end of a hook only at the end of the operation. It makes objects after every hook before them has passed, so a new ReplicaSet tells of that end.
  const applied = Math.max(...(live && !old ? live.made : []).flatMap(({ live: set }) => { const value = valueOf(set); return value?.rollout === 'current' && value.created ? [Date.parse(value.created)] : []; }));
  const hooks = each(fields.hooks, (item): HookMember | undefined => {
    const ref = refOf({ kind: 'Hook', ...item });
    const events = texts(item.events), from = instant(item.started), phase = hookStatusOf(textOf(item.phase), item.waited === true, events.includes('test'));
    // An operation that is over left nothing that runs, whoever ended it. A test can.
    const word = phase === 'Running' && !isPending(row.status) && row.status !== 'Uninstalling' && !events.includes('test') ? 'Unknown' : phase;
    const passed = word === 'Running' && events.length === 1 && /^pre-(install|upgrade|rollback)$/.test(events[0]) && from !== undefined && applied > Date.parse(from);
    return ref && { id: `${idOf(ref)}#${events.join(', ')}`, ref, relation: 'hook', live: notRead.live, revision: row.revision,
      hook: { events, weight: typeof item.weight === 'number' ? item.weight : 0, status: passed ? 'Succeeded' : word, from, to: instant(item.completed), own: item.ran === true, stages: stagesIn(item.stages), logs: notRead.logs } };
  });
  const history = each(fields.history, item => { const stored = storedOf(item); return stored && { stored, change: item.change, did: operationOf(item) }; });
  const rows = history.map(({ stored }) => stored);
  const items = history.map(({ stored, change, did }): Revision => ({
    ...stored, ...did, change: changeOf(stored, rows, change, omitted),
    unusable: stored.status === 'Failed' ? `r${stored.number} was never deployed.` : isPending(stored.status) ? 'It has no result.' : stored.unread ? 'Its record was not read.' : stored.status === 'Deployed' || stored.status === 'Superseded' ? undefined : `Helm records it as ${stored.status.toLowerCase()}.`,
  }));
  // A detail always starts with its latest revision. One that does not still has the row.
  const head = items[0]?.number === row.revision ? items[0] : { number: row.revision, status: row.status, at: row.updated, chart: row.chart, version: row.version, app: row.app, note: row.note, unread: row.unread, change: notRead.change };
  const all = items.length ? items : [head];
  const notes = textOf(fields.notes);
  const deployed = all.find(({ status }) => status === 'Deployed');
  // Helm writes the record when the operation begins and around each hook.
  const began = head.status === 'Uninstalling' ? instant(fields.deleted) : head.at;
  const traces = [began, ...hooks.flatMap(({ hook: { from, to } }) => [from, to])], stuck = isStuck({ status: head.status, health: live ? dated(live.health) : row.health, traces }, now);
  const listed = distinct(objects), back = items.find(item => item.number !== head.number && item.unusable === undefined);
  return {
    connection, release, visual: row.visual, now, reading, observedAt: followed ? live && refusedAt(valueOf(answer)) : live?.at, partRefused: followed && live && partRefusedAt(valueOf(answer)) !== undefined, head, deployed,
    revisions: { items: all, missing: missingRevisions(items.map(({ number }) => number), omitted), omitted },
    // Nothing of a release that was uninstalled is expected to run.
    health: !live ? why : row.status === 'Uninstalled' ? absent : dated(live.health), manager: live ? dated(live.manager) : notRead.manager, drift: [],
    pods: live ? dated(live.pods) : answer === notRead.health ? notRead.pods : why, path: live ? dated(live.path) : answer === notRead.health ? notRead.path : why, routes: live?.routes ?? [], services: live?.services ?? [], needs: live?.needs ?? [], volumes: live?.volumes && dated(live.volumes), neighbours: live?.neighbours.map((item): Neighbour => ({ ...item, live: old && item.live.state === 'absent' ? { state: 'stale', value: { state: unseen.missing }, since: live.at } : dated(item.live) })) ?? [], access: live ? dated(live.access) : answer === notRead.health ? notRead.access : why,
    members: [...listed, ...(live?.made.map((item): Member => ({ ...item, live: dated(item.live) })) ?? []), ...distinct(hooks)],
    coverage: { revision: row.revision, manifest: objects.length + moreObjects, observed: live ? listed.filter(({ live }) => valueOf(live)).length : undefined, denied: listed.filter(({ live }) => live.state === 'denied').map(({ id }) => id), moreObjects, moreHooks: count(fields.moreHooks), unidentified: count(fields.skipped), cut: fields.manifestCut === true },
    ...(isPending(head.status) ? { pending: { stuck, since: began, quietAt: quietAt(traces) } } : {}),
    ...(back ? { rollback: { to: back.number } } : {}),
    record: {
      storage: storageOf(fields.storage), also: alsoOf(fields.also), firstDeployed: instant(fields.firstDeployed), deleted: instant(fields.deleted), ...operationOf(fields), description: textOf(fields.chartDescription), deprecated: fields.deprecated === true,
      notes: notes ? known({ text: notes, cut: fields.notesTruncated === true, hidden: count(fields.notesHidden) }) : absent,
    },
  };
}
