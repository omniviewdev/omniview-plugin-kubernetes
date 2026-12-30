// Answers about a change of the release shop/checkout, in the shapes that the plugin's backend gives them. Each call makes its own.

type Fields = Readonly<Record<string, unknown>>;
export const release = { namespace: 'shop', name: 'checkout' };
const mark = (revision: number, status: string, version: string) => ({ revision, status, chart: 'checkout', chartVersion: version, appVersion: '1.0', updated: '2026-12-23T19:00:00Z' });

export const check = (id: string, state = 'pass', more: Fields = {}) => ({ id, state, blocks: false, text: `The check ${id} says ${state}.`, objects: [], ...more });
const execute = { action: 'helm.release.rollback', input: { plan: 'PLAN-ONE', digest: 'one', release: 'shop/checkout', from: 7, to: 3, result: 8, summary: 'Creates 1, changes 2 and deletes 1 of 9 objects.' } };
export const plan = (more: Fields = {}) => ({
  operation: 'rollback', plan: 'PLAN-ONE', digest: 'one', made: '2026-12-23T19:10:00Z', expires: '2026-12-23T19:25:00Z', release, storage: 'secret', apply: 'client',
  head: mark(7, 'failed', '2.9.0'), deployed: mark(6, 'deployed', '2.8.1'), target: mark(3, 'superseded', '2.7.0'), result: 8,
  options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'leave' }, ready: true, summary: 'Creates 1, changes 2 and deletes 1 of 9 objects.', counts: {},
  objects: [
    { id: 'apps/Deployment//checkout', apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout', namespace: 'shop', action: 'change', after: 'dryRun', drift: true, moreFields: 3, reason: '', fields: [
      { path: 'spec.replicas', change: 'changes', stored: '3', live: '5', after: '2', hidden: false },
      { path: 'spec.template.spec.containers[web].env[TOKEN].value', change: 'changes', hidden: true },
      { path: 'spec.template.spec.containers[web].args', change: 'order' },
      { path: 'spec.minReadySeconds', change: 'drift', stored: '6', live: '10', after: '10', hidden: false }] },
    { id: '/ConfigMap//checkout-old', apiVersion: 'v1', kind: 'ConfigMap', name: 'checkout-old', namespace: 'shop', action: 'create', after: 'manifest', drift: false, moreFields: 0, reason: '', fields: [] },
    { id: '/Service//checkout-new', apiVersion: 'v1', kind: 'Service', name: 'checkout-new', namespace: 'shop', action: 'delete', after: 'manifest', drift: false, moreFields: 0, reason: '', fields: [] },
    { id: '/PersistentVolumeClaim//data', apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: 'data', namespace: 'shop', action: 'keep', after: 'manifest', drift: false, moreFields: 0, reason: '', fields: [] },
    { id: '/Secret//checkout', apiVersion: 'v1', kind: 'Secret', name: 'checkout', namespace: 'shop', action: 'same', after: 'dryRun', drift: false, moreFields: 0, reason: '', fields: [] }],
  hooks: [{ id: 'batch/Job//checkout-restore', apiVersion: 'batch/v1', event: 'pre-rollback', kind: 'Job', name: 'checkout-restore', namespace: 'shop', weight: -5, deletePolicies: ['before-hook-creation'], versus: 'new', exists: false }],
  notUndone: [{ kind: 'hook', revision: 6, id: 'batch/Job//checkout-migrate', name: 'Job/checkout-migrate', event: 'pre-upgrade', phase: 'Succeeded', started: '2026-12-23T18:00:00Z' }, { kind: 'data', id: '/PersistentVolumeClaim//data', name: 'PersistentVolumeClaim/data' }],
  notUndoneMore: 0, limits: [{ id: 'others', text: 'What somebody changes in these objects after the last check is written over or deleted. The plan is checked again before the first change.' }],
  warnings: [{ id: 'hooks', text: 'Runs 1 hook', detail: 'Omniview cannot tell what a hook changes. Nothing undoes it.', objects: [] }],
  checks: [check('record'), check('access'), check('dryRun', 'unknown', { blocks: false, text: 'The API server did not try ConfigMap/checkout-old.' })],
  execute, ...more,
});
/** A plan with a check that fails. It has nothing to start. */
export const blocked = (failing: Fields, more: Fields = {}) => ({ ...plan({ ready: false, checks: [check('record'), failing], ...more }), execute: undefined });

const at = (seconds: number) => `2026-12-23T19:10:${String(seconds).padStart(2, '0')}Z`;
const steps = [['check', 'check', 'check', ''], ['record', 'record', 'record', ''], ['before:batch/Job//checkout-restore', 'before', 'hook', 'batch/Job//checkout-restore'], ['apply:apps/Deployment//checkout', 'apply', 'object', 'apps/Deployment//checkout'],
  ['apply:/ConfigMap//checkout-old', 'apply', 'object', '/ConfigMap//checkout-old'], ['wait', 'wait', 'wait', ''], ['result', 'result', 'result', '']] as const;
/** The steps of a run: `passed` of them passed, and the next one is in progress. */
export const stepsAt = (passed: number) => steps.map(([id, phase, kind, object], index) => ({
  id, phase, kind, object, name: object, planned: kind === 'object' ? 'change' : kind === 'hook' ? 'run' : '', text: '', result: '', started: index <= passed ? at(index) : '', ended: index < passed ? at(index + 1) : '', state: index < passed ? 'passed' : index === passed ? 'active' : 'queued',
}));
/** A run in progress. The ones that ended are in `runs.json`: they are what the plugin answered on a real cluster, or on a fake API server for the three that a cluster does not give, and for the recovery plan. Each has all of its steps. */
export const run = (state: string, more: Fields = {}) => ({
  metadata: release, source: 'live', run: 'RUN-ONE', plan: 'PLAN-ONE', operation: 'rollback', state, phase: 'apply', text: `The run is ${state}.`, from: 7, to: 3, result: 8, options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'leave' },
  started: '2026-12-23T19:10:00Z', ended: '', waiting: null, stop: { possible: true, requested: '', reason: '' }, steps: stepsAt(3), record: { revision: 8, status: 'pending-rollback', settled: false, previous: { revision: 6, status: 'deployed' } }, outcome: null, ...more,
});
export const stored = (status: string, more: Fields = {}) => {
  const pending = status.startsWith('pending');
  return { metadata: release, source: 'storage', state: pending ? 'unknown' : 'recorded', text: `The record of revision 8 says ${status}.`, record: { revision: 8, status }, recovery: { possible: pending }, ...more };
};
export const recovery = (more: Fields = {}) => ({
  operation: 'recover', plan: 'PLAN-REC', digest: 'rec', made: '2026-12-23T19:10:00Z', expires: '2026-12-23T19:25:00Z', release, storage: 'secret', record: { ...mark(8, 'pending-rollback', '2.7.0') }, deployed: mark(6, 'deployed', '2.8.1'),
  writer: 'helm', lastWrite: '2026-12-23T19:05:00Z', hooks: [{ id: 'batch/Job//checkout-restore', event: 'pre-rollback', state: 'succeeded' }], safeWhen: ['No helm command still works on this release. Omniview cannot see them.'],
  summary: 'Marks revision 8 as failed. Changes no object.', ready: true, checks: [check('record'), check('hooks'), check('quiet', 'unknown', { text: 'Nothing wrote the record for 30 minutes. That does not prove that its client is dead.' })], warnings: [],
  execute: { action: 'helm.release.recover', input: { plan: 'PLAN-REC', digest: 'rec', release: 'shop/checkout', revision: 8, summary: 'Marks revision 8 as failed. Changes no object.' } }, ...more,
});
/** The release itself, as `helm.release.detail` answers it. The newest revision comes first. */
export const detail = (...history: readonly (readonly [number, string])[]) => detailOf(release, ...history);
export const detailOf = (metadata: typeof release, ...history: readonly (readonly [number, string])[]) => {
  const items = history.map(([revision, status]) => ({ ...mark(revision, status, '2.7.0'), finished: status === 'deployed' || status === 'superseded' || status === 'uninstalled', operation: status === 'uninstalled' ? 'delete' : revision === 1 ? 'install' : 'upgrade', description: `Revision ${revision}` }));
  return { metadata, ...items[0], storage: 'secret', objects: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout' }], hooks: [], history: items };
};
