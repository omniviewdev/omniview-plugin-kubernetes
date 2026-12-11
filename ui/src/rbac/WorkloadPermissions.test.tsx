import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';
import * as kindRows from '../kinds/useKindRows';

import { PodPermissions, WorkloadPermissions } from './WorkloadPermissions';
import type { GrantSource, RoleSources } from './workloadRead';

vi.mock('@omniviewdev/runtime/ui/v1', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn(), useConnectionMetadata: vi.fn() }));
vi.mock('../kinds/useKindRows', async original => ({ ...await original<typeof kindRows>(), useKindRows: vi.fn() }));

const call = vi.mocked(runtime.callAction);
const metadata = vi.mocked(runtime.useConnectionMetadata);
const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
const local = { id: 'source-local', roleID: 'role-local', role: { kind: 'Role', namespace: 'shop', name: 'reader' }, binding: { kind: 'RoleBinding', namespace: 'shop', name: 'pod-reader' } };
const global = { id: 'source-global', roleID: 'role-global', role: { kind: 'ClusterRole', namespace: '', name: 'inspect' }, binding: { kind: 'ClusterRoleBinding', namespace: '', name: 'all-inspectors' } };
const pod = { id: 'pods', group: '', resource: 'pods', nonResourceURL: '', scopeUnknown: false, cells: { get: 0, watch: null },
  operations: { get: 'served', watch: 'served', delete: 'served' }, evidence: { get: { [local.roleID]: 0 }, watch: { [global.roleID]: null } } };

const grid = ({ sources = [local, global], roleSources = Object.fromEntries(sources.map(source => [source.roleID, [source.id]])), ...over }:
{ readonly sources?: readonly GrantSource[]; readonly roleSources?: RoleSources } & Record<string, unknown> = {}) => runtime.jsonToValue({
  resourceVersion: '27', catalogRevision: 'api-v1', rulesRevision: 'rbac-a', discoveryIncomplete: false, watchIncomplete: false,
  scope: 'namespace', namespace: 'shop', serviceAccount: { namespace: 'shop', name: 'worker' },
  sources, roleSources, nameSets: [['cart']], namespaceBounds: null, issues: [], nextCursor: '', groups: [''], urlCount: 0, columns: ['get', 'watch', 'delete'], rows: [pod], ...over,
});

function observation(revision: string) {
  metadata.mockReturnValue({ supported: true, transportAvailable: true, isLoading: false, refresh, snapshot: {
    connectionID: 'kind-test', generation: 'g', revision, active: true, refreshing: false, entries: {
      'kubernetes.rbac.workload_revision': { state: 'current', value: revision, observedAt: '2026-12-10T10:00:00Z' },
      'kubernetes.discovery.inventory_revision': { state: 'current', value: 'api-v1', observedAt: '2026-12-10T10:00:00Z' },
    },
  } });
}

function subject(incarnation = 'u1', isPod = false) {
  const record = hostRecord({ metadata: { name: 'cart', namespace: 'shop' } }, 'cart', isPod ? 'k8s:/pods' : 'k8s:batch/cronjobs');
  record.record.sourceRevision = '27';
  record.record.reference.incarnation = incarnation;
  const target = { targetId: record.targetId, catalogRevision: '1', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  const Body = isPod ? PodPermissions : WorkloadPermissions;
  return <Body pluginID="kubernetes" record={record} target={target} />;
}

function request() {
  const { action, input, reference } = call.mock.lastCall![0].request;
  return { action, input: runtime.valueToJSON(input!), reference };
}

beforeEach(() => {
  call.mockReset();
  observation('1');
  vi.mocked(kindRows.useKindRows).mockReturnValue({ state: { kind: 'loaded' }, rows: [{ name: 'monitoring' }, { name: 'shop' }], complete: true } as never);
});

it('shows the account and grants by role, with exact binding scope and resource names on keyboard focus', async () => {
  call.mockResolvedValue(grid());
  render(subject());
  expect(await screen.findByText('shop/worker')).toBeInTheDocument();
  expect(screen.getByText('Pod template service account')).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Target namespace' })).toHaveValue('shop');
  const row = screen.getByRole('row', { name: /pods/u });
  const reader = within(row).getByRole('button', { name: /get pods.*Role shop\/reader/u });
  const inspector = within(row).getByRole('button', { name: /watch pods.*ClusterRole inspect/u });
  expect(reader.getAttribute('data-ov-tone')).not.toBe(inspector.getAttribute('data-ov-tone'));
  expect(reader.textContent).not.toBe(inspector.textContent);
  act(() => reader.focus());
  const restricted = await screen.findByRole('dialog', { name: /Role shop\/reader/u });
  expect(restricted).toHaveTextContent('RoleBinding shop/pod-reader');
  expect(restricted).toHaveTextContent('cart');
  expect(restricted).not.toHaveTextContent('all-inspectors');
  fireEvent.keyDown(reader, { key: 'Escape' });
  act(() => inspector.focus());
  const broad = await screen.findByRole('dialog', { name: /ClusterRole inspect/u });
  expect(broad).toHaveTextContent('ClusterRoleBinding all-inspectors');
  expect(broad).toHaveTextContent('All namespaces');
  expect(broad).toHaveTextContent('All resource names');
  expect(request()).toMatchObject({ action: 'kubernetes.workload-rbac-permissions.v1', input: { scope: 'namespace', namespace: 'shop' }, reference: { incarnation: 'u1' } });
});

it('asks the backend to filter by role and scope, and does not show the old namespace while switching', async () => {
  const pending = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ rows: [{ ...pod, cells: { get: 0 }, evidence: { get: { [local.roleID]: 0 } } }], roleSources: { [local.roleID]: [local.id] } }))
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(grid({ scope: 'all-namespaces', namespace: '' }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.click(screen.getByRole('combobox', { name: 'Bound role' }));
  fireEvent.click(screen.getByRole('option', { name: /Role shop\/reader/u }));
  const reader = await screen.findByRole('button', { name: /get pods.*Role shop\/reader/u });
  expect(request().input).toMatchObject({ source: local.roleID });
  expect(reader.closest('tr')).not.toHaveTextContent('inspect');
  expect(screen.queryByRole('button', { name: /ClusterRole inspect/u })).toBeNull();

  fireEvent.change(screen.getByRole('combobox', { name: 'Target namespace' }), { target: { value: 'monitoring' } });
  expect(request().input).toMatchObject({ scope: 'namespace', namespace: 'monitoring' });
  expect(request().input).not.toHaveProperty('source');
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'Permission scope' }), { target: { value: 'all-namespaces' } });
  expect(request().input).toMatchObject({ scope: 'all-namespaces' });
  expect(request().input).not.toHaveProperty('namespace');
  expect(screen.queryByRole('combobox', { name: 'Target namespace' })).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Permission scope' })).toHaveDisplayValue('Across namespaces');
  expect(await screen.findByText(/A grant can apply in one namespace without applying in others/u)).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /Role shop\/reader; evidence in namespace shop/u })).toHaveTextContent('1 ns');
  expect(screen.getByRole('button', { name: /ClusterRole inspect; evidence from cluster-wide bindings/u })).toHaveTextContent('All ns');
  await act(async () => { pending.resolve(grid({ namespace: 'monitoring', rows: [{ ...pod, id: 'secrets', resource: 'secrets' }] })); });
  expect(screen.queryByRole('rowheader', { name: 'secrets' })).toBeNull();
});

it('lists only granting roles in the legend but keeps bound roles and stable role numbers in the picker', async () => {
  const unread = Array.from({ length: 4 }, (_, i) => ({ ...local, id: `unread-binding-${i}`, roleID: `unread-role-${i}`, role: { ...local.role, name: `unread-${i}` } }));
  const sources = [local, ...unread, global];
  call.mockResolvedValueOnce(grid({ sources, roleSources: { [local.roleID]: [local.id], [global.roleID]: [global.id] } }))
    .mockResolvedValueOnce(grid({ sources, roleSources: { [global.roleID]: [global.id] },
      rows: [{ ...pod, cells: { watch: null }, evidence: { watch: { [global.roleID]: null } } }] }));
  render(subject());
  const legend = await screen.findByRole('group', { name: 'Role markers' });
  expect(await within(legend).findByText('6 · ClusterRole inspect')).toBeInTheDocument();
  expect(within(legend).getByText('1 · Role shop/reader')).toBeInTheDocument();
  expect(within(legend).queryByText(/unread/u)).toBeNull();
  const before = screen.getByRole('button', { name: /watch pods.*ClusterRole inspect/u });
  const tone = before.getAttribute('data-ov-tone');
  expect(tone).not.toBe(screen.getByRole('button', { name: /get pods.*Role shop\/reader/u }).getAttribute('data-ov-tone'));

  fireEvent.click(screen.getByRole('combobox', { name: 'Bound role' }));
  expect(screen.getByRole('option', { name: /Role shop\/unread-0/u })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('option', { name: '6 · ClusterRole inspect' }));
  const filtered = await screen.findByRole('button', { name: /watch pods.*ClusterRole inspect/u });
  expect(filtered).toHaveTextContent('6');
  expect(filtered).toHaveAttribute('data-ov-tone', tone);
  const narrowed = screen.getByRole('group', { name: 'Role markers' });
  expect(await within(narrowed).findByText('6 · ClusterRole inspect')).toBeInTheDocument();
  expect(within(narrowed).queryByText('1 · Role shop/reader')).toBeNull();
});

it('offers only admitted namespaces even when namespace discovery lists other names', async () => {
  call.mockResolvedValue(grid({ namespaceBounds: ['shop', 'metrics'] }));
  render(subject('u1', true));
  await screen.findByText('Service account');
  const selector = screen.getByRole('combobox', { name: 'Target namespace' });
  expect(within(selector).getByRole('option', { name: 'metrics' })).toBeInTheDocument();
  expect(within(selector).queryByRole('option', { name: 'monitoring' })).toBeNull();
});

it('fits multiple granting roles into one mark and keeps unknown target scope separate', async () => {
  const third = { ...local, id: 'source-auditor', roleID: 'role-auditor', role: { ...local.role, name: 'auditor' } };
  const claims = { [local.roleID]: 0, [global.roleID]: null, [third.roleID]: 1 };
  const merged = { ...pod, cells: { get: null }, evidence: { get: claims } };
  const custom = { ...merged, id: 'widgets', resource: 'widgets', scopeUnknown: true };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({
    scope: 'all-namespaces', namespace: '', sources: [local, global, third], nameSets: [['cart'], ['']], rows: [merged, custom],
  }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Permission scope' }), { target: { value: 'all-namespaces' } });
  const mark = await screen.findByRole('button', { name: /get pods.*2 more granting roles/u });
  expect(mark).toHaveTextContent('+2 · All + local');
  expect(screen.getByRole('rowheader', { name: 'widgets · Scope unknown' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /get widgets.*target scope is unknown/u })).toHaveTextContent('Scope ?');
  act(() => mark.focus());
  const evidence = await screen.findByRole('dialog', { name: 'Role and binding evidence' });
  expect(evidence).toHaveTextContent('RoleBinding shop/pod-reader');
  expect(evidence).toHaveTextContent('ClusterRoleBinding all-inspectors');
  expect(evidence).toHaveTextContent('Requests without a resource name');
});

it('keeps readable grants but labels missing cells unknown when RBAC inputs could not be read', async () => {
  call.mockResolvedValue(grid({ issues: [{ kind: 'RoleBinding', name: '', namespace: 'shop', reason: 'forbidden' }] }));
  render(subject());
  expect(await screen.findByText('RBAC data is incomplete')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /get pods.*Role shop\/reader/u })).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Grant unknown: RBAC data is incomplete' })).toBeInTheDocument();
  expect(screen.queryByLabelText('pods, delete: none')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Unread RBAC data' }));
  expect(screen.getByText(/RoleBinding shop: Access denied/u)).toBeInTheDocument();
});

it('drops old grants when RBAC changes, and hides both cell and source evidence after denial', async () => {
  const pending = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(grid()).mockReturnValueOnce(pending.promise);
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  act(() => screen.getByRole('button', { name: /get pods.*Role shop\/reader/u }).focus());
  observation('2');
  view.rerender(subject());
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(screen.getByRole('searchbox', { name: 'Search API groups, resources and URL paths' })).toHaveFocus();
  await act(async () => { pending.reject(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403, type: 'omniview:resource/error', title: 'Forbidden', detail: 'Forbidden' })); });
  expect(await screen.findByText('Permission to read RBAC data denied')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Role shop\/reader/u })).toBeNull();
  expect(screen.queryByText(/1 · Role shop\/reader/u)).toBeNull();
});

it('marks an unobserved watch as a snapshot and bypasses the grant cache only on an explicit refresh', async () => {
  call.mockResolvedValueOnce(grid({ watchIncomplete: true })).mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ scope: 'namespace', namespace: 'monitoring' }));
  render(subject());
  expect(await screen.findByText('Live permission updates are unavailable. Showing a snapshot.')).toBeInTheDocument();
  expect(request().input).not.toHaveProperty('refresh');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh grants' }));
  expect(request().input).toMatchObject({ refresh: true });
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(screen.queryByText('Live permission updates are unavailable. Showing a snapshot.')).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'Target namespace' }), { target: { value: 'monitoring' } });
  expect(request().input).not.toHaveProperty('refresh');
  await screen.findByRole('rowheader', { name: 'pods' });
});

it('reads URL evidence only in cluster scope', async () => {
  const url = { ...pod, id: 'health', nonResourceURL: '/healthz', resource: '', cells: { get: null }, operations: {}, evidence: { get: { [global.roleID]: null } } };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ scope: 'cluster', namespace: '', rows: [], urlCount: 1, sources: [global] }))
    .mockResolvedValueOnce(grid({ scope: 'cluster', namespace: '', urlColumns: ['get'], urlRows: [url], urlCount: 1, sources: [global] }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Permission scope' }), { target: { value: 'cluster' } });
  const table = await screen.findByRole('table', { name: /Non-resource URL grants/u });
  expect(within(table).getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
  const grant = within(table).getByRole('button', { name: /get \/healthz.*ClusterRole inspect/u });
  act(() => grant.focus());
  const details = await screen.findByRole('dialog', { name: /ClusterRole inspect/u });
  expect(details).toHaveTextContent('ClusterRoleBinding all-inspectors');
  expect(details).not.toHaveTextContent('All resource names');
  expect(request().input).toMatchObject({ scope: 'cluster', domain: 'urls' });
});
