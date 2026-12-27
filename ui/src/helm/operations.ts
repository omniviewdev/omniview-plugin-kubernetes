import { jsonToValue, valueToJSON, type Value } from '@omniviewdev/runtime/ui/v2';

import { amountOf, count, each, instant, members, textOf, texts, type Fields } from './fields';
import { releaseOf, type ReleaseBinding } from './releases';
import { masked, text as shown, type ObjectRef, type ReleaseListFacts, type ReleaseName } from './views/facts';
import type { LiveDiff, LiveObject, LivePlace } from './views/live';
import { brief, grantIds, isOver, refIn, strategies, usual, type Charted, type Check, type Definition, type Fallback, type InstallPlan, type Left, type LiveRun, type Mark, type Options, type PlannedAction, type PlannedChart, type PlannedField, type PlannedHook, type PlannedObject, type PlannedValues, type Reached, type RecoveryPlan, type RollbackPlan, type Rollout, type RolloutItem, type RolloutPod, type Room, type RoomOf, type RolloutSide, type Run, type RunState, type RunStep, type Setter, type StepState, type UninstallPlan, type UpgradePlan, type Warning } from './views/operations';
import { helmStatusOf } from './views/words';

// The one way from an answer about a change of a release to what the views may know of it. An answer that is not what was asked for, or that has a word nobody knows, is no answer.

export const RUN_TYPE = 'helm:runs';
export const PLAN_ROLLBACK = 'helm.release.rollback.plan', ROLL_BACK = 'helm.release.rollback', PLAN_UPGRADE = 'helm.release.upgrade.plan', UPGRADE = 'helm.release.upgrade', PLAN_INSTALL = 'helm.release.install.plan', INSTALL = 'helm.release.install', PLAN_UNINSTALL = 'helm.release.uninstall.plan', UNINSTALL = 'helm.release.uninstall', PLAN_RECOVERY = 'helm.release.recovery.plan', RECOVER = 'helm.release.recover', COMPARE_LIVE = 'helm.release.compare-live', STOP = 'helm.run.stop', READ_LOGS = 'helm.run.logs';

/** The run of one release, or what its newest record says where no run is known. */
export function runOfRelease(plugin: string, connection: string | undefined, { namespace, name }: ReleaseName): ReleaseBinding | undefined {
  const release = releaseOf(plugin, connection, namespace, name);
  return release && { ...release, type: RUN_TYPE, representation: 'helm.run' };
}

const oneOf = <T extends string>(field: unknown, ...words: readonly T[]) => words.find(word => word === field);

function markOf(value: unknown): Mark | undefined {
  const fields = members(value), revision = amountOf(fields?.revision), status = textOf(fields?.status);
  return fields && revision && status ? { revision, status: helmStatusOf(status), chart: textOf(fields.chart), version: textOf(fields.chartVersion), at: instant(fields.updated) } : undefined;
}
function optionsOf(value: unknown): Options {
  const fields = members(value), of = members(fields?.copyOf), cluster = textOf(of?.connection), namespace = textOf(of?.namespace), name = textOf(of?.name);
  return { ...(cluster && namespace && name ? { copyOf: { cluster, namespace, name } } : {}), wait: oneOf(fields?.wait, 'hooks', 'workloads') ?? usual.wait, timeout: amountOf(fields?.timeoutSeconds) ?? usual.timeout, onFailure: oneOf(fields?.onFailure, 'leave', 'removeCreated', 'rollback', 'uninstall') ?? usual.onFailure, deletesData: fields?.deletesData === true,
    ...(fields?.createNamespace === true ? { createNamespace: true } : {}), ...(fields?.skipCrds === true ? { skipCrds: true } : {}),
    ...(fields?.keepHistory === true ? { keepHistory: true } : {}), ...(fields?.skipHooks === true ? { skipHooks: true } : {}), ...(texts(fields?.accept).length ? { accept: texts(fields?.accept) } : {}), ...(textOf(fields?.note) ? { note: textOf(fields?.note) } : {}) };
}
function checkOf(fields: Fields): Check | undefined {
  const id = textOf(fields.id), text = textOf(fields.text);
  return id && text ? { id, title: textOf(fields.title) ?? brief(text), text, state: oneOf(fields.state, 'pass', 'fail') ?? 'unknown', blocks: fields.blocks === true, needs: texts(fields.needs), objects: texts(fields.objects), missing: texts(fields.missing), grave: fields.grave === true, live: fields.missing !== undefined,
    places: each(fields.places, place => { const why = textOf(place.text); return why ? { path: textOf(place.path) ?? '', text: why } : undefined; }), line: amountOf(fields.line), accept: textOf(fields.accept), ...(texts(fields.anew).length ? { anew: texts(fields.anew) } : {}), until: instant(fields.until) } : undefined;
}
function warningOf(fields: Fields): Warning | undefined {
  const id = textOf(fields.id), text = textOf(fields.text);
  return id && text ? { id, title: textOf(fields.title) ?? brief(text), text: [text, textOf(fields.detail)].filter(Boolean).join(': '), objects: texts(fields.objects) } : undefined;
}
/** The object of an entry: its id says how the manifest names it, and its API version is beside it. */
function refOf(fields: Fields): { readonly id: string; readonly ref: ObjectRef } | undefined {
  const id = textOf(fields.id), ref = id === undefined ? undefined : refIn(id);
  if (!id || !ref) return undefined;
  return { id, ref: { ...ref, version: /([^/]+)$/.exec(textOf(fields.apiVersion) ?? '')?.[1] } };
}
function fieldOf(fields: Fields): PlannedField | undefined {
  const path = textOf(fields.path), change = oneOf(fields.change, 'changes', 'drift', 'order');
  if (!path || !change) return undefined;
  if (change === 'order') return { path, change };
  // Only an entry that says it is not hidden shows a text.
  const side = (value: unknown) => fields.hidden !== false ? masked : typeof value === 'string' ? shown(value) : undefined;
  return { path, change, whole: fields.whole === true, stored: side(fields.stored), live: side(fields.live), after: side(fields.after) };
}
/** What a repair leaves, because it was added and never stored. */
function addedOf(fields: Fields): PlannedField | undefined {
  const path = textOf(fields.path);
  return path ? { path, change: 'stays', root: textOf(fields.root) ?? path, whole: fields.whole === true, live: fields.hidden !== false ? masked : typeof fields.live === 'string' ? shown(fields.live) : undefined } : undefined;
}
function objectOf(fields: Fields): PlannedObject | undefined {
  const named = refOf(fields);
  return named && { ...named, action: oneOf<PlannedAction>(fields.action, 'create', 'change', 'same', 'delete', 'keep', 'gone', 'exists', 'notOurs') ?? 'unknown', tried: fields.after === 'dryRun', fields: [...each(fields.fields, field => { const own = fieldOf(field), scaled = oneOf(fields.scaled, 'sets', 'deleted'); return own && scaled && own.path === 'spec.replicas' && own.change === 'changes' ? { ...own, scaled } : own; }), ...each(fields.stays, addedOf)], more: count(fields.moreFields) + count(fields.moreStays), reason: textOf(fields.reason), defines: textOf(fields.defines), unsteady: fields.renders === 'once', text: textOf(fields.text), revision: amountOf(fields.revision) };
}
function hookOf(fields: Fields): PlannedHook | undefined {
  const named = refOf(fields), event = textOf(fields.event);
  return named && event ? { ...named, event, weight: typeof fields.weight === 'number' ? fields.weight : 0, policies: texts(fields.deletePolicies), versus: oneOf(fields.versus, 'new', 'changed', 'same'), was: textOf(fields.was), exists: fields.exists === true, unsteady: fields.renders === 'once', text: textOf(fields.text) } : undefined;
}
/** The answer names the definitions of the charts too. Helm makes them with an install and changes none afterwards, so a rollback leaves nothing of them undone. */
function leftOf(fields: Fields): Left | undefined {
  const kind = oneOf(fields.kind, 'hook', 'data', 'kept'), name = textOf(fields.name);
  if (!kind || !name) return undefined;
  return kind === 'hook' ? { kind, name, revision: count(fields.revision), event: textOf(fields.event), phase: textOf(fields.phase), started: instant(fields.started) } : { kind, name, id: textOf(fields.id) };
}

/** What a plan gives back to start it, exactly as it came: the backend compares it word by word. */
export type Execute = { readonly action: string; readonly input: Value };
function executeOf(answer: Value, action: string): Execute | undefined {
  const execute = answer.kind === 'map' ? answer.value.execute : undefined;
  if (execute?.kind !== 'map') return undefined;
  const { action: named, input } = execute.value;
  return named?.kind === 'string' && named.value === action && input ? { action, input } : undefined;
}
/** The start that a plan names, with what a person says beside the plan: a note, and how long each wait may take. */
export function withStart({ action, input }: Execute, beside: { readonly note?: string; readonly timeoutSeconds: number }): Execute {
  const more = jsonToValue(beside);
  return { action, input: input.kind === 'map' && more.kind === 'map' ? { ...input, value: { ...input.value, ...more.value } } : input };
}
export type Startable<T> = { readonly plan: T; readonly execute: Execute | undefined };

function planned(answer: Value, operation: string, action: string, { namespace, name }: ReleaseName) {
  const fields = members(valueToJSON(answer)), release = members(fields?.release);
  const id = textOf(fields?.plan), digest = textOf(fields?.digest), expires = instant(fields?.expires);
  if (!fields || fields.operation !== operation || release?.name !== name || release.namespace !== namespace || !id || !digest || !expires) return undefined;
  const execute = executeOf(answer, action);
  return { fields, execute, common: { id, digest, basis: textOf(fields.basis) ?? digest, expires, made: instant(fields.made), deployed: markOf(fields.deployed), ready: fields.ready === true && execute !== undefined, checks: each(fields.checks, checkOf), warnings: each(fields.warnings, warningOf) } };
}
const contentsOf = (fields: Fields) => ({ options: optionsOf(fields.options), objects: each(fields.objects, objectOf), hooks: each(fields.hooks, hookOf) });
/** What a plan of a rollback and one of an upgrade say alike. */
function changing(fields: Fields) {
  const head = markOf(fields.head), result = amountOf(fields.result);
  return head && result ? { head, result, ...contentsOf(fields) } : undefined;
}
/** How far the plan reaches. A right that nobody here has a word for is still one. */
function reachOf(value: unknown): Reached | undefined {
  const fields = members(value);
  return fields && {
    cluster: texts(fields.cluster), others: texts(fields.otherNamespaces),
    rights: each(fields.rights, right => { const id = textOf(right.id), told = texts(right.grants); return id ? { id, clusterWide: right.clusterWide === true, grants: grantIds.filter(grant => grant === 'other' ? told.some(word => !(grantIds as readonly string[]).includes(word)) : told.includes(grant)), to: texts(right.to) } : undefined; }),
    unknown: each(fields.unknown, item => { const id = textOf(item.id); return id ? { id, why: oneOf(item.why, 'role', 'account', 'operator') ?? 'other' } : undefined; }),
  };
}
function roomOf(value: unknown): Room | undefined {
  const fields = members(value), nodes = amountOf(fields?.nodes), storage = count(fields?.storage);
  const part = (value: unknown): RoomOf | undefined => {
    const of = members(value), allocatable = amountOf(of?.allocatable), asks = of?.asks;
    return of && allocatable !== undefined && typeof asks === 'number' && Number.isSafeInteger(asks) ? { allocatable, requested: amountOf(of.requested), largest: amountOf(of.largest), asks, set: of.set === true } : undefined;
  };
  const cpu = part(fields?.cpu), memory = part(fields?.memory);
  return nodes !== undefined && cpu && memory ? { nodes, read: instant(fields?.read), cpu, memory, storage } : undefined;
}
/** A rollback of this release to this revision. */
export function rollbackPlanOf(answer: Value, release: ReleaseName, to: number): Startable<RollbackPlan> | undefined {
  const read = planned(answer, 'rollback', ROLL_BACK, release);
  if (!read) return undefined;
  const { fields, common, execute } = read;
  const change = changing(fields), target = markOf(fields.target);
  if (!change || target?.revision !== to) return undefined;
  return { execute, plan: { ...common, ...change, operation: 'rollback', from: change.head, target, reach: reachOf(fields.reach), left: each(fields.notUndone, leftOf), moreLeft: count(fields.notUndoneMore) } };
}

function chartOf(value: unknown): PlannedChart | undefined {
  const fields = members(value), name = textOf(fields?.name), version = textOf(fields?.version), source = oneOf(fields?.source, 'release', 'repository', 'oci', 'hub'), from = members(fields?.from), former = textOf(from?.name);
  // Without a name the package could not be opened, and the checks say why.
  if (!fields || !name || !version || !source) return undefined;
  return {
    source, name, version, origin: textOf(fields.origin), address: textOf(fields.address), app: textOf(fields.appVersion), kube: textOf(fields.kubeVersion), deprecated: fields.deprecated === true,
    digest: textOf(fields.digest), manifestDigest: textOf(fields.manifestDigest), signature: oneOf(fields.signature, 'unsigned', 'notVerified') ?? 'notChecked',
    from: former ? { name: former, version: textOf(from?.version) ?? '', app: textOf(from?.appVersion) } : undefined,
    dependencies: each(fields.dependencies, item => { const own = textOf(item.name); return own ? { name: own, version: textOf(item.version), enabled: item.enabled === true, included: item.included === true } : undefined; }),
  };
}
const setterOf = (field: unknown) => oneOf<Setter>(field, 'edit', 'release', 'chart', 'formerChart') ?? 'none';
function valuesOf(value: unknown): PlannedValues | undefined {
  const fields = members(value);
  return fields && {
    edited: count(fields.edited), kept: count(fields.kept), dropped: count(fields.dropped), moreFields: count(fields.moreFields), moreIssues: count(fields.moreIssues), partial: fields.partial === true,
    fields: each(fields.fields, item => { const path = textOf(item.path), change = oneOf(item.change, 'added', 'changes', 'removed'); return path && change ? { path, change, before: setterOf(item.before), after: setterOf(item.after), beforeType: textOf(item.beforeType), afterType: textOf(item.afterType) } : undefined; }),
    issues: each(fields.issues, item => { const path = textOf(item.path), id = oneOf(item.id, 'dropped', 'empty', 'type', 'unknown'); return path && id ? { id, path, becomes: oneOf(item.becomes, 'chart', 'former', 'nothing'), is: textOf(item.is), wants: textOf(item.wants) } : undefined; }),
    choices: each(fields.choices, item => { const strategy = oneOf(item.strategy, ...strategies); return strategy ? { strategy, flag: textOf(item.flag) ?? '', kept: amountOf(item.kept), dropped: amountOf(item.dropped), changes: amountOf(item.changes) } : undefined; }),
  };
}
function definitionOf(fields: Fields): Definition | undefined {
  const name = textOf(fields.name);
  return name ? { name, action: oneOf(fields.action, 'create', 'leave', 'skip'), state: oneOf(fields.state, 'missing', 'same', 'differs') ?? 'unknown', changedInChart: fields.changedInChart === true, versions: texts(fields.versions), served: texts(fields.servedVersions), fields: each(fields.fields, fieldOf), more: count(fields.moreFields) } : undefined;
}
const fallbackOf = (fields: Fields): Fallback => ({ hooks: each(fields.hooks, hookOf), deletesData: texts(fields.deletesData), open: texts(fields.deletesDataOpen), stays: texts(fields.stays) });
/** A v before a version says nothing, and some lists leave it out. */
const bareVersion = (version: string | undefined) => version?.replace(/^v/, '');
/** What a plan says of the chart. It has to be about the version that was asked for. `undo`: what follows a failure. */
function chartedOf(fields: Fields, version: string | undefined, undo: unknown): Charted | undefined {
  const chart = chartOf(fields.chart), after = members(undo);
  if (chart && version !== undefined && bareVersion(chart.version) !== bareVersion(version)) return undefined;
  // What was asked for and cannot be read is not the same as none.
  if (undo !== null && undo !== undefined && !after) return undefined;
  return { chart, values: valuesOf(fields.values), crds: each(fields.crds, definitionOf), fallback: after && fallbackOf(after) };
}
/** An upgrade of this release. */
export function upgradePlanOf(answer: Value, release: ReleaseName, version: string | undefined): Startable<UpgradePlan> | undefined {
  const read = planned(answer, 'upgrade', UPGRADE, release), change = read && changing(read.fields);
  if (!read || !change) return undefined;
  const { fields, common, execute } = read, charted = chartedOf(fields, version, fields.rollback), undo = members(fields.rollback);
  if (!charted || (undo && (!amountOf(undo.to) || !amountOf(undo.result)))) return undefined;
  return { execute, plan: { ...common, ...change, ...charted, operation: 'upgrade', from: markOf(fields.base) ?? change.head, reach: reachOf(fields.reach), room: roomOf(fields.room) } };
}
/** An uninstall of this release. */
export function uninstallPlanOf(answer: Value, release: ReleaseName): Startable<UninstallPlan> | undefined {
  const read = planned(answer, 'uninstall', UNINSTALL, release), change = read && changing(read.fields), revisions = amountOf(read?.fields.revisions);
  if (!read || !change || !revisions) return undefined;
  return { execute: read.execute, plan: { ...read.common, ...change, operation: 'uninstall', from: undefined, revisions, historyOnly: read.fields.historyOnly === true } };
}
/** An install under this name. */
export function installPlanOf(answer: Value, release: ReleaseName, version: string | undefined): Startable<InstallPlan> | undefined {
  const read = planned(answer, 'install', INSTALL, release), result = amountOf(read?.fields.result);
  if (!read || !result) return undefined;
  const { fields, common, execute } = read, charted = chartedOf(fields, version, fields.uninstall), taken = storedOf(fields.taken);
  // A name that is taken by something that cannot be read is not a free one.
  if (!charted || (fields.taken !== null && fields.taken !== undefined && !taken)) return undefined;
  return { execute, plan: {
    ...common, ...contentsOf(fields), ...charted, operation: 'install', head: undefined, from: undefined, release, result, taken, space: oneOf(members(fields.namespace)?.state, 'exists', 'missing', 'terminating') ?? 'unknown', reach: reachOf(fields.reach), room: roomOf(fields.room),
  } };
}
export function recoveryPlanOf(answer: Value, release: ReleaseName): Startable<RecoveryPlan> | undefined {
  const read = planned(answer, 'recover', RECOVER, release), record = markOf(read?.fields.record);
  if (!read || !record) return undefined;
  const { fields, common, execute } = read;
  return { execute, plan: { ...common, record, writer: textOf(fields.writer), lastWrite: instant(fields.lastWrite), safeWhen: texts(fields.safeWhen),
    hooks: each(fields.hooks, hook => { const id = textOf(hook.id); return id ? { id, event: textOf(hook.event) ?? '', state: textOf(hook.state) ?? 'unknown' } : undefined; }) } };
}

const states: readonly RunState[] = ['checking', 'running', 'stopping', 'succeeded', 'failed', 'stopped', 'refused', 'unknown'];
function stepOf(fields: Fields): RunStep | undefined {
  const id = textOf(fields.id), phase = oneOf(fields.phase, 'check', 'namespace', 'record', 'crds', 'before', 'apply', 'wait', 'after', 'result'), kind = oneOf(fields.kind, 'check', 'namespace', 'record', 'definition', 'hook', 'object', 'wait', 'result');
  return id && phase && kind ? { id, phase, kind, object: textOf(fields.object), name: textOf(fields.name), planned: textOf(fields.planned), state: oneOf<StepState>(fields.state, 'queued', 'active', 'passed', 'failed', 'skipped') ?? 'unknown',
    result: textOf(fields.result), started: instant(fields.started), ended: instant(fields.ended), text: textOf(fields.text) } : undefined;
}
/** The last lines of one Pod that failed in a run, which the plugin read before the Pod went. `object`: its workload. */
export type KeptLog = { readonly object: string; readonly reason: string; readonly pod: string; readonly uid: string; readonly container: string; readonly at: string; readonly lines: readonly { readonly at: string; readonly text: string }[] };
export const keptLogsOf = (answer: Value): readonly KeptLog[] => each(members(valueToJSON(answer))?.logs, fields => {
  const object = textOf(fields.object), reason = textOf(fields.reason), pod = textOf(fields.pod), uid = textOf(fields.uid), container = textOf(fields.container), at = instant(fields.at);
  // An empty line is a line.
  return object && reason && pod && uid && container && at ? { object, reason, pod, uid, container, at, lines: each(fields.lines, line => typeof line.text === 'string' ? { at: textOf(line.at) ?? '', text: line.text } : undefined) } : undefined;
});
const undoneOf = (field: unknown) => field === undefined ? undefined : oneOf(field, 'no', 'succeeded', 'failed', 'stopped', 'refused') ?? 'unknown';
const storedOf = (value: unknown) => { const mark = markOf(value); return mark && { revision: mark.revision, status: mark.status }; };
/** The run in a record of the type `helm:runs`. Undefined: it is not about this release, or it says something that this page does not understand. */
export function runOf(body: unknown, { namespace, name }: ReleaseName): Run | undefined {
  const fields = members(body), metadata = members(fields?.metadata);
  if (!fields || metadata?.name !== name || metadata.namespace !== namespace) return undefined;
  const text = textOf(fields.text) ?? '', recoverable = members(fields.recovery)?.possible === true;
  const record = members(fields.record), stored = storedOf(record);
  if (fields.source === 'storage') {
    const state = oneOf(fields.state, 'recorded', 'unknown');
    return state && stored ? { source: 'storage', state, text, record: stored, recoverable } : undefined;
  }
  return fields.source === 'live' ? liveRunOf(fields) : undefined;
}
const podWords = ['ready', 'starting', 'notReady', 'failing', 'stopping', 'ended'] as const;
const rolledPodOf = (fields: Fields): RolloutPod | undefined => {
  const uid = textOf(fields.uid), name = textOf(fields.name);
  return uid && name ? { uid, name, word: oneOf(fields.word, ...podWords) ?? 'unknown', created: instant(fields.created), node: textOf(fields.node), restarts: count(fields.restarts), reason: textOf(fields.reason), ended: textOf(fields.ended),
    container: textOf(fields.container), exitCode: typeof fields.exitCode === 'number' ? fields.exitCode : undefined, why: textOf(fields.why), unstable: fields.unstable === true } : undefined;
};
function sideOf(value: unknown): RolloutSide | undefined {
  const fields = members(value);
  return fields && { ready: count(fields.ready), desired: count(fields.desired), total: count(fields.total), failing: count(fields.failing), items: each(fields.items, rolledPodOf),
    causes: each(fields.causes, cause => { const reason = textOf(cause.reason); return reason ? { reason, count: count(cause.count) } : undefined; }) };
}
function rolledOf(fields: Fields): RolloutItem | undefined {
  const id = textOf(fields.id), ref = id && refIn(id), current = sideOf(fields.new), attempts = members(fields.attempts);
  return id && ref && current ? { id, ref, hook: textOf(fields.hook), attempts: attempts && { failed: count(attempts.failed), limit: count(attempts.limit) }, sided: fields.sided === true, current, previous: sideOf(fields.old) } : undefined;
}
function rolloutOf(value: unknown): Rollout | undefined {
  const fields = members(value), at = instant(fields?.at);
  return fields && at ? { at, items: each(fields.items, rolledOf), more: count(fields.more), needs: fields.state === 'denied' ? textOf(fields.needs) : undefined, partial: fields.state !== 'known' } : undefined;
}
/** `outer`: the upgrade whose failure began this rollback. Where the rollback names no run or plan of its own, it is a part of that one. */
function liveRunOf(fields: Fields, outer?: { readonly id: string; readonly plan: string }): LiveRun | undefined {
  const record = members(fields.record), stored = storedOf(record), chart = members(fields.chart), chartName = textOf(chart?.name), chartTo = textOf(chart?.to);
  const id = outer ? `${outer.id}:rollback` : textOf(fields.run), plan = textOf(fields.plan) ?? outer?.plan, state = oneOf(fields.state, ...states), started = instant(fields.started), operation = oneOf(fields.operation, 'rollback', 'upgrade', 'install', 'uninstall');
  const from = amountOf(fields.from), to = amountOf(fields.to), result = amountOf(fields.result);
  if (!id || !plan || !state || !started || !result || !operation || ((operation === 'rollback' || operation === 'upgrade') && !from) || (operation === 'rollback' && !to)) return undefined;
  const nested = members(fields.rollback), rollback = nested && liveRunOf(nested, { id, plan });
  if (nested && rollback?.operation !== 'rollback') return undefined;
  const look = members(fields.look), lookName = textOf(look?.name);
  const waiting = members(fields.waiting), since = instant(waiting?.since), until = instant(waiting?.until), stop = members(fields.stop), outcome = members(fields.outcome), code = textOf(outcome?.code);
  const run: LiveRun = {
    source: 'live', id, plan, operation, state, undoing: fields.phase === 'uninstall', text: textOf(fields.text) ?? '', from, to, result, base: amountOf(fields.base), chart: chartName && chartTo ? { name: chartName, from: textOf(chart?.from), to: chartTo, origin: textOf(chart?.origin) } : undefined, look: lookName ? { name: lookName, icon: textOf(look?.icon), sources: texts(look?.sources) } : undefined, rollback, options: optionsOf(fields.options), started, ended: instant(fields.ended), steps: each(fields.steps, stepOf),
    waiting: waiting && since && until ? { what: textOf(waiting.what) ?? '', objects: texts(waiting.objects), since, until } : undefined,
    stop: { possible: stop?.possible === true, requested: instant(stop?.requested), reason: textOf(stop?.reason) },
    record: stored && { ...stored, settled: record?.settled === true, previous: storedOf(record?.previous) },
    outcome: outcome && code ? { code, text: textOf(outcome.text) ?? '', applied: count(outcome.applied), notApplied: count(outcome.notApplied), unknown: count(outcome.unknown), stillRunning: texts(outcome.stillRunning), notReady: texts(outcome.notReady), lostData: texts(outcome.lostData), rollbackReason: textOf(outcome.rollbackReason), rolledBack: operation === 'upgrade' ? undoneOf(outcome.rolledBack) : undefined,
      uninstalled: operation === 'install' ? undoneOf(outcome.uninstalled) : undefined, uninstallReason: textOf(outcome.uninstallReason), left: texts(outcome.left), unread: texts(outcome.unread), login: outcome.login === true } : undefined,
    recoverable: members(fields.recovery)?.possible === true, rollout: rolloutOf(fields.rollout),
  };
  // An end without its outcome says nothing about how it ended.
  return isOver(run) && !run.outcome ? undefined : run;
}

/** What is not in the cluster as this revision states it. It changes nothing, so there is nothing to start. */
export const LIST_GAPS = 'helm.releases.gaps';
/** The storages that a list lacks: the right that each of the refused ones needs, and those that gave no answer. */
export function gapsOf(answer: Value): Startable<NonNullable<ReleaseListFacts['namespaces']['gaps']>> | undefined {
  const fields = members(valueToJSON(answer));
  if (!fields || !Array.isArray(fields.gaps)) return undefined;
  const refused = new Map<string, string[]>(), silent: string[] = [];
  for (const gap of each(fields.gaps, gap => gap)) {
    const resource = textOf(gap.resource), place = textOf(gap.namespace) || 'every namespace';
    if (!resource) return undefined;
    if (gap.refused === true) refused.set(resource, [...refused.get(resource) ?? [], place]);
    else silent.push(`${resource === 'configmaps' ? 'ConfigMaps' : 'Secrets'} in ${place}`);
  }
  return { plan: { needs: [...refused].map(([resource, places]) => `list ${resource} in ${places.join(', ')}`), silent }, execute: undefined };
}
export function liveDiffOf(answer: Value, revision: number): Startable<LiveDiff> | undefined {
  const fields = members(valueToJSON(answer)), counts = members(fields?.counts), at = instant(fields?.at);
  if (!fields || !counts || !at || fields.revision !== revision) return undefined;
  const tally = { same: count(counts.same), differs: count(counts.differs), missing: count(counts.missing), taken: count(counts.taken), unknown: count(counts.unknown), unsure: count(counts.unsure), untried: count(counts.untried) };
  const placesOf = (value: unknown) => each(value, (place): LivePlace | undefined => {
    const path = textOf(place.path), side = (value: unknown) => place.hidden !== false ? masked : typeof value === 'string' ? shown(value) : undefined;
    return path ? { path, change: oneOf(place.change, 'added', 'drift', 'order'), whole: place.whole === true, stored: side(place.stored), live: side(place.live), by: textOf(place.by), at: instant(place.at) } : undefined;
  });
  const objects = each(fields.objects, (object): LiveObject | undefined => {
    const id = textOf(object.id);
    return id ? {
      id, state: oneOf(object.state, 'differs', 'missing', 'taken', 'unsure') ?? 'unknown', dry: oneOf(object.dry, 'tried', 'owned', 'refused', 'untried'), unexplained: object.unexplained === true, holder: textOf(object.holder), why: textOf(object.reason), needs: textOf(object.needs), more: count(object.moreFields),
      places: placesOf(object.fields),
    } : undefined;
  });
  return { execute: undefined, plan: { revision, at, counts: tally, objects, more: count(fields.moreObjects),
    held: texts(fields.held), repair: oneOf(fields.repair, 'changes', 'nothing', 'scaled'), byCluster: count(fields.byCluster), cluster: each(fields.cluster, object => { const id = textOf(object.id); return id ? { id, places: placesOf(object.fields) } : undefined; }) } };
}
