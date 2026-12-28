import { check, plan as rollback, release, run as rollbackRun, stepsAt } from './rollback';

// Answers about an upgrade of the release shop/checkout, in the shapes that the plugin's backend gives them. Each call makes its own.

type Fields = Readonly<Record<string, unknown>>;
const mark = (revision: number, status: string, version: string) => ({ revision, status, chart: 'checkout', chartVersion: version, appVersion: '1.20', updated: '2026-12-23T19:00:00Z' });
const without = (fields: Fields, ...names: readonly string[]): Fields => Object.fromEntries(Object.entries(fields).filter(([name]) => !names.includes(name)));
export const values = (more: Fields = {}) => ({
  strategy: 'resetThenReuse', edited: 1, kept: 5, dropped: 0, partial: false, moreFields: 0, moreIssues: 0, issues: [],
  fields: [{ path: 'image.tag', change: 'changes', before: 'release', after: 'edit', beforeType: 'string', afterType: 'string', hidden: true }, { path: 'probe.path', change: 'added', before: 'none', after: 'chart', afterType: 'string', hidden: true }],
  choices: [
    { strategy: 'resetThenReuse', flag: '--reset-then-reuse-values', selected: true, text: 'Keeps the values of the release.', kept: 5, dropped: 0, changes: 2 },
    { strategy: 'reset', flag: '--reset-values', selected: false, text: 'Drops the values of the release.', kept: 0, dropped: 5, changes: 6 },
    { strategy: 'reuse', flag: '--reuse-values', selected: false, text: 'Keeps the old defaults too.', kept: 5, dropped: 0, changes: 1 }], ...more,
});
export const chart = (more: Fields = {}) => ({
  source: 'repository', origin: 'northstar', address: 'https://charts.example.com/checkout-2.10.0.tgz', name: 'checkout', version: '2.10.0', appVersion: '1.21', kubeVersion: '>=1.28', deprecated: false,
  digest: `sha256:${'a'.repeat(64)}`, manifestDigest: '', signature: 'unsigned', from: { name: 'checkout', version: '2.9.0', appVersion: '1.20' }, dependencies: [], ...more,
});
/** The upgrade starts from r6, which is deployed, although r7 is newer and failed. */
export const plan = (more: Fields = {}) => ({
  ...without(rollback(), 'target', 'notUndone', 'notUndoneMore'), operation: 'upgrade', plan: 'PLAN-UP', digest: 'up', head: mark(7, 'failed', '2.9.0'), deployed: mark(6, 'deployed', '2.9.0'), base: mark(6, 'deployed', '2.9.0'), result: 8,
  options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'leave', deletesData: false, strategy: 'resetThenReuse' }, chart: chart(), values: values(), crds: [], rollback: null,
  hooks: [{ id: 'batch/Job//checkout-migrate', apiVersion: 'batch/v1', event: 'pre-upgrade', kind: 'Job', name: 'checkout-migrate', namespace: 'shop', weight: 0, deletePolicies: [], versus: 'new', exists: false }],
  summary: 'Upgrades checkout 2.9.0 to 2.10.0. Creates 1, changes 1 and deletes 1 of 5 objects.', checks: [check('record'), check('digest'), check('signature', 'unknown'), check('values')],
  execute: { action: 'helm.release.upgrade', input: { plan: 'PLAN-UP', digest: 'up', release: 'shop/checkout', from: 7, result: 8, chart: 'checkout 2.10.0', package: `sha256:${'a'.repeat(64)}`, summary: 'Upgrades checkout 2.9.0 to 2.10.0.' } }, ...more,
});
/** A plan in which an early check failed, so nothing was compared. */
export const uncompared = (failing: Fields, more: Fields = {}) => ({ ...plan({ ready: false, checks: [check('record'), failing], objects: [], hooks: [], crds: [], warnings: [], values: values({ fields: [] }), ...more }), execute: undefined });

const upgradeSteps = (passed: number) => stepsAt(passed).map(step => ({ ...step, id: step.id.replace('checkout-restore', 'checkout-migrate'), object: step.object.replace('checkout-restore', 'checkout-migrate') }));
/** An upgrade in progress. */
export const run = (state: string, more: Fields = {}) => ({
  ...without(rollbackRun(state), 'to'), metadata: release, plan: 'PLAN-UP', operation: 'upgrade', base: 6, chart: { name: 'checkout', from: '2.9.0', to: '2.10.0' }, rollback: null, steps: upgradeSteps(3),
  record: { revision: 8, status: 'pending-upgrade', settled: false, previous: { revision: 6, status: 'deployed' } }, outcome: null, ...more,
});
const failing = () => upgradeSteps(5).map(step => step.kind === 'wait' ? { ...step, state: 'failed', ended: '2026-12-23T19:10:08Z', text: 'Not ready: Deployment/checkout.' } : step);
/** The same after its wait failed, while the rollback works. */
export const rollingBack = (more: Fields = {}) => run('running', {
  phase: 'rollback', text: 'Rolling back. Applying Deployment/checkout.', steps: failing(), options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback' }, record: { revision: 8, status: 'failed', settled: true, previous: { revision: 6, status: 'deployed' } },
  rollback: rollbackRun('running', { run: 'RUN-BACK', from: 8, to: 6, result: 9, text: 'Applying Deployment/checkout.', record: { revision: 9, status: 'pending-rollback', settled: false, previous: { revision: 6, status: 'superseded' } } }), ...more,
});
const nested: Readonly<Record<string, { readonly state: string; readonly code: string; readonly text: string; readonly status: string }>> = {
  succeeded: { state: 'succeeded', code: 'deployed', text: 'Rolled back to the content of revision 6. Revision 9 is deployed.', status: 'deployed' }, failed: { state: 'failed', code: 'applyFailed', text: 'Deployment/checkout was refused.', status: 'failed' },
  stopped: { state: 'stopped', code: 'stoppedByPerson', text: '1 of 2 objects were applied.', status: 'failed' }, refused: { state: 'refused', code: 'planDiffers', text: 'It would delete PersistentVolumeClaim/other.', status: '' }, unknown: { state: 'unknown', code: 'recordUnknown', text: 'The store cannot be read.', status: 'pending-rollback' },
};
/** An upgrade that failed in its wait, and how the rollback after it went. */
export const rolledBack = (how: string, more: Fields = {}) => {
  const end = '2026-12-23T19:10:20Z', { state, code, text, status } = nested[how], counts = { applied: 2, notApplied: 0, unknown: 0, stillRunning: [], notReady: [] };
  return rollingBack({
    state: 'failed', phase: 'result', ended: end, text: 'The upgrade failed.', stop: { possible: false, requested: '', reason: '' }, outcome: { ...counts, code: 'notReady', text: 'Deployment/checkout did not get ready. Revision 8 is stored as failed.', notReady: ['apps/Deployment//checkout'], rolledBack: how },
    rollback: rollbackRun(state, { run: 'RUN-BACK', from: 8, to: 6, result: 9, ended: end, text, steps: stepsAt(7), outcome: { ...counts, code, text }, record: status ? { revision: 9, status, settled: status !== 'pending-rollback', previous: { revision: 6, status: 'superseded' } } : null }), ...more,
  });
};
export const repository = (name: string, type = 'default') => ({ name, url: `https://charts.example.com/${name}`, mark: `mark-of-${name}`, type });
export const versions = (total?: number) => {
  const items = ['2.10.0', '2.9.0', '2.8.1'].map((version, index) => ({ version, appVersion: `1.${21 - index}`, created: '2026-12-20T10:00:00Z', deprecated: index === 2, digest: `sha256:${'a'.repeat(64)}` }));
  return { data: { versions: items, total: total ?? items.length } };
};
export { check, release };
