import { LinkProvider, TabPanel, Tabs, ViewFrame, type LinkHandler, type LinkTarget } from '@omniviewdev/kit';
import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { clusterRoleDefinition } from '../clusterroles/definition';
import { kindPages } from '../index';
import { hostRecord } from '../testing';

import { roleDefinition } from './definition';

// Exercise the contributed list/link, the object watch and the mounted tab together.
// Only the runtime boundary is replaced; grants come from the action, never the list body.
vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({
  ...await original<typeof runtime>(),
  useConnections: vi.fn(), useConnectionReadiness: vi.fn(), useConnectionMetadata: vi.fn(),
  useResolvedResourceTarget: vi.fn(), useBinding: vi.fn(), useResourceTypes: vi.fn(), callAction: vi.fn(),
}));

// This file is about the Permissions tab: the Overview's cards that read the backend for who a role is bound to are `rbac/useAccessSections.test.tsx`'s.
vi.mock('../../rbac/useAccessSections', () => ({ useBoundSections: () => ({ sections: [] }), useAccessSections: () => ({ sections: [] }) }));

const pages = kindPages();
const connection = 'kind-test';
const plugin = 'kubernetes';
const name = 'system:reader';
const call = vi.mocked(runtime.callAction);
const roleRoute: ContextV1['route'] = { page: 'role', connection, params: { namespace: 'west', name } };

function record(kind: typeof roleDefinition | typeof clusterRoleDefinition, uid = 'original', version = '17'): runtime.HostRecord {
  const host = hostRecord({ metadata: { name, ...(kind.namespaced ? { namespace: 'west' } : {}), uid, resourceVersion: version } }, 'reader', kind.type);
  host.record.sourceRevision = version;
  host.record.reference.incarnation = uid;
  if (!kind.namespaced) host.record.reference.address.scope = [];
  return host;
}

// What the host tells of the binding of the object's collection (one name), one delivery for each publication; the runtime keeps the records through a status that takes the object back (a denial).
let delivery = 0;
const ofObject = (asked: runtime.Binding | undefined): asked is runtime.ResourcesBinding => asked?.source === 'resources' && asked.scope?.some((constraint) => constraint.dimension === 'name') === true;

function publish(host: runtime.HostRecord, { live = true, readable = true, deleted = false, denied = false, epoch = 'one' } = {}) {
  const { address } = host.record.reference;
  const scope = [...address.scope, { dimension: 'name', value: address.id }].map(({ dimension, value }) => ({ dimension, match: 'oneOf' as const, values: [value] }));
  const target: runtime.ResolvedResourceTarget = {
    targetId: host.targetId, catalogRevision: epoch, authority: { continuity: 'connectionLocal', limitations: [] },
    target: { route: host.route, type: address.type, provider: address.provider, authority: address.authority, representation: host.record.representation.id, scope },
  };
  const capabilities = (live ? ['enumerate', 'sourceUpdates'] : ['enumerate']).map(operation => ({ operation, scope: [] }));
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: { data: [{ type: address.type, capabilities }] } } as never);
  vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: target } as never);
  delivery += 1;
  // A record the host cannot vouch for (`readable: false`) is one it cannot read again right now: `unavailable`, which keeps the record beside the failure. A deleted object has left the snapshot.
  const phase = denied ? 'denied' : readable ? 'ready' : 'unavailable';
  const state = {
    phase, freshness: live ? 'live' : 'stale', coverage: 'complete', source: { owner: 'test', key: 'key' },
    ...(denied ? { error: { code: 'FORBIDDEN', message: 'Access denied.' } } : readable ? {} : { error: { code: 'UNAVAILABLE', message: 'The cluster did not answer.' } }),
  };
  const idle = { phase: 'idle', freshness: 'stale', coverage: 'unknown', source: { owner: 'test', key: 'key' } };
  vi.mocked(runtime.useBinding).mockImplementation(((asked: runtime.Binding | undefined) => (ofObject(asked)
    ? { data: deleted ? [] : [host], state, generation: delivery, refresh: async () => undefined }
    : { data: undefined, state: idle, generation: 0, refresh: async () => undefined })) as never);
}

const objectBindings = () => vi.mocked(runtime.useBinding).mock.calls.filter(([asked]) => ofObject(asked));

function grid(resourceVersion: string, resource: string, names: readonly string[] | null = null) {
  return runtime.jsonToValue({ resourceVersion, catalogRevision: 'inventory', discoveryIncomplete: false, nextCursor: '', groups: [''], urlCount: 0, columns: ['get'], rows: [{ id: resource, group: '', resource, nonResourceURL: '', cells: { get: names }, operations: { get: 'served' } }], urlColumns: [], urlRows: [] });
}

function Page({ route, selected }: { route: ContextV1['route']; selected?: string }) {
  const page = pages[route.page];
  if (page?.kind !== 'detail') throw new Error(`No contributed detail page for ${route.page}`);
  const { usePage, definition } = page;
  const { source } = usePage({ plugin, route });
  const [chosen, choose] = useState(selected);
  const tab = chosen ?? definition.tabs[0]!.id;
  const content = source.view?.tabs[tab];
  return <ViewFrame label="Object content" fill={content?.kind === 'custom' && content.fill} resetKey={tab}
    tabs={<Tabs id="detail" label="Object details" tabs={definition.tabs} selected={tab} onSelect={choose} />}>
    <TabPanel id="detail" selected={tab}>{content?.kind === 'custom' ? content.content
      : <output>{source.state.kind === 'not-found' ? source.state.title ?? source.state.message : source.state.kind}</output>}</TabPanel>
  </ViewFrame>;
}

beforeEach(() => {
  vi.clearAllMocks();
  call.mockReset();
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: connection, name: 'Test cluster' }], isPending: false } } as never);
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected' } as never);
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: false, transportAvailable: false, snapshot: undefined } as never);
});

it.each([roleDefinition, clusterRoleDefinition])('opens $kind grants from its accessible list link, with exactly its own scope', async (kind) => {
  const host = record(kind);
  // ClusterRole also covers an authorized finished snapshot when no watch is offered.
  publish(host, { live: kind.namespaced });
  call.mockResolvedValue(grid('17', 'pods', ['named-pod']));
  const list = pages[kind.page];
  if (list?.kind !== 'filter-list') throw new Error(`No contributed list for ${kind.page}`);
  const column = list.definition.columns.find(({ id }) => id === 'name')!;
  const onOpen = vi.fn<LinkHandler['onOpen']>();
  const hrefOf = ({ page, params }: LinkTarget) => `#/${plugin}/${page}?${new URLSearchParams(params)}`;
  render(<LinkProvider handler={{ onOpen, hrefOf }}>{column.cell(kind.model.row(host))}</LinkProvider>);
  const link = screen.getByRole('link', { name });
  const params: Record<string, string> = kind.namespaced ? { namespace: 'west', name } : { name };
  const expected = { page: kind.namespaced ? 'role' : 'clusterrole', params };
  expect(link).toHaveAttribute('href', hrefOf(expected));
  link.focus();
  expect(link).toHaveFocus();
  fireEvent.click(link);
  const [target] = onOpen.mock.calls[0]!;
  expect(target).toEqual(expected);

  const route = { page: target.page, params: target.params ?? {}, connection };
  render(<Page route={route} selected="overview" />);
  const body = screen.getByRole('region', { name: 'Object content' });
  expect(body).not.toHaveAttribute('data-ov-fill');
  expect(call).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: 'Permissions' }));
  expect(await screen.findByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(body).toHaveAttribute('data-ov-fill');
  expect(screen.getByRole('button', { name: 'get pods: limited to 1 name' })).toBeInTheDocument();
  const scope = [
    ...(kind.namespaced ? [{ dimension: 'namespace', match: 'oneOf', values: ['west'] }] : []),
    { dimension: 'name', match: 'oneOf', values: [name] },
  ];
  expect(runtime.useResolvedResourceTarget).toHaveBeenCalledWith(expect.objectContaining({ type: kind.type, scope, enabled: true }));
  expect(runtime.useBinding).toHaveBeenCalledWith(expect.objectContaining({ source: 'resources', plugin, connection: host.route.connection, type: kind.type, scope }));
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ pluginID: plugin, request: {
    route: host.route, reference: host.record.reference, action: 'kubernetes.rbac-permissions.v1', input: runtime.jsonToValue({ resourceVersion: '17', pageSize: 32 }),
  } }));
  const resource = kind.namespaced ? 'services' : 'nodes';
  call.mockResolvedValueOnce(grid('17', resource));
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  expect(await screen.findByRole('rowheader', { name: resource })).toBeInTheDocument();
  expect(call.mock.lastCall?.[0].request).toMatchObject({
    reference: host.record.reference, route: host.route, input: runtime.jsonToValue({ resourceVersion: '17', mode: 'all', pageSize: 32 }),
  });
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  expect(body).not.toHaveAttribute('data-ov-fill');
  expect(screen.queryByRole('table', { name: /permissions/iu })).toBeNull();
});

it('drops grants on a retained watch image and reads the replacement, even if its version is unchanged across a reconnect', async () => {
  const original = record(roleDefinition);
  publish(original);
  call.mockResolvedValueOnce(grid('17', 'secrets'));
  const view = render(<Page route={roleRoute} />);
  await screen.findByRole('rowheader', { name: 'secrets' });

  publish(original, { readable: false });
  view.rerender(<Page route={roleRoute} />);
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Permissions unavailable');
  expect(call).toHaveBeenCalledTimes(1);

  const replacement = record(roleDefinition, 'replacement', '21');
  publish(replacement);
  call.mockResolvedValueOnce(grid('21', 'pods'));
  view.rerender(<Page route={roleRoute} />);
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(call.mock.lastCall?.[0].request).toMatchObject({ reference: { incarnation: 'replacement' }, input: runtime.jsonToValue({ resourceVersion: '21', pageSize: 32 }) });

  publish(replacement, { epoch: 'two' });
  call.mockResolvedValueOnce(grid('21', 'configmaps'));
  view.rerender(<Page route={roleRoute} />);
  await screen.findByRole('rowheader', { name: 'configmaps' });
  expect(screen.queryByRole('rowheader', { name: 'pods' })).not.toBeInTheDocument();
  publish(replacement, { deleted: true, epoch: 'two' });
  view.rerender(<Page route={roleRoute} />);
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent(`${name} was deleted`);
  expect(call).toHaveBeenCalledTimes(3);
});

it('does not read a same-named Role in another connection after the named connection disappears', () => {
  publish(record(roleDefinition));
  render(<Page route={{ ...roleRoute, connection: 'removed' }} />);
  expect(objectBindings()).toEqual([]);
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(call).not.toHaveBeenCalled();
});

it('discards a pending result after the watch loses access, even while the record is retained', async () => {
  const host = record(roleDefinition);
  const { promise, resolve } = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(promise);
  publish(host);
  const view = render(<Page route={roleRoute} />);
  const signal = call.mock.lastCall?.[0].signal;
  publish(host, { denied: true });
  view.rerender(<Page route={roleRoute} />);
  expect(signal?.aborted).toBe(true);
  await act(async () => { resolve(grid('17', 'secrets')); });
  // The host took the object back with the denial, though the runtime keeps its record: the page is the denial and holds nothing of the object.
  expect(screen.getByRole('status')).toHaveTextContent('denied');
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(1);
});
