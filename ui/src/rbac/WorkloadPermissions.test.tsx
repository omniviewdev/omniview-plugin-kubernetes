import { PENDING_DELAY_MS } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { dataState } from '../certs/testing';
import { serviceAccountDefinition } from '../kinds/serviceaccounts/definition';
import { hostRecord } from '../kinds/testing';
import * as kindRows from '../kinds/useKindRows';

import { PodPermissions, WorkloadPermissions } from './WorkloadPermissions';
import type { GrantSource, RoleSources } from './workloadRead';

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn(), useConnectionMetadata: vi.fn(), useBinding: vi.fn() }));
vi.mock('../kinds/useKindRows', async original => ({ ...await original<typeof kindRows>(), useKindRows: vi.fn() }));

const call = vi.mocked(runtime.callAction);
const metadata = vi.mocked(runtime.useConnectionMetadata);
const rulesBinding = vi.mocked(runtime.useBinding);
const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
const refreshRules = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
const local = { id: 'source-local', roleID: 'role-local', role: { kind: 'Role', namespace: 'shop', name: 'reader' }, binding: { kind: 'RoleBinding', namespace: 'shop', name: 'pod-reader' } };
const global = { id: 'source-global', roleID: 'role-global', role: { kind: 'ClusterRole', namespace: '', name: 'inspect' }, binding: { kind: 'ClusterRoleBinding', namespace: '', name: 'all-inspectors' } };
const pod = { id: 'pods', group: '', resource: 'pods', nonResourceURL: '', scopeUnknown: false, cells: { get: 0, watch: null },
  operations: { get: 'served', watch: 'served', delete: 'served' }, coverage: { get: 2 },
  evidence: { get: { [local.roleID]: 0 }, watch: { [global.roleID]: null } } };
const resourceRow = (name: string) => ({ ...pod, id: name, resource: name });
const clusterScope = { scope: 'cluster', namespace: '', namespaces: [], sources: [global] };
const clusterResource = (name: string) => ({ ...resourceRow(name), cells: { watch: null }, coverage: {}, evidence: { watch: { [global.roleID]: null } } });
const clusterURL = (path: string) => ({ ...pod, id: path, nonResourceURL: path, resource: '', cells: { get: null }, operations: {}, coverage: {}, evidence: { get: { [global.roleID]: null } } });

const grid = ({ sources = [local, global], roleSources = Object.fromEntries(sources.map(source => [source.roleID, [source.id]])), ...over }:
{ readonly sources?: readonly GrantSource[]; readonly roleSources?: RoleSources } & Record<string, unknown> = {}) => runtime.jsonToValue({
  resourceVersion: '27', catalogRevision: 'api-v1', rulesRevision: 'rbac-a', discoveryIncomplete: false,
  scope: 'namespace', namespace: 'shop', namespaces: ['shop'], serviceAccount: { namespace: 'shop', name: 'worker' },
  sources, roleSources, nameSets: [['cart']], namespaceBounds: null, issues: [], nextCursor: '', groups: [''], urlCount: 0, columns: ['get', 'watch', 'delete'], rows: [pod], ...over,
});

function observation(generation = 'g') {
  metadata.mockReturnValue({ supported: true, transportAvailable: true, isLoading: false, refresh, snapshot: {
    connectionID: 'kind-test', generation, revision: 'metadata-1', active: true, refreshing: false, entries: {
      'kubernetes.discovery.inventory_revision': { state: 'current', value: 'api-v1', observedAt: '2026-12-10T10:00:00Z' },
    },
  } });
}

// What the host tells of the review the Permissions tab follows (`useRulesRevision`): the revision of the rules its answer was made from, and whether it keeps that current. Each call is a delivery of the host.
let deliveries = 0;
function rules(revision: string | undefined, { phase = 'ready', freshness = 'live', generation, followsAll = true }: {
  readonly phase?: runtime.DataPhase; readonly freshness?: runtime.DataFreshness; readonly generation?: number; readonly followsAll?: boolean;
} = {}) {
  if (generation === undefined) deliveries += 1;
  rulesBinding.mockReturnValue({ data: revision === undefined ? undefined : runtime.jsonToValue({ rulesRevision: revision, followsAll }), state: dataState(phase, { freshness }), generation: generation ?? deliveries, refresh: refreshRules } as never);
}

/** The scope the review was last named in. */
const reviewScope = () => runtime.valueToJSON((rulesBinding.mock.lastCall![0] as runtime.ReadBinding).params!);

function subject(incarnation = 'u1', type = 'k8s:batch/cronjobs') {
  const account = type === 'k8s:/serviceaccounts';
  const name = account ? 'worker' : 'cart';
  const record = hostRecord({ metadata: { name, namespace: 'shop' } }, name, type);
  record.record.sourceRevision = '27';
  record.record.reference.incarnation = incarnation;
  const target = { targetId: record.targetId, catalogRevision: '1', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  const Body = account ? serviceAccountDefinition.detail!.secondaryTab!.Body : type === 'k8s:/pods' ? PodPermissions : WorkloadPermissions;
  return <Body pluginID="kubernetes" record={record} target={target} />;
}

function request() {
  const { action, input, reference } = call.mock.lastCall![0].request;
  return { action, input: runtime.valueToJSON(input!), reference };
}

function openNamespaces() {
  const toolbar = within(screen.getByRole('group', { name: 'Workload permission scope' }));
  fireEvent.click(toolbar.getByRole('button', { name: /namespace/iu }));
  return within(screen.getByRole('listbox', { name: 'Namespaces' }));
}

function openFilter(name: string) {
  fireEvent.click(screen.getByRole('combobox', { name }));
  return { list: within(screen.getByRole('listbox', { name })), search: screen.getByRole('combobox', { name: `Search ${name}` }) };
}

beforeAll(() => {
  // The picker mounts its popover only while open, but jsdom has no top-layer state.
  const rule = document.createElement('style');
  rule.textContent = '[popover] { display: block !important; }';
  document.head.append(rule);
  return () => rule.remove();
});

beforeEach(() => {
  call.mockReset();
  deliveries = 0;
  refreshRules.mockClear();
  observation();
  rules('rbac-a');
  vi.mocked(kindRows.useKindRows).mockReturnValue({ state: { kind: 'loaded' }, rows: [{ name: 'monitoring' }, { name: 'shop' }], complete: true } as never);
});

it.each([false, true])('accepts the first matching inventory fact without reading grants twice (already painted: %s)', async alreadyPainted => {
  metadata.mockReturnValue({ supported: undefined, transportAvailable: true, isLoading: true, refresh });
  const initial = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(initial.promise);
  const view = render(subject());
  const signal = call.mock.lastCall![0].signal;
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText('No RBAC grants in this scope')).toBeNull();
  if (alreadyPainted) {
    await act(async () => initial.resolve(grid()));
    expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  }
  observation();
  view.rerender(subject());
  expect(signal?.aborted).toBe(false);
  expect(call).toHaveBeenCalledTimes(1);
  if (alreadyPainted) expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  else await act(async () => initial.resolve(grid()));
  expect(screen.getByRole('button', { name: 'watch pods: granted' })).toBeInTheDocument();
  expect(screen.getByText('shop/worker')).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(1);
});

it('never publishes the in-flight grants if the host\'s first word is that the rules are not the ones they were read from', async () => {
  metadata.mockReturnValue({ supported: undefined, transportAvailable: true, isLoading: true, refresh });
  rules(undefined, { phase: 'loading' });
  const stale = Promise.withResolvers<runtime.Value>();
  const current = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
  const view = render(subject());
  rules('rbac-b');
  view.rerender(subject());
  await act(async () => stale.resolve(grid()));
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(screen.queryByText('shop/worker')).toBeNull();
  await act(async () => current.resolve(grid({ rulesRevision: 'rbac-b', rows: [resourceRow('services')] })));
  expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(2);
});

it('reads the grants again once when the host tells that a Role changed, and again for no equal word', async () => {
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ rulesRevision: 'rbac-b', rows: [resourceRow('services')] }));
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(call).toHaveBeenCalledTimes(1);

  rules('rbac-a');
  view.rerender(subject());
  expect(call).toHaveBeenCalledTimes(1);

  rules('rbac-b');
  view.rerender(subject());
  expect(await screen.findByRole('rowheader', { name: 'services' })).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(call).toHaveBeenCalledTimes(2);

  rules('rbac-b');
  view.rerender(subject());
  await act(async () => {});
  expect(call).toHaveBeenCalledTimes(2);
  expect(refreshRules).not.toHaveBeenCalled();
});

it('does not read the grants again for a window that was read after the rules the host tells, and says nothing of a following it does not know yet', async () => {
  // The host's first word is of rules the window was read from: nothing is read again, and nothing is said while it is not known whether the review is followed.
  rules(undefined, { phase: 'loading' });
  call.mockResolvedValueOnce(grid());
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(screen.queryByText(/Showing a snapshot/u)).toBeNull();
  rules('rbac-a');
  view.rerender(subject());
  await act(async () => {});
  expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(1);
});

it.each([
  ['denied', 'Permission to read RBAC data denied'],
  ['not-found', 'Resource no longer found'],
  ['replaced', 'Workload changed'],
] as const)('withdraws both windows when the host says %s, and reads nothing until it delivers again', async (phase, words) => {
  const clusterGrid = { ...clusterScope, urlCount: 1 };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ ...clusterGrid, rows: [clusterResource('pods')] }))
    .mockResolvedValueOnce(grid({ ...clusterGrid, urlColumns: ['get'], urlRows: [clusterURL('/healthz')] }))
    .mockResolvedValueOnce(grid({ ...clusterGrid, rows: [clusterResource('pods')] }))
    .mockResolvedValueOnce(grid({ ...clusterGrid, urlColumns: ['get'], urlRows: [clusterURL('/healthz')] }));
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.click(screen.getByRole('button', { name: 'Cluster' }));
  await screen.findByRole('rowheader', { name: '/healthz' });
  const reads = call.mock.calls.length;

  rules('rbac-a', { phase, generation: 1 });
  view.rerender(subject());
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  expect(screen.queryByText('shop/worker')).toBeNull();
  expect(screen.getByText(words)).toBeInTheDocument();
  // The runtime keeps its data through a withdrawal: a ready state that brought no delivery is not an answer.
  rules('rbac-a', { generation: 1 });
  view.rerender(subject());
  await act(async () => {});
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  expect(call).toHaveBeenCalledTimes(reads);

  rules('rbac-a', { generation: 5 });
  view.rerender(subject());
  expect(await screen.findByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(await screen.findByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(reads + 2);
});

it('withdraws the grants for a failed run that is not provably only a failed read, and keeps them as a snapshot for one that is', async () => {
  call.mockResolvedValue(grid());
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  rulesBinding.mockReturnValue({ data: undefined, state: dataState('failed', { freshness: 'stale', error: { code: 'UNAVAILABLE', message: 'x' } }), generation: 1, refresh: refreshRules } as never);
  view.rerender(subject());
  expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(screen.getByText('Live permission updates are unavailable. Showing a snapshot.')).toBeInTheDocument();

  rulesBinding.mockReturnValue({ data: undefined, state: dataState('failed', { freshness: 'stale', error: { code: 'PROVIDER_ERROR', message: 'x' } }), generation: 1, refresh: refreshRules } as never);
  view.rerender(subject());
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(screen.getByText('RBAC data unavailable')).toBeInTheDocument();
});

it('reads again when the host answers other rules than the window and then the first rules again: the delivery counts, not the revision', async () => {
  call.mockResolvedValueOnce(grid({ rulesRevision: 'rbac-b', rows: [resourceRow('temporary')] })).mockResolvedValueOnce(grid({ rulesRevision: 'rbac-a' }));
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'temporary' });

  rules('rbac-b');
  view.rerender(subject());
  expect(screen.queryByText(/could not be confirmed/u)).toBeNull();
  expect(call).toHaveBeenCalledTimes(1);

  rules('rbac-a');
  view.rerender(subject());
  expect(await screen.findByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: 'temporary' })).toBeNull();
  expect(call).toHaveBeenCalledTimes(2);
});

it('says the grants could not be confirmed when a window read other rules than the host last told, and offers a Refresh that reads them again', async () => {
  // A grant that was there for a moment between two answers that are the same: the host never tells another delivery, so the window is not confirmed by one.
  call.mockResolvedValueOnce(grid({ rulesRevision: 'rbac-b', rows: [resourceRow('temporary')] })).mockResolvedValueOnce(grid());
  render(subject());
  await screen.findByRole('rowheader', { name: 'temporary' });
  expect(screen.getByText('These grants could not be confirmed against the current rules. Refresh to read them again.')).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Refresh grants' }));
  expect(await screen.findByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(screen.queryByText(/could not be confirmed/u)).toBeNull();
  expect(screen.queryByRole('rowheader', { name: 'temporary' })).toBeNull();
});

it('reads the review in the scope the tab shows, for the object at its version', async () => {
  rules(undefined, { phase: 'loading' });
  call.mockResolvedValue(grid());
  render(subject());
  await act(async () => {});
  expect(reviewScope()).toEqual({ resourceVersion: '27', pageSize: 1, scope: 'namespace', namespace: 'shop' });
  expect(screen.queryByText(/Showing a snapshot/u)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Cluster' }));
  expect(reviewScope()).toEqual({ resourceVersion: '27', pageSize: 1, scope: 'cluster' });
});

it.each([
  ['follows', { freshness: 'live' as const }, false],
  ['does not follow', { freshness: 'stale' as const }, true],
  ['reads a kind it does not follow', { followsAll: false }, true],
])('says the grants are a snapshot, with a Refresh, only when the host %s the review', async (_, state, snapshot) => {
  rules('rbac-a', state);
  call.mockResolvedValue(grid());
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(!!screen.queryByText('Live permission updates are unavailable. Showing a snapshot.')).toBe(snapshot);
  expect(!!screen.queryByRole('button', { name: 'Refresh grants' })).toBe(snapshot);
});

it.each(['k8s:batch/cronjobs', 'k8s:/pods', 'k8s:/serviceaccounts'])('keeps loaded grants through a mode change for %s', async type => {
  const discovered = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(grid()).mockReturnValueOnce(discovered.promise);
  render(subject('u1', type));
  await screen.findByRole('rowheader', { name: 'pods' });
  const mode = screen.getByRole('radio', { name: 'Discovered' });
  mode.focus();
  fireEvent.click(mode);
  expect(request().input).toMatchObject({ scope: 'namespace', namespace: 'shop', mode: 'all' });
  expect(screen.getByRole('button', { name: 'watch pods: granted' })).toBeInTheDocument();
  expect(screen.getByText('shop/worker')).toBeInTheDocument();
  expect(screen.queryByText('No discovered permission targets')).toBeNull();
  await act(async () => discovered.resolve(grid({ rows: [resourceRow('services')] })));
  expect(screen.getByRole('button', { name: 'watch services: granted' })).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(mode).toHaveFocus();
  expect(call).toHaveBeenCalledTimes(2);
});

it('shows the account in the scope toolbar and opens structured grant evidence on keyboard focus', async () => {
  call.mockResolvedValue(grid());
  render(subject());
  const toolbar = within(screen.getByRole('group', { name: 'Workload permission scope' }));
  expect(await toolbar.findByText('shop/worker')).toBeInTheDocument();
  expect(toolbar.getByText('Pod template service account')).toBeInTheDocument();
  expect(screen.queryByText(/RBAC only; token mounting/u)).toBeNull();
  expect(toolbar.getByRole('button', { name: 'Namespace shop' })).toBeInTheDocument();
  const row = screen.getByRole('row', { name: /pods/u });
  const reader = within(row).getByRole('button', { name: /get pods: partially granted.*name restrictions/u });
  const inspector = within(row).getByRole('button', { name: 'watch pods: granted' });
  expect(reader).toHaveTextContent(/^$/u);
  expect(inspector).toHaveTextContent(/^$/u);
  act(() => reader.focus());
  const restricted = await screen.findByRole('dialog', { name: 'Grant evidence' });
  expect(within(restricted).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['Namespace', 'Kind', 'Name']);
  const localGroup = within(within(restricted).getByRole('rowheader', { name: 'shop' }).closest('tbody')!);
  expect(localGroup.getByRole('cell', { name: 'Role' })).toBeInTheDocument();
  expect(localGroup.getByRole('rowheader', { name: 'shop/reader' })).toBeInTheDocument();
  expect(localGroup.getByRole('cell', { name: 'RoleBinding' })).toBeInTheDocument();
  expect(localGroup.getByRole('cell', { name: 'shop/pod-reader' })).toBeInTheDocument();
  expect(localGroup.getByRole('list', { name: 'Resource names' })).toHaveTextContent('cart');
  expect(restricted).not.toHaveTextContent('all-inspectors');
  fireEvent.keyDown(reader, { key: 'Escape' });
  act(() => inspector.focus());
  const broad = await screen.findByRole('dialog', { name: 'Grant evidence' });
  const wideGroup = within(within(broad).getByRole('rowheader', { name: 'All namespaces' }).closest('tbody')!);
  expect(wideGroup.getByRole('cell', { name: 'ClusterRole' })).toBeInTheDocument();
  expect(wideGroup.getByRole('rowheader', { name: 'inspect' })).toBeInTheDocument();
  expect(wideGroup.getByRole('cell', { name: 'ClusterRoleBinding' })).toBeInTheDocument();
  expect(wideGroup.getByRole('cell', { name: 'all-inspectors' })).toBeInTheDocument();
  expect(broad).not.toHaveTextContent('All resource names');
  expect(request()).toMatchObject({ action: 'kubernetes.workload-rbac-permissions.v1', input: { scope: 'namespace', namespace: 'shop' }, reference: { incarnation: 'u1' } });
});

it('filters by multiple bound roles and clears scope-specific choices when switching namespaces', async () => {
  const pending = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ rows: [{ ...pod, cells: { get: 0 }, evidence: { get: { [local.roleID]: 0 } } }], roleSources: { [local.roleID]: [local.id] } }))
    .mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid())
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(grid({
      scope: 'all-namespaces', namespace: '', namespaces: [], rows: [{ ...pod, coverage: { get: 3 } }],
    }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  const roles = openFilter('Bound roles');
  fireEvent.click(roles.list.getByRole('option', { name: 'Role shop/reader' }));
  const reader = await screen.findByRole('button', { name: /get pods: partially granted/u });
  expect(request().input).toMatchObject({ sources: [local.roleID] });
  expect(within(reader.closest('tr')!).queryByRole('button', { name: /watch pods: granted/u })).toBeNull();
  fireEvent.click(roles.list.getByRole('option', { name: 'ClusterRole inspect' }));
  await screen.findByRole('button', { name: 'watch pods: granted' });
  expect(request().input).toMatchObject({ sources: [local.roleID, global.roleID] });
  expect(roles.list.getByRole('option', { name: 'Role shop/reader' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(roles.search, { key: 'Escape' });
  const groups = openFilter('API groups');
  fireEvent.click(groups.list.getByRole('option', { name: '(core)' }));
  expect(request().input).toMatchObject({ sources: [local.roleID, global.roleID], groups: [''] });
  fireEvent.keyDown(groups.search, { key: 'Escape' });

  const picker = openNamespaces();
  const search = screen.getByRole('combobox', { name: 'Namespaces' });
  fireEvent.change(search, { target: { value: 'monit' } });
  expect(picker.queryByRole('option', { name: /^shop\b/u })).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(request().input).toMatchObject({ scope: 'namespaces', namespaces: ['monitoring', 'shop'] });
  expect(request().input).not.toHaveProperty('sources');
  expect(request().input).not.toHaveProperty('groups');
  expect(screen.getByRole('combobox', { name: 'Bound roles' })).toHaveTextContent('All bound roles');
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  fireEvent.change(search, { target: { value: '' } });
  fireEvent.click(picker.getByRole('option', { name: 'All namespaces' }));
  expect(request().input).toMatchObject({ scope: 'all-namespaces' });
  expect(request().input).not.toHaveProperty('namespace');
  expect(request().input).not.toHaveProperty('namespaces');
  expect(screen.getByRole('button', { name: 'All namespaces' })).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /get pods: partially granted.*some namespaces/u })).toHaveTextContent(/^$/u);
  expect(screen.getByRole('button', { name: /watch pods: granted.*all namespaces/u })).toHaveTextContent(/^$/u);
  await act(async () => { pending.resolve(grid({
    scope: 'namespaces', namespace: '', namespaces: ['monitoring', 'shop'], rows: [{ ...pod, id: 'secrets', resource: 'secrets' }],
  })); });
  expect(screen.queryByRole('rowheader', { name: 'secrets' })).toBeNull();
});

it('keeps non-granting bound roles selectable by name without a role legend', async () => {
  const unread = { ...local, id: 'unread-binding', roleID: 'unread-role', role: { ...local.role, name: 'unread' } };
  const sources = [local, unread, global];
  call.mockResolvedValueOnce(grid({ sources, roleSources: { [local.roleID]: [local.id], [global.roleID]: [global.id] } }))
    .mockResolvedValueOnce(grid({ sources, roleSources: {}, rows: [] }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  expect(screen.queryByRole('group', { name: 'Role markers' })).toBeNull();
  const roles = openFilter('Bound roles');
  expect(roles.list.getByRole('option', { name: 'ClusterRole inspect' })).toBeInTheDocument();
  fireEvent.change(roles.search, { target: { value: 'unread' } });
  expect(roles.list.queryByRole('option', { name: 'ClusterRole inspect' })).toBeNull();
  fireEvent.keyDown(roles.search, { key: 'Enter' });
  expect(request().input).toMatchObject({ sources: [unread.roleID] });
  expect(await screen.findByText('No matching permission targets')).toBeInTheDocument();
});

it.each(['k8s:/pods', 'k8s:/serviceaccounts'])('does not broaden on empty or pending namespace choices for %s', async type => {
  const pending = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(pending.promise);
  render(subject('u1', type));
  const picker = openNamespaces();
  expect(picker.queryByRole('option', { name: /^monitoring\b/u })).toBeNull();
  const own = picker.getByRole('option', { name: /^shop\b/u });
  expect(own).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(own);
  expect(call).toHaveBeenCalledTimes(1);
  expect(request()).toMatchObject({
    action: 'kubernetes.workload-rbac-permissions.v1',
    input: { scope: 'namespace', namespace: 'shop' },
    reference: { address: { type, id: type === 'k8s:/serviceaccounts' ? 'worker' : 'cart' }, incarnation: 'u1' },
  });
  await act(async () => { pending.resolve(grid({ namespaceBounds: ['shop', 'metrics'] })); });
  expect(await screen.findByText('Service account')).toBeInTheDocument();
  expect(picker.getByRole('option', { name: /^metrics\b/u })).toBeInTheDocument();
  expect(picker.queryByRole('option', { name: /^monitoring\b/u })).toBeNull();
});

it('shows selected namespace coverage independently of name restrictions and cluster-wide bindings', async () => {
  const monitoring = { ...local, id: 'source-monitoring', roleID: 'role-monitoring',
    role: { ...local.role, namespace: 'monitoring' }, binding: { ...local.binding, namespace: 'monitoring' } };
  const row = { ...pod, cells: { get: null, watch: 0, delete: 0, update: null }, coverage: { watch: 2, delete: 3, update: 1 },
    evidence: { get: { [local.roleID]: null, [monitoring.roleID]: null }, watch: { [global.roleID]: 0 },
      delete: { [local.roleID]: 0 }, update: { [local.roleID]: null } } };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({
    scope: 'namespaces', namespace: '', namespaces: ['monitoring', 'shop'],
    sources: [local, monitoring, global], columns: ['get', 'watch', 'delete', 'update'], rows: [row],
  })).mockResolvedValueOnce(grid({ namespace: 'monitoring', namespaces: ['monitoring'], sources: [monitoring, global], rows: [] }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  const picker = openNamespaces();
  fireEvent.click(picker.getByRole('option', { name: /^monitoring\b/u }));
  const full = await screen.findByRole('button', { name: 'get pods: granted; all selected namespaces' });
  expect(screen.getByRole('button', { name: 'watch pods: partially granted; all selected namespaces; name restrictions' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'delete pods: partially granted; some selected namespaces; name restrictions' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'update pods: partially granted; some selected namespaces' })).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Namespaces' }), { key: 'Escape' });
  act(() => full.focus());
  const evidence = within(await screen.findByRole('dialog', { name: 'Grant evidence' }));
  expect(evidence.getByRole('rowheader', { name: 'shop' })).toBeInTheDocument();
  expect(evidence.getByRole('rowheader', { name: 'monitoring' })).toBeInTheDocument();
  expect(evidence.queryByRole('rowheader', { name: 'All namespaces' })).toBeNull();
  expect(call).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(full, { key: 'Escape' });
  fireEvent.click(openNamespaces().getByRole('option', { name: /^shop\b/u }));
  expect(request().input).toMatchObject({ scope: 'namespace', namespace: 'monitoring' });
  expect(request().input).not.toHaveProperty('namespaces');
  expect(await screen.findByText('No RBAC grants in this scope')).toBeInTheDocument();
});

it('refuses evidence for a different namespace set than the one selected', async () => {
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ scope: 'namespaces', namespace: '', namespaces: ['shop', 'other'] }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.click(openNamespaces().getByRole('option', { name: /^monitoring\b/u }));
  expect(await screen.findByText('RBAC data unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
});

// A directory counts as the whole list of namespaces only when the host says it is (`complete`): one that answered without saying so is neither a list to call a name missing by nor one that is on its way.
it.each([
  { refreshing: false, note: 'Namespace directory unavailable. Showing only known namespaces.' },
  { refreshing: true, note: 'Loading available namespaces…' },
])('says of a namespace directory that is not the whole list that it is $note (refreshing: $refreshing)', async ({ refreshing, note }) => {
  call.mockResolvedValueOnce(grid());
  vi.mocked(kindRows.useKindRows).mockReturnValue({ state: { kind: 'loaded' }, rows: [{ name: 'monitoring' }, { name: 'shop' }], complete: false, refreshing } as never);
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });

  const picker = openNamespaces();

  expect(picker.getByRole('option', { name: /^monitoring\b/u })).toBeInTheDocument();
  expect(screen.getByText(note)).toBeInTheDocument();
});

it('keeps grant scope and name restrictions distinct when several roles apply', async () => {
  const extra = { ...local, id: 'source-api', binding: { ...local.binding, name: 'api-reader' } };
  const third = { ...local, id: 'source-auditor', roleID: 'role-auditor', role: { ...local.role, name: 'auditor' },
    binding: { ...local.binding, name: 'audit-reader' } };
  const claims = { [local.roleID]: 0, [global.roleID]: null, [third.roleID]: 1 };
  const merged = { ...pod, cells: { get: null, watch: null }, coverage: { watch: 2 }, evidence: { get: claims, watch: { [local.roleID]: null, [global.roleID]: 0 } } };
  const custom = { ...merged, id: 'widgets', resource: 'widgets', scopeUnknown: true };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({
    scope: 'all-namespaces', namespace: '', namespaces: [], sources: [local, extra, global, third],
    roleSources: { [local.roleID]: [local.id, extra.id], [global.roleID]: [global.id], [third.roleID]: [third.id] },
    nameSets: [['cart'], ['']], rows: [merged, custom],
  }));
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.click(openNamespaces().getByRole('option', { name: 'All namespaces' }));
  const mark = await screen.findByRole('button', { name: /get pods: granted.*all namespaces/u });
  expect(mark).toHaveTextContent(/^$/u);
  expect(screen.getByRole('rowheader', { name: 'widgets · Scope unknown' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /get widgets: partially granted.*target scope is unknown/u })).toHaveTextContent(/^$/u);
  act(() => mark.focus());
  const evidence = await screen.findByRole('dialog', { name: 'Grant evidence' });
  const evidenceRows = [
    ['All namespaces', [
      ['ClusterRole', 'inspect'],
      ['ClusterRoleBinding', 'all-inspectors'],
    ]],
    ['shop', [
      ['Role', 'shop/reader'],
      ['RoleBinding', 'shop/pod-reader'],
      ['RoleBinding', 'shop/api-reader'],
      ['Role', 'shop/auditor'],
      ['RoleBinding', 'shop/audit-reader'],
    ]],
  ] as const;
  const insideEvidence = within(evidence);
  for (const [scope, expected] of evidenceRows) {
    const group = insideEvidence.getByRole('rowheader', { name: scope }).closest('tbody')!;
    expect(group.rows[0].cells[0].rowSpan || group.rows.length).toBe(group.rows.length);
    const kindAndName = Array.from(group.rows, (row, index) => Array.from(row.cells).slice(index === 0 ? 1 : 0))
      .filter(cells => cells[0]?.colSpan === 1)
      .map(cells => cells.map(cell => cell.textContent));
    expect(kindAndName).toEqual(expected);
  }
  const localGroup = insideEvidence.getByRole('rowheader', { name: 'shop' }).closest('tbody')!;
  const wideGroup = insideEvidence.getByRole('rowheader', { name: 'All namespaces' }).closest('tbody')!;
  expect(localGroup).toHaveTextContent('Requests without a resource name');
  expect(wideGroup).not.toHaveTextContent('cart');

  const mixed = screen.getByRole('button', { name: /watch pods: partially granted/u });
  fireEvent.keyDown(mark, { key: 'Escape' });
  act(() => mixed.focus());
  const mixedEvidence = await screen.findByRole('dialog', { name: 'Grant evidence' });
  const mixedLocal = within(mixedEvidence).getByRole('rowheader', { name: 'shop' }).closest('tbody')!;
  const mixedWide = within(mixedEvidence).getByRole('rowheader', { name: 'All namespaces' }).closest('tbody')!;
  expect(mixedLocal).not.toHaveTextContent(/resource names/iu);
  expect(within(mixedWide).getByRole('list', { name: 'Resource names' })).toHaveTextContent('cart');
  expect(mixedEvidence).not.toHaveTextContent('All resource names');
});

it('shows parent resource name restrictions for subresource create', async () => {
  const target = { ...pod, id: '*', resource: '*', cells: { create: 0 },
    operations: { create: 'not-served' }, coverage: { create: 2 }, evidence: { create: { [local.roleID]: 0 } } };
  call.mockResolvedValue(grid({ columns: ['create'], nameSets: [['', 'cart', 'checkout']], rows: [target] }));
  render(subject());
  const grant = await screen.findByRole('button', { name: /create \*: partially granted.*name restrictions/u });
  act(() => grant.focus());
  const evidence = within(await screen.findByRole('dialog', { name: 'Grant evidence' }));
  expect(evidence.getByRole('caption')).toHaveTextContent('Operation not advertised by the API');
  expect(evidence.getByText('Requests without a resource name')).toBeInTheDocument();
  expect(evidence.getByText('Parent resource names · Subresource create only')).toBeInTheDocument();
  const names = within(evidence.getByRole('list', { name: 'Parent resource names' }));
  expect(names.getAllByRole('listitem').map(item => item.textContent)).toEqual(['cart', 'checkout']);
});

it('keeps readable grants but labels missing cells unknown when RBAC inputs could not be read', async () => {
  call.mockResolvedValue(grid({ issues: [{ kind: 'RoleBinding', name: '', namespace: 'shop', reason: 'forbidden' }] }));
  render(subject());
  expect(await screen.findByText('RBAC data is incomplete')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /get pods: partially granted/u })).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Grant unknown: RBAC data is incomplete' })).toBeInTheDocument();
  expect(screen.queryByLabelText('pods, delete: none')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Unread RBAC data' }));
  expect(screen.getByText(/RoleBinding shop: Access denied/u)).toBeInTheDocument();
});

it('drops old grants when RBAC changes, and hides both cell and source evidence after denial', async () => {
  const pending = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(grid()).mockReturnValueOnce(pending.promise);
  rules('rbac-a', { freshness: 'stale' });
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  act(() => screen.getByRole('button', { name: /get pods: partially granted/u }).focus());
  expect(await screen.findByRole('dialog', { name: 'Grant evidence' })).toBeInTheDocument();
  expect(screen.getByText(/Showing a snapshot/u)).toBeInTheDocument();
  rules('rbac-b', { freshness: 'stale' });
  view.rerender(subject());
  expect(screen.queryByRole('rowheader', { name: 'pods' })).toBeNull();
  expect(screen.getByRole('searchbox', { name: 'Search API groups, resources and URL paths' })).toHaveFocus();
  await act(async () => { pending.reject(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403, type: 'omniview:resource/error', title: 'Forbidden', detail: 'Forbidden' })); });
  expect(await screen.findByText('Permission to read RBAC data denied')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /get pods: partially granted/u })).toBeNull();
  expect(screen.queryByRole('dialog', { name: 'Grant evidence' })).toBeNull();
  expect(screen.queryByText('shop/worker')).toBeNull();
  expect(screen.queryByText(/Showing a snapshot/u)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Refresh grants' })).toBeNull();
  expect(openFilter('Bound roles').list.queryByRole('option', { name: 'Role shop/reader' })).toBeNull();
});

it.each(['connection generation changes', 'URL read is denied'] as const)('discards both workload panels when %s', async fence => {
  const candidateURL = Promise.withResolvers<runtime.Value>();
  const fresh = Promise.withResolvers<runtime.Value>();
  const clusterGrid = { ...clusterScope, urlCount: 1 };
  call.mockResolvedValueOnce(grid()).mockResolvedValueOnce(grid({ ...clusterGrid, rows: [clusterResource('pods')] }))
    .mockResolvedValueOnce(grid({ ...clusterGrid, urlColumns: ['get'], urlRows: [clusterURL('/healthz')] }))
    .mockResolvedValueOnce(grid({ ...clusterGrid, rows: [clusterResource('services')] }))
    .mockReturnValueOnce(candidateURL.promise).mockReturnValueOnce(fresh.promise);
  const view = render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  fireEvent.click(screen.getByRole('button', { name: 'Cluster' }));
  await screen.findByRole('rowheader', { name: '/healthz' });
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'services' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  await act(async () => {});
  expect(request().input).toMatchObject({ scope: 'cluster', search: 'services', domain: 'urls' });
  expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: 'services' })).toBeNull();
  if (fence === 'connection generation changes') {
    const signal = call.mock.lastCall![0].signal;
    observation('g2');
    view.rerender(subject());
    expect(signal?.aborted).toBe(true);
    expect(screen.queryAllByRole('rowheader')).toEqual([]);
    await act(async () => candidateURL.resolve(grid({ ...clusterGrid, urlColumns: ['get'], urlRows: [clusterURL('/services')] })));
  } else {
    await act(async () => candidateURL.reject(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403, type: 'omniview:resource/error', title: 'Forbidden', detail: 'Forbidden' })));
    expect(screen.getByText('Permission to read RBAC data denied')).toBeInTheDocument();
    expect(screen.queryAllByRole('rowheader')).toEqual([]);
    fireEvent.change(search, { target: { value: 'services/status' } });
    fireEvent.keyDown(search, { key: 'Enter' });
  }
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  expect(screen.queryByText('shop/worker')).toBeNull();
  expect(openFilter('Bound roles').list.queryByRole('option', { name: 'ClusterRole inspect' })).toBeNull();
  await act(async () => fresh.resolve(grid({ ...clusterScope, rows: [clusterResource('services/status')] })));
  expect(screen.getByRole('rowheader', { name: 'services/status' })).toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: /^(?:pods|services|\/healthz|\/services)$/u })).toBeNull();
  expect(call).toHaveBeenCalledTimes(6);
});

it.each([false, true])('keeps snapshot grants while refreshing only the requested acquisition (slow: %s)', async slow => {
  vi.useFakeTimers();
  try {
    const pending = Promise.withResolvers<runtime.Value>();
    call.mockResolvedValueOnce(grid()).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(grid({
      scope: 'all-namespaces', namespace: '', namespaces: [], rows: [{ ...pod, coverage: { get: 3 } }],
    }));
    rules('rbac-a', { freshness: 'stale' });
    const view = render(subject());
    await act(async () => {});
    const snapshot = 'Live permission updates are unavailable. Showing a snapshot.';
    expect(screen.getByText(snapshot)).toBeInTheDocument();
    expect(request().input).not.toHaveProperty('refresh');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh grants' }));
    expect(request().input).not.toHaveProperty('refresh');
    expect(refreshRules).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS - 1));
    expect(screen.queryByRole('status', { name: 'Updating permissions' })).toBeNull();
    if (slow) {
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole('status', { name: 'Updating permissions' })).toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'watch pods: granted' })).toBeInTheDocument();
    expect(screen.getByText(snapshot)).toBeInTheDocument();
    await act(async () => pending.resolve(grid({ rulesRevision: 'rbac-b', rows: [resourceRow('services')] })));
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
    expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Updating permissions' })).toBeNull();
    // The host reads the review again for the Refresh and tells the rules the window was read from, now followed.
    rules('rbac-b');
    view.rerender(subject());
    expect(screen.queryByText(snapshot)).toBeNull();
    fireEvent.click(openNamespaces().getByRole('option', { name: 'All namespaces' }));
    expect(request().input).not.toHaveProperty('refresh');
    await act(async () => {});
    expect(screen.getByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
    expect(call).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('filters URL evidence by state and bound role, but not API group, in cluster scope only', async () => {
  const url = clusterURL('/healthz');
  const cluster = { ...clusterScope, urlCount: 1 };
  const clusterRow = clusterResource('pods');
  call.mockImplementation(async ({ request }) => {
    const { scope, domain } = runtime.valueToJSON(request.input!) as { scope: string; domain?: string };
    if (scope !== 'cluster') return grid();
    return domain === 'urls' ? grid({ ...cluster, urlColumns: ['get'], urlRows: [url] }) : grid({ ...cluster, rows: [clusterRow] });
  });
  render(subject());
  await screen.findByRole('rowheader', { name: 'pods' });
  const clusterToggle = screen.getByRole('button', { name: 'Cluster' });
  fireEvent.click(clusterToggle);
  expect(clusterToggle).toHaveAttribute('aria-pressed', 'true');
  const table = await screen.findByRole('table', { name: /Non-resource URL grants/u });
  expect(within(table).getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
  const grant = within(table).getByRole('button', { name: 'get /healthz: granted' });
  act(() => grant.focus());
  const details = await screen.findByRole('dialog', { name: 'Grant evidence' });
  const clusterGroup = within(details).getByRole('rowheader', { name: 'Cluster scope' }).closest('tbody')!;
  expect(within(clusterGroup).getByRole('rowheader', { name: 'inspect' })).toBeInTheDocument();
  expect(within(clusterGroup).getByRole('cell', { name: 'all-inspectors' })).toBeInTheDocument();
  expect(clusterGroup).not.toHaveTextContent(/resource names/iu);
  expect(request().input).toMatchObject({ scope: 'cluster', domain: 'urls' });
  fireEvent.keyDown(grant, { key: 'Escape' });
  for (const [name, option] of [['API groups', '(core)'], ['Permission states', 'With grants'], ['Bound roles', 'ClusterRole inspect']] as const) {
    const { list, search } = openFilter(name);
    const reads = call.mock.calls.length;
    await act(async () => { fireEvent.click(list.getByRole('option', { name: option })); });
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
    expect(call).toHaveBeenCalledTimes(reads + (name === 'API groups' ? 1 : 2));
  }
  await screen.findByRole('rowheader', { name: '/healthz' });
  expect(request().input).toMatchObject({ scope: 'cluster', domain: 'urls', filters: ['granted'], sources: [global.roleID] });
  expect(request().input).not.toHaveProperty('groups');
  fireEvent.click(clusterToggle);
  expect(clusterToggle).toHaveAttribute('aria-pressed', 'false');
  expect(request().input).toMatchObject({ scope: 'namespace', namespace: 'shop', filters: ['granted'] });
  expect(request().input).not.toHaveProperty('sources');
  expect(request().input).not.toHaveProperty('groups');
  expect(screen.queryByRole('table', { name: /Non-resource URL grants/u })).toBeNull();
  expect(await screen.findByRole('rowheader', { name: 'pods' })).toBeInTheDocument();
});
