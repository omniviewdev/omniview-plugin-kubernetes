import { PENDING_DELAY_MS, TabPanel, Tabs } from '@omniviewdev/kit';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useId, useState } from 'react';
import { expect, it, vi } from 'vitest';

import { kindPages } from '..';
import { hostRecord } from '../testing';

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof runtime>(),
  // The page reads no list in this test (the namespace directory of the scope control is not asked for): a binding that is not open.
  useBinding: vi.fn(() => ({ data: undefined, state: { phase: 'idle', freshness: 'stale', coverage: 'unknown', source: { owner: 'sessions', key: '' } }, refresh: async () => undefined })),
  callAction: vi.fn(),
  useConnectionMetadata: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useConnections: vi.fn(),
  useResolvedResourceTarget: vi.fn(),
  useResources: vi.fn(),
  useResourceTypes: vi.fn(),
}));

const name = 'cart';
const namespace = 'shop';
const version = '27';
const uid = 'deployment-1';
const type = 'k8s:apps/deployments';
const catalogRevision = 'api-v1';
const watchRevision = '11:4';
const record = hostRecord({
  kind: 'Deployment', metadata: { name, namespace, uid, resourceVersion: version },
  spec: { template: { spec: { serviceAccountName: 'worker' } } },
}, name, type);
record.record.reference.incarnation = uid;
record.record.sourceRevision = version;

const route = { page: 'deployment', connection: record.route.connection, params: { name, namespace } };
const context: ContextV1 = { plugin: 'kubernetes', route };
const page = kindPages()[route.page];
if (page?.kind !== 'detail') throw new Error('Expected the registered Deployment detail page.');
const { definition, usePage } = page;

function DeploymentDetail() {
  // Consume the real detail contribution as the host does. Admission and the
  // matrix stay in production code; the harness only selects and draws the tab.
  const { source } = usePage(context);
  const id = useId();
  const [selected, select] = useState(definition.tabs[0].id);
  const tab = source.view?.tabs[selected];
  return <>
    <Tabs id={id} label="Deployment sections" tabs={definition.tabs} selected={selected} onSelect={select} />
    <TabPanel id={id} selected={selected}>{tab?.kind === 'custom' ? tab.content : null}</TabPanel>
  </>;
}

const settle = async () => undefined;
const snapshot = { records: [record], view: { viewGeneration: 'one', readableGeneration: 'one' } };

function publishWorkload({ fetching = false, denied = false } = {}) {
  const collection = {
    resources: { data: snapshot, isSuccess: true, isFetching: fetching, isPlaceholderData: false, refetch: settle },
    acquired: { page: snapshot },
    isAcquiredRequestCurrent: !denied, isSynced: !denied, isLive: !denied, isSyncing: false,
    source: denied ? { state: 'failed', error: { code: 'FORBIDDEN', title: 'Denied', message: 'Access refused' } } : undefined,
  };
  vi.mocked(runtime.useResources).mockImplementation(({ request }) => (request ? collection : { resources: { refetch: settle } }) as never);
}

const binding = {
  id: 'binding-1', roleID: 'role-1', role: { kind: 'ClusterRole', namespace: '', name: 'reader' },
  binding: { kind: 'ClusterRoleBinding', namespace: '', name: 'workload-reader' },
};

function grants(row: string, scope: 'namespace' | 'cluster', domain: 'resources' | 'urls' = 'resources') {
  const urls = domain === 'urls';
  const columns = ['get'];
  const rows = [{
    id: row, group: '', resource: urls ? '' : row, nonResourceURL: urls ? row : '', scopeUnknown: false,
    cells: { get: null }, operations: urls ? {} : { get: 'served' }, coverage: {}, evidence: { get: { [binding.roleID]: null } },
  }];
  return runtime.jsonToValue({
    resourceVersion: version, catalogRevision, watchRevision, rulesRevision: 'rules-1', discoveryIncomplete: false, watchIncomplete: false,
    scope, namespace: scope === 'cluster' ? '' : namespace, namespaces: scope === 'cluster' ? [] : [namespace],
    serviceAccount: { namespace, name: 'worker' }, sources: [binding], roleSources: { [binding.roleID]: [binding.id] },
    nameSets: [], namespaceBounds: null, issues: [], nextCursor: '', groups: [''], urlCount: scope === 'cluster' ? 1 : 0,
    ...(urls ? { urlColumns: columns, urlRows: rows } : { columns, rows }),
  });
}

it('keeps the mounted Permissions frame through background reads and replaces it atomically until access is revoked', async () => {
  vi.useFakeTimers();
  try {
    const target: runtime.ResolvedResourceTarget = {
      targetId: record.targetId, catalogRevision, authority: { continuity: 'connectionLocal', limitations: [] },
      target: {
        ...record.record.reference.address, route: record.route, representation: record.record.representation.id,
        scope: [{ dimension: 'namespace', match: 'oneOf', values: [namespace] }, { dimension: 'name', match: 'oneOf', values: [name] }],
      },
    };
    vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: route.connection, name: 'Test cluster' }] } } as never);
    vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected', connect: settle, retry: settle } as never);
    vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: { data: [{ type, capabilities: [{ operation: 'sourceUpdates' }] }] } } as never);
    vi.mocked(runtime.useResolvedResourceTarget).mockImplementation(({ enabled }) => ({ data: enabled ? target : undefined }) as never);
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: true, transportAvailable: true, isLoading: false, refresh: settle, snapshot: {
      connectionID: route.connection, generation: 'connection-1', revision: 'metadata-1', active: true, refreshing: false, entries: {
        'kubernetes.discovery.inventory_revision': { state: 'current', value: catalogRevision, observedAt: '2026-12-10T10:00:00Z' },
        'kubernetes.rbac.workload_revision': { state: 'current', value: watchRevision, observedAt: '2026-12-10T10:00:00Z' },
      },
    } });
    publishWorkload();

    const projectedResources = Promise.withResolvers<runtime.Value>();
    const projectedURLs = Promise.withResolvers<runtime.Value>();
    const lateURLs = Promise.withResolvers<runtime.Value>();
    const call = vi.mocked(runtime.callAction);
    call.mockResolvedValueOnce(grants('pods', 'namespace'))
      .mockResolvedValueOnce(grants('pods', 'cluster'))
      .mockResolvedValueOnce(grants('/healthz', 'cluster', 'urls'))
      .mockReturnValueOnce(projectedResources.promise)
      .mockReturnValueOnce(projectedURLs.promise)
      .mockResolvedValueOnce(grants('services/status', 'cluster'))
      .mockReturnValueOnce(lateURLs.promise);

    const mounted = render(<DeploymentDetail />);
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Permissions' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cluster' })); });
    const resources = screen.getByRole('table', { name: /Resource grants · Cluster$/u });
    const urls = screen.getByRole('table', { name: /Non-resource URL grants · Cluster$/u });
    const podGrant = within(resources).getByRole('button', { name: 'get pods: granted' });
    act(() => podGrant.focus());
    const expectPreviousFrame = () => {
      expect(resources).toBeInTheDocument();
      expect(urls).toBeInTheDocument();
      expect(within(resources).getByRole('button', { name: 'get pods: granted' })).toBe(podGrant);
      expect(within(urls).getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
      expect(podGrant).toHaveFocus();
    };

    publishWorkload({ fetching: true });
    mounted.rerender(<DeploymentDetail />);
    expect(resources.isConnected, 'background fetch must not unmount the admitted Permissions matrix').toBe(true);
    expectPreviousFrame();
    expect(call).toHaveBeenCalledTimes(3);

    const search = screen.getByRole('searchbox');
    const submit = (value: string) => {
      act(() => search.focus());
      fireEvent.change(search, { target: { value } });
      fireEvent.keyDown(search, { key: 'Enter' });
    };
    submit('services');
    act(() => podGrant.focus());
    expectPreviousFrame();
    await act(async () => projectedResources.resolve(grants('services', 'cluster')));
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
    const previous = screen.getByRole('region', { name: 'Previous results: Resource grants · Cluster' });
    expect(within(previous).getByRole('status', { name: 'Updating permissions' })).toBeInTheDocument();
    expectPreviousFrame();
    expect(screen.queryByRole('rowheader', { name: 'services' })).not.toBeInTheDocument();

    await act(async () => projectedURLs.resolve(grants('/services', 'cluster', 'urls')));
    expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '/services' })).toBeInTheDocument();
    expect(screen.queryByRole('rowheader', { name: /^(?:pods|\/healthz)$/u })).not.toBeInTheDocument();
    expect(search).toHaveFocus();

    // Let another resource reply reach the frame, but revoke the enclosing
    // detail acquisition while its matching URL reply is still in flight.
    await act(async () => submit('services/status'));
    const [{ signal, request }] = call.mock.lastCall!;
    expect(runtime.valueToJSON(request.input!)).toMatchObject({ scope: 'cluster', domain: 'urls', search: 'services/status' });
    expect(signal?.aborted).toBe(false);
    expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '/services' })).toBeInTheDocument();
    expect(screen.getByText('shop/worker')).toBeInTheDocument();
    publishWorkload({ denied: true });
    mounted.rerender(<DeploymentDetail />);
    expect(screen.getByText('Permissions unavailable')).toBeInTheDocument();
    expect(screen.queryAllByRole('table')).toEqual([]);
    expect(screen.queryByText('shop/worker')).not.toBeInTheDocument();
    expect(signal?.aborted).toBe(true);

    await act(async () => lateURLs.resolve(grants('/services/status', 'cluster', 'urls')));
    expect(screen.getByText('Permissions unavailable')).toBeInTheDocument();
    expect(screen.queryAllByRole('table')).toEqual([]);
    expect(screen.queryByText('shop/worker')).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});
