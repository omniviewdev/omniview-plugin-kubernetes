import { check, release } from './rollback';
import { chart, repository, values, versions } from './upgrade';

// Answers about an install of shop/checkout, in the shapes that the plugin's backend gives them. Each call makes its own. The ones that a real cluster gave are in `installs.json`.

type Fields = Readonly<Record<string, unknown>>;
const object = (id: string, apiVersion: string, more: Fields = {}) => {
  const [, kind, namespace, name] = id.split('/');
  return { id, apiVersion, kind, name, namespace, action: 'create', after: 'dryRun', fields: [], moreFields: 0, drift: [], reason: '', renders: 'same', text: `apiVersion: ${apiVersion}\nkind: ${kind}\nmetadata:\n  name: ${name}\ndata:\n  key: <hidden>\n`, ...more };
};
export const plan = (more: Fields = {}) => ({
  operation: 'install', plan: 'PLAN-IN', digest: 'in', made: '2026-12-23T19:10:00Z', expires: '2026-12-23T19:25:00Z', release, storage: 'secret', apply: 'client', head: null, deployed: null, base: null, result: 1, taken: null,
  options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'leave', deletesData: false, createNamespace: false, skipCrds: false }, namespace: { name: 'shop', state: 'exists', create: false },
  chart: chart({ from: { name: '', version: '', appVersion: '' } }), values: values({ strategy: '', kept: 0, choices: [], fields: [{ path: 'image.tag', change: 'changes', before: 'chart', after: 'edit', beforeType: 'string', afterType: 'string', hidden: true }] }),
  notes: 'Open <hidden> in a browser.', crds: [], reach: { cluster: [], rights: [] }, uninstall: null, summary: 'Installs checkout 2.10.0 as checkout in shop. Creates 2.', counts: { create: 2 },
  objects: [object('/ConfigMap//checkout', 'v1'), object('apps/Deployment//checkout', 'apps/v1')], hooks: [], limits: [], warnings: [], ready: true, checks: [check('name'), check('namespace'), check('digest'), check('signature', 'unknown'), check('exists')],
  execute: { action: 'helm.release.install', input: { plan: 'PLAN-IN', digest: 'in', release: 'shop/checkout', result: 1, chart: 'checkout 2.10.0', summary: 'Installs checkout 2.10.0 as checkout in shop. Creates 2.' } }, ...more,
});
/** A plan that a check stops. */
export const blocked = (failing: Fields, more: Fields = {}) => ({ ...plan({ ready: false, checks: [check('digest'), failing], ...more }), execute: undefined });
/** The charts of the repository `northstar` that match a search. */
export const charts = (more: Fields = {}) => ({ data: {
  charts: [
    { id: 'northstar/checkout', name: 'checkout', repository: 'northstar', version: '2.10.0', appVersion: '1.21', description: 'Takes the orders of a shop', deprecated: false, icon: 'https://pictures.example.com/checkout.png' },
    { id: 'northstar/other', name: 'other', repository: 'northstar', version: '0.3.0', appVersion: '', description: '', deprecated: true, icon: '' },
  ], total: 2, matched: 2, refreshed: '2026-12-21T19:10:00Z', ...more,
} });
export { check, object, release, repository, versions };
