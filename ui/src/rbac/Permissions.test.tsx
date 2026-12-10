import { Matrix, VisualSourceProvider, type VisualSource } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { Permissions } from './Permissions';
import type { PermissionGrid, PermissionRow } from './read';

vi.mock('@omniviewdev/runtime/ui/v1', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn(), useConnectionMetadata: vi.fn() }));
const call = vi.mocked(runtime.callAction);
function subject(version: string) {
  const record = hostRecord({ metadata: { name: 'reader', namespace: 'test' } }, 'role-1', 'k8s:rbac.authorization.k8s.io/roles');
  record.record.sourceRevision = version;
  record.record.reference.incarnation = 'uid';
  const target = { targetId: record.targetId, catalogRevision: 'epoch', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  return <Permissions pluginID="kubernetes" target={target} record={record} />;
}
const rule: PermissionRow = { id: 'pods-log', group: '', resource: 'pods/log', nonResourceURL: '', cells: { get: ['example'], watch: null }, operations: { get: 'served', watch: 'served', delete: 'served' } };
const data = (resourceVersion: string, rows: readonly PermissionRow[] = [rule], columns = ['get', 'watch', 'delete'], urlRows: readonly PermissionRow[] = [], urlColumns: string[] = [], discovery: Partial<Pick<PermissionGrid, 'catalogRevision' | 'discoveryIncomplete' | 'nextCursor'>> = {}) =>
  runtime.jsonToValue({ resourceVersion, catalogRevision: 'inventory-a', discoveryIncomplete: false, nextCursor: '', rows, columns, urlRows, urlColumns, ...discovery });
const metadata = vi.mocked(runtime.useConnectionMetadata);
const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
function observation(value: string, overrides: { revision?: string; active?: boolean; connectionID?: string; transportAvailable?: boolean; stale?: boolean } = {}) {
  const { revision = '1', active = true, connectionID = 'kind-test', transportAvailable = true, stale = false } = overrides;
  metadata.mockReturnValue({ supported: true, transportAvailable, isLoading: false, refresh, snapshot: { connectionID, generation: 'g', revision, active, refreshing: false, entries: {
    'kubernetes.discovery.inventory_revision': { state: stale ? 'stale' : 'current', observedAt: '2026-11-25T11:56:00Z', value },
  } } });
}
beforeEach(() => {
  call.mockReset();
  metadata.mockReturnValue({ supported: undefined, transportAvailable: true, isLoading: true, refresh });
});

it('groups resources once by API group, keeps their catalog glyphs and separates URL verbs', async () => {
  const resources = [
    { ...rule, id: 'pods', resource: 'pods' },
    rule,
    { ...rule, id: 'all-apps', group: 'apps', resource: '*', cells: { watch: null } },
    { ...rule, id: 'deployments', group: 'apps', resource: 'deployments' },
    { ...rule, id: 'replicasets', group: 'apps', resource: 'replicasets' },
    { ...rule, id: 'literal-core', group: 'core', resource: 'widgets' },
  ];
  const url = { id: 'health', group: '', resource: '', nonResourceURL: '/healthz/*', cells: { get: null, post: null, '*': null }, operations: {} };
  call.mockResolvedValue(data('1', resources, ['get', 'watch', 'delete'], [url], ['get', 'post', '*']));
  const override = { icon: 'rocket', mode: 'mask' } as const;
  const source: VisualSource = { get: key => key === runtime.typeVisualKey('kubernetes', 'k8s:/pods') ? override : undefined, subscribe: () => () => undefined };
  render(<VisualSourceProvider source={source}>{subject('1')}</VisualSourceProvider>);
  await screen.findByRole('rowheader', { name: 'pods/log' });
  const table = screen.getByRole('table', { name: 'Declared permissions by rule target' });
  expect(within(table).getAllByRole('rowheader', { name: '(core)' })).toHaveLength(1);
  expect(within(table).getAllByRole('rowheader', { name: 'core' })).toHaveLength(1);
  expect(within(table).getAllByRole('rowheader', { name: 'apps' })).toHaveLength(1);
  expect(within(table).getByRole('rowheader', { name: '*' })).toBeTruthy();
  expect(screen.queryByText('Resource permissions')).toBeNull();
  const subresource = within(table).getByRole('rowheader', { name: 'pods/log' });
  expect(subresource.querySelector('svg')?.getAttribute('data-ov-glyph')).toBe('rocket');
  const urls = screen.getByRole('table', { name: 'Declared permissions by URL' });
  expect(within(table).queryByRole('columnheader', { name: 'post' })).toBeNull();
  expect(within(urls).getByRole('columnheader', { name: '*' })).toBeTruthy();
  expect(within(urls).getByRole('rowheader', { name: '/healthz/*' })).toBeTruthy();
  expect(within(urls).getAllByRole('img', { name: 'Granted by these rules' })).toHaveLength(3);
  expect(within(urls).queryByRole('button')).toBeNull();
});

it('reveals only the exact names of the focused or hovered verb, leaving full and missing grants distinct', async () => {
  call.mockResolvedValue(data('1', [{ ...rule, cells: { get: ['alpha', 'beta'], update: ['gamma'], watch: null } }], ['get', 'update', 'watch', 'delete']));
  render(subject('1'));
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  const get = within(row).getByRole('button', { name: 'get pods/log: limited to 2 names' });
  const update = within(row).getByRole('button', { name: 'update pods/log: limited to 1 name' });
  expect(get).toHaveTextContent('2');
  expect(get.querySelector('svg')).toHaveAttribute('data-ov-glyph', 'key-round');
  expect(update).toHaveTextContent('1');
  expect(within(row).getAllByRole('img', { name: 'Granted by these rules' })).toHaveLength(1);
  expect(within(row).getByLabelText(/delete: none$/u)).toBeTruthy();
  expect(row).not.toHaveTextContent('alpha');
  expect(screen.queryByRole('dialog')).toBeNull();

  act(() => get.focus());
  const getNames = await screen.findByRole('dialog', { name: 'Resource names' });
  expect(getNames).toHaveTextContent('alpha');
  expect(getNames).toHaveTextContent('beta');
  expect(getNames).not.toHaveTextContent('gamma');
  fireEvent.keyDown(get, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.pointerEnter(update, { pointerType: 'mouse' });
  const updateNames = await screen.findByRole('dialog', { name: 'Resource names' });
  expect(updateNames).toHaveTextContent('gamma');
  expect(updateNames).not.toHaveTextContent('alpha');
  expect(updateNames).not.toHaveTextContent('beta');
});

it('qualifies a name-limited wildcard create as subresources only, without changing the concrete subresource grant', async () => {
  const wildcard = { ...rule, id: 'any', resource: '*', cells: { create: ['api', 'worker'] }, operations: {} };
  const exec = { ...rule, id: 'exec', resource: 'pods/exec', cells: { create: ['api'] }, operations: { create: 'served' } } satisfies PermissionRow;
  call.mockResolvedValue(data('1', [wildcard, exec], ['create']));
  render(subject('1'));
  const limited = await screen.findByRole('button', { name: 'create *: subresources only; limited to 2 parent resource names' });
  act(() => limited.focus());
  const details = await screen.findByRole('dialog', { name: 'Subresource create only: parent resource names' });
  expect(details).toHaveTextContent('api');
  expect(details).toHaveTextContent('worker');
  expect(screen.getByRole('button', { name: 'create pods/exec: limited to 1 name' })).toBeInTheDocument();
});

it('renders own verb keys only, including a grant whose name is a JavaScript prototype key', async () => {
  call.mockResolvedValue(data('1', [{ ...rule, cells: { ['__proto__']: null }, operations: { constructor: 'served', toString: 'not-served' } }], ['__proto__', 'constructor', 'toString']));
  render(subject('1'));
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  expect(within(row).getAllByRole('img', { name: 'Granted by these rules' })).toHaveLength(1);
  expect(within(row).getByLabelText(/constructor: none$/u)).toBeTruthy();
  expect(within(row).getByRole('cell', { name: 'pods/log, toString: not applicable' })).toBeInTheDocument();
  expect(within(row).queryByRole('button')).toBeNull();
});

it('rejects an empty name limit rather than presenting it as unrestricted access', async () => {
  call.mockResolvedValue(data('1', [{ ...rule, cells: { get: [] } }]));
  render(subject('1'));
  await screen.findByText('Rules unavailable');
  expect(screen.queryByRole('rowheader', { name: 'pods/log' })).toBeNull();
});

it.each([
  ['FORBIDDEN', 403, 'Permission to read rules denied'],
  ['RESOURCE_LIMIT', 429, 'Permission grid exceeds the result limit'],
  ['UNAUTHORIZED', 401, 'Sign in to this connection'],
  ['NOT_FOUND', 404, 'Resource no longer found'],
  ['CONFLICT', 409, 'Rules changed'],
] as const)('never retries unchanged evidence on %s', async (code, status, title) => {
  call.mockRejectedValue(Object.assign(new Error(title), { code, status, type: 'omniview:resource/error', title, detail: title }));
  render(subject('1'));
  await screen.findByText(title);
  expect(screen.queryByRole('button', {name: 'Retry'})).toBeNull();
  expect(screen.queryByText('No rules')).toBeNull();
});

it('does not imply that unsupported API operations are grantable in an older host', () => {
  const saved = Object.getOwnPropertyDescriptor(Matrix, 'notApplicable')!;
  Reflect.deleteProperty(Matrix, 'notApplicable');
  try {
    render(subject('1'));
    expect(screen.getByText('Update Omniview to view permissions')).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(Matrix, 'notApplicable', saved);
  }
});

it('cancels the previous revision and never paints its late grant', async () => {
  const { promise, resolve: finish } = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(promise).mockResolvedValueOnce(data('2', [], []));
  const view = render(subject('1'));
  const signal = call.mock.calls[0]?.[0].signal;
  view.rerender(subject('2'));
  expect(signal?.aborted).toBe(true);
  await screen.findByText('No rules');
  await act(async () => { finish(data('1')); });
  expect(screen.queryByRole('rowheader', { name: 'pods/log' })).toBeNull();
});

it('rejects stale data and retries without reporting an empty role', async () => {
  call.mockResolvedValueOnce(data('old')).mockResolvedValueOnce(data('1'));
  render(subject('1'));
  await screen.findByText('Rules unavailable');
  expect(screen.queryByText('No rules')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('rowheader', { name: 'pods/log' });
});

it('keeps the last row and verb reachable without mounting the full matrix', async () => {
  const columns = Array.from({ length: 17 }, (_, i) => `v${i}`);
  const rows = Array.from({ length: 33 }, (_, i) => ({ ...rule, id: String(i), resource: `resource-${i}`, cells: { v16: null } }));
  call.mockResolvedValue(data('1', rows, columns));
  render(subject('1'));
  await screen.findByRole('rowheader', { name: 'resource-0' });
  const table = screen.getByRole('table');
  expect(within(table).getAllByRole('cell')).toHaveLength(512);
  fireEvent.click(screen.getByRole('button', { name: 'Next targets' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next verbs' }));
  expect(within(table).getAllByRole('cell')).toHaveLength(1);
  expect(within(table).getByRole('row', { name: /resource-32/u })).toBeTruthy();
  expect(within(table).getByRole('img', { name: 'Granted by these rules' })).toBeTruthy();
});

it('switches an empty Role to discovered targets in the corner using the keyboard, with separate evidence for grants and operations', async () => {
  const target = { ...rule, cells: { get: ['named'], watch: null }, operations: { get: 'served', watch: 'not-served', update: 'served', delete: 'not-served' } } satisfies PermissionRow;
  call.mockResolvedValueOnce(data('1', [], [])).mockResolvedValueOnce(data('1', [target], ['get', 'watch', 'update', 'delete', 'bind'], [], [], { discoveryIncomplete: true }));
  render(subject('1'));
  await screen.findByText('No rules');
  const corner = screen.getByRole('radiogroup', { name: 'Permission targets' });
  expect(corner.closest('th')).not.toBeNull();
  const declared = within(corner).getByRole('radio', { name: 'Declared', checked: true });
  declared.focus();
  fireEvent.keyDown(declared, { key: 'ArrowRight' });
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  expect(screen.getByRole('radio', { name: 'Discovered', checked: true })).toHaveFocus();
  expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32 }));
  expect(within(row).getByRole('button', { name: 'get pods/log: limited to 1 name' })).toBeInTheDocument();
  expect(within(row).getByRole('img', { name: 'Granted by these rules; the API does not advertise this operation' })).toBeInTheDocument();
  expect(within(row).getByLabelText('pods/log, update: none')).toBeInTheDocument();
  expect(within(row).getByRole('cell', { name: 'pods/log, delete: not applicable' })).toBeInTheDocument();
  expect(within(row).getByRole('img', { name: 'No grant from these rules; applicability unknown' })).toHaveTextContent('?');
  expect(screen.getByRole('status')).toHaveTextContent('API discovery is incomplete');
});

it('does not refetch for metadata traffic, but cancels a stale cursor and refreshes the mounted discovered view for a different current inventory', async () => {
  const { resolve, promise } = Promise.withResolvers<runtime.Value>();
  const page = (name: string, revision: string, nextCursor = '') => data('1', [{ ...rule, id: name, resource: name }], ['get'], [], [], { catalogRevision: revision, nextCursor });
  call.mockResolvedValueOnce(data('1')).mockResolvedValueOnce(page('before', 'inventory-a', 'next-a')).mockReturnValueOnce(promise).mockResolvedValueOnce(page('after', 'inventory-b'));
  const view = render(subject('1'));
  await screen.findByRole('rowheader', { name: 'pods/log' });
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  await screen.findByRole('rowheader', { name: 'before' });
  observation('inventory-a');
  view.rerender(subject('1'));
  fireEvent.click(screen.getByRole('button', { name: 'Next targets' }));
  const inFlight = call.mock.lastCall![0];
  expect(inFlight.request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32, cursor: 'next-a' }));
  for (const overrides of [{ revision: '2' }, { active: false }, { transportAvailable: false }, { stale: true }, { connectionID: 'other' }]) {
    observation(overrides.revision ? 'inventory-a' : 'inventory-b', overrides);
    view.rerender(subject('1'));
    expect(call).toHaveBeenCalledTimes(3);
    expect(inFlight.signal?.aborted).toBe(false);
  }
  const selected = screen.getByRole('radio', { name: 'Discovered', checked: true });
  selected.focus();
  observation('inventory-b');
  view.rerender(subject('1'));
  await screen.findByRole('rowheader', { name: 'after' });
  expect(selected).toHaveFocus();
  expect(inFlight.signal?.aborted).toBe(true);
  expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32 }));
  await act(async () => { resolve(page('late', 'inventory-a')); });
  expect(screen.queryByRole('rowheader', { name: 'late' })).toBeNull();
  expect(call).toHaveBeenCalledTimes(4);
});

it.each(['revision mismatch', 'RESET_REQUIRED'])('restarts discovery without reusing the stale cursor on %s', async cause => {
  call.mockResolvedValueOnce(data('1', [], [])).mockResolvedValueOnce(data('1', [rule], ['get'], [], [], { nextCursor: 'old-cursor' }));
  if (cause === 'RESET_REQUIRED') {
    call.mockRejectedValueOnce(Object.assign(new Error('Catalog changed'), { type: 'omniview:resource/error', status: 409, code: 'RESET_REQUIRED', title: 'Catalog changed', detail: 'Start over.' }));
  } else {
    call.mockResolvedValueOnce(data('1', [{ ...rule, resource: 'mismatched' }], ['get'], [], [], { catalogRevision: 'inventory-b' }));
  }
  call.mockResolvedValueOnce(data('1', [{ ...rule, resource: 'first' }], ['get'], [], [], { catalogRevision: 'inventory-b' }));
  render(subject('1'));
  await screen.findByText('No rules');
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Next targets' }));
  await screen.findByText('API discovery changed');
  expect(screen.queryByRole('rowheader', { name: 'mismatched' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start at first page' }));
  await screen.findByRole('rowheader', { name: 'first' });
  expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32 }));
});

it('drops an old in-flight inventory when the first current fact arrives, without retrying unrelated metadata changes', async () => {
  const initial = Promise.withResolvers<runtime.Value>();
  const updated = Promise.withResolvers<runtime.Value>();
  call.mockReturnValueOnce(initial.promise).mockReturnValueOnce(updated.promise);
  const view = render(subject('1'));
  observation('inventory-b');
  view.rerender(subject('1'));
  expect(call).toHaveBeenCalledTimes(1);
  await act(async () => { initial.resolve(data('1', [{ ...rule, resource: 'old' }])); });
  expect(call).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('rowheader', { name: 'old' })).toBeNull();
  observation('inventory-b', { revision: '9' });
  view.rerender(subject('1'));
  await act(async () => { updated.resolve(data('1', [rule], ['get'], [], [], { catalogRevision: 'inventory-b' })); });
  expect(screen.getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(2);
});

it('never paints wildcard grants as usable operations on a get-only discovered subresource', async () => {
  const wildcard: PermissionRow = { id: 'wild', group: '*', resource: '*', nonResourceURL: '', cells: { '*': null }, operations: {} };
  const log = { ...rule, cells: { get: null, watch: null, update: null }, operations: { get: 'served', watch: 'not-served', update: 'not-served' } } satisfies PermissionRow;
  call.mockResolvedValueOnce(data('1', [wildcard], ['*'])).mockResolvedValueOnce(data('1', [log], ['get', 'watch', 'update']));
  render(subject('1'));
  await screen.findByRole('columnheader', { name: '*' });
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  const usable = within(row).getByRole('img', { name: 'Granted by these rules' });
  expect(usable.querySelector('svg')).toHaveAttribute('data-ov-glyph', 'check');
  const unavailable = within(row).getAllByRole('img', { name: 'Granted by these rules; the API does not advertise this operation' });
  expect(unavailable).toHaveLength(2);
  for (const mark of unavailable) {
    expect(mark).toHaveAttribute('data-ov-tone', 'muted');
    expect(mark.querySelector('svg')).toHaveAttribute('data-ov-glyph', 'circle-minus');
  }
});
