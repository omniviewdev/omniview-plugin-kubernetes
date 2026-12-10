import { Matrix, VisualSourceProvider, type VisualSource } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { Permissions } from './Permissions';
import type { PermissionRow } from './read';

vi.mock('@omniviewdev/runtime/ui/v1', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn() }));
const call = vi.mocked(runtime.callAction);
function subject(version: string) {
  const record = hostRecord({ metadata: { name: 'reader', namespace: 'test' } }, 'role-1', 'k8s:rbac.authorization.k8s.io/roles');
  record.record.sourceRevision = version;
  record.record.reference.incarnation = 'uid';
  const target = { targetId: record.targetId, catalogRevision: 'epoch', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  return <Permissions pluginID="kubernetes" target={target} record={record} />;
}
const rule: PermissionRow = { id: 'pods-log', group: '', resource: 'pods/log', nonResourceURL: '', cells: { get: ['example'], watch: null } };
const data = (resourceVersion: string, rows: readonly PermissionRow[] = [rule], columns = ['get', 'watch', 'delete'], urlRows: readonly PermissionRow[] = [], urlColumns: string[] = []) => runtime.jsonToValue({ resourceVersion, rows, columns, urlRows, urlColumns });
beforeEach(() => { call.mockReset(); });

it('groups resources once by API group, keeps their catalog glyphs and separates URL verbs', async () => {
  const resources = [
    { ...rule, id: 'pods', resource: 'pods' },
    rule,
    { ...rule, id: 'all-apps', group: 'apps', resource: '*', cells: { watch: null } },
    { ...rule, id: 'deployments', group: 'apps', resource: 'deployments' },
    { ...rule, id: 'replicasets', group: 'apps', resource: 'replicasets' },
  ];
  const url = { id: 'health', group: '', resource: '', nonResourceURL: '/healthz/*', cells: { get: null, post: null, '*': null } };
  call.mockResolvedValue(data('1', resources, ['get', 'watch', 'delete'], [url], ['get', 'post', '*']));
  const override = { icon: 'rocket', mode: 'mask' } as const;
  const source: VisualSource = { get: key => key === runtime.typeVisualKey('kubernetes', 'k8s:/pods') ? override : undefined, subscribe: () => () => undefined };
  render(<VisualSourceProvider source={source}>{subject('1')}</VisualSourceProvider>);
  const table = await screen.findByRole('table', { name: 'Declared permissions by rule target' });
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
  expect(within(urls).getAllByRole('img', { name: 'Granted for this target' })).toHaveLength(3);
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
  expect(within(row).getAllByRole('img', { name: 'Granted for this target' })).toHaveLength(1);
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

it('renders own verb keys only, including a grant whose name is a JavaScript prototype key', async () => {
  call.mockResolvedValue(data('1', [{ ...rule, cells: { ['__proto__']: null } }], ['__proto__', 'constructor', 'toString']));
  render(subject('1'));
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  expect(within(row).getAllByRole('img', { name: 'Granted for this target' })).toHaveLength(1);
  expect(within(row).getByLabelText(/constructor: none$/u)).toBeTruthy();
  expect(within(row).getByLabelText(/toString: none$/u)).toBeTruthy();
  expect(within(row).queryByRole('button')).toBeNull();
});

it('rejects an empty name limit rather than presenting it as unrestricted access', async () => {
  call.mockResolvedValue(data('1', [{ ...rule, cells: { get: [] } }]));
  render(subject('1'));
  await screen.findByText('Rules unavailable');
  expect(screen.queryByRole('table')).toBeNull();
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

it('does not display grants in an older host that lacks cell details', () => {
  const saved = Object.getOwnPropertyDescriptor(Matrix, 'supportsCellDetails')!;
  Reflect.deleteProperty(Matrix, 'supportsCellDetails');
  try {
    render(subject('1'));
    expect(screen.getByText('Update Omniview to view permissions')).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(Matrix, 'supportsCellDetails', saved);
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
  expect(screen.queryByRole('table')).toBeNull();
});

it('rejects stale data and retries without reporting an empty role', async () => {
  call.mockResolvedValueOnce(data('old')).mockResolvedValueOnce(data('1'));
  render(subject('1'));
  await screen.findByText('Rules unavailable');
  expect(screen.queryByText('No rules')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('table');
});

it('keeps the last row and verb reachable without mounting the full matrix', async () => {
  const columns = Array.from({ length: 17 }, (_, i) => `v${i}`);
  const rows = Array.from({ length: 33 }, (_, i) => ({ ...rule, id: String(i), resource: `resource-${i}`, cells: { v16: null } }));
  call.mockResolvedValue(data('1', rows, columns));
  render(subject('1'));
  const table = await screen.findByRole('table');
  expect(within(table).getAllByRole('cell')).toHaveLength(512);
  fireEvent.click(screen.getByRole('button', { name: 'Next targets' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next verbs' }));
  expect(within(table).getAllByRole('cell')).toHaveLength(1);
  expect(within(table).getByRole('row', { name: /resource-32/u })).toBeTruthy();
  expect(within(table).getByRole('img', { name: 'Granted for this target' })).toBeTruthy();
});
