import * as runtime from '@omniviewdev/runtime/ui/v2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dataActions } from './kinds/data/save';
import { createDraftStore } from './kinds/detail/editor/draft';
import { saveDraft } from './kinds/detail/editor/save';
import { printSource } from './kinds/detail/editor/source';
import { hostRecord } from './kinds/testing';
import { askNetwork, SERVICE_ENDPOINTS_ACTION } from './network/read';
import { secretReader } from './podspec/reveal';
import { readPermissions } from './rbac/read';
import { readWorkloadPermissions } from './rbac/workloadRead';

// The host refuses a write that is made through `callAction`, the quiet lane for reads, and a page runs a write with `runAction`. This drives each module of the page that dispatches an action and records what reaches the host and by which lane: the ids that
// go through `callAction` are the ones the plugin declares `EffectRead` (`pkg/plugin/resource/editor_*.go`), and the writes are the Data tab's update and the Editor's save (the host's apply), through `runAction`. Reading the ids from the source would miss one that a helper passes on.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn(), runAction: vi.fn() }));

const READ_ACTIONS: readonly string[] = [
  'kubernetes.data-access.v1',
  'kubernetes.rbac-permissions.v1',
  'kubernetes.secret-value.v1',
  'kubernetes.service-endpoints.v1',
  'kubernetes.workload-rbac-permissions.v1',
];
const WRITE_ACTIONS: readonly string[] = ['kubernetes.data-update.v1', 'omniview/resource.apply.v1'];

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);

const route = { connection: 'kind-a' };
const reference = {
  address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/configmaps', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'settings' },
  incarnation: 'uid-settings',
};
const signal = new AbortController().signal;
const QUERY = { resourceVersion: '1', mode: 'declared', domain: 'resources', search: '', filters: [] } as const;

/** Makes every module of the page that dispatches an action dispatch one, and ignores what each makes of the (empty) answer. */
async function dispatchEverything(): Promise<void> {
  const ignore = (): undefined => undefined;
  const record = hostRecord({ apiVersion: 'v1', kind: 'Service', metadata: { name: 's', namespace: 'shop', uid: 'u' } }, 'row:s', 'k8s:/services');
  await askNetwork('kubernetes', record, SERVICE_ENDPOINTS_ACTION, signal).catch(ignore);
  await secretReader('kubernetes')({ route, reference, key: 'k', version: '' }, signal).catch(ignore);
  await readPermissions('kubernetes', route, reference, QUERY, '', [], signal).catch(ignore);
  await readWorkloadPermissions('kubernetes', route, reference, { ...QUERY, scope: 'all', sources: [] } as never, '', [], signal).catch(ignore);
  await dataActions('kubernetes', route, reference).access(signal).catch(ignore);
  await dataActions('kubernetes', route, reference).update('1', [], signal).catch(ignore);
  await saveWorkload().catch(ignore);
}

/** The Editor's Save, with a draft that changes one field of a Deployment. */
async function saveWorkload(): Promise<void> {
  const host = hostRecord({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop', uid: 'uid-web', resourceVersion: '7' }, spec: { replicas: 1 } }, 'row:web', 'k8s:apps/deployments');
  const record: runtime.HostRecord = {
    ...host,
    record: {
      ...host.record,
      reference: { address: { ...host.record.reference.address, type: 'k8s:apps/deployments', id: 'web', scope: [{ dimension: 'namespace', value: 'shop' }] }, incarnation: 'uid-web' },
      representation: { id: 'kubernetes.object.v1/apps/v1', revision: 'kubernetes.object.v1/apps/v1' },
      sourceRevision: '7',
    },
  };
  const original = printSource(record.record.body);
  const draft = createDraftStore();
  draft.write({ baseline: record.record, original, text: original.replace('replicas: 1', 'replicas: 2') });
  await saveDraft('kubernetes', draft, record, { kind: 'Deployment', type: 'k8s:apps/deployments', name: 'web', namespace: 'shop' });
}

describe('what a page dispatches to the host', () => {
  beforeEach(() => {
    call.mockReset();
    run.mockReset();
    call.mockResolvedValue(runtime.jsonToValue({}));
    run.mockResolvedValue({ status: 'denied' });
  });

  it('sends only reads through callAction, and every action the plugin declares a read goes that way', async () => {
    await dispatchEverything();
    const ids = new Set(call.mock.calls.map(([options]) => options.request.action));
    expect([...ids].sort()).toEqual([...READ_ACTIONS].sort());
    expect([...ids].filter((id) => WRITE_ACTIONS.includes(id))).toEqual([]);
  });

  it('sends the writes of the Data tab and the Editor through runAction, and nothing else', async () => {
    await dispatchEverything();
    expect(run.mock.calls.map(([options]) => options.request.action)).toEqual(WRITE_ACTIONS);
  });
});
