import { Matrix, VisualSourceProvider, type VisualSource } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { Permissions } from './Permissions';

vi.mock('@omniviewdev/runtime/ui/v1', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn() }));
const call = vi.mocked(runtime.callAction);
function subject(version: string) {
  const record = hostRecord({ metadata: { name: 'reader', namespace: 'test' } }, 'role-1', 'k8s:rbac.authorization.k8s.io/roles');
  record.record.sourceRevision = version;
  record.record.reference.incarnation = 'uid';
  const target = { targetId: record.targetId, catalogRevision: 'epoch', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  return <Permissions pluginID="kubernetes" target={target} record={record} />;
}
const rule = { id: 'a', group: '', resource: 'pods/log', resourceNames: ['example'], nonResourceURL: '', verbs: ['get'] };
const data = (resourceVersion: string, rows = [rule], columns = ['get', 'delete'], urlRows: typeof rows = [], urlColumns: string[] = []) => runtime.jsonToValue({ resourceVersion, rows, columns, urlRows, urlColumns });
afterEach(cleanup);
beforeEach(() => { call.mockReset(); });

it('keeps name-limited subresource grants separate from wildcard URL grants', async () => {
  call.mockResolvedValue(data('1', [rule], ['get', 'delete'], [{ ...rule, id: 'b', resource: '', resourceNames: [], nonResourceURL: '/healthz/*', verbs: ['*'] }], ['get', 'post']));
  const override = { icon: 'rocket', mode: 'mask' } as const;
  const source: VisualSource = { get: key => key === runtime.typeVisualKey('kubernetes', 'k8s:/pods') ? override : undefined, subscribe: () => () => undefined };
  render(<VisualSourceProvider source={source}>{subject('1')}</VisualSourceProvider>);
  const table = await screen.findByRole('table', { name: 'Declared permissions by rule target' });
  const restricted = within(table).getByRole('row', { name: /pods\/log.*example/u });
  expect(within(restricted).getByRole('rowheader').querySelector('svg')?.getAttribute('data-ov-glyph')).toBe('rocket');
  expect(within(restricted).getAllByRole('img', { name: 'Granted by this rule target' })).toHaveLength(1);
  expect(within(restricted).getByLabelText(/delete: none/u)).toBeTruthy();
  const urls = screen.getByRole('table', { name: 'Declared permissions by URL' });
  expect(within(table).queryByRole('columnheader', { name: 'post' })).toBeNull();
  const url = within(urls).getByRole('row', { name: /healthz/u });
  expect(within(url).getAllByRole('img', { name: 'Granted by wildcard verb' })).toHaveLength(2);
  expect(within(restricted).getByText('example')).toBeTruthy();
});

it('keeps disjoint verb grants attached to their inline name lists', async () => {
  call.mockResolvedValue(data('1', [
    { ...rule, resourceNames: ['alpha', 'beta'], verbs: ['get'] },
    { ...rule, id: 'b', resourceNames: ['gamma'], verbs: ['delete'] },
  ]));
  render(subject('1'));
  const table = await screen.findByRole('table');
  const first = within(table).getByRole('row', { name: /alpha/u });
  const second = within(table).getByRole('row', { name: /gamma/u });
  expect(within(first).getByLabelText(/delete: none/u)).toBeTruthy();
  expect(within(second).getByLabelText(/get: none/u)).toBeTruthy();
  expect(within(first).queryByText('beta')).toBeNull();
  fireEvent.click(within(first).getByRole('button'));
  expect(within(first).getByText('beta')).toBeTruthy();
  expect(within(second).queryByText('beta')).toBeNull();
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

it('does not display grants in an older host that would discard their qualifiers', () => {
  const saved = Object.getOwnPropertyDescriptor(Matrix, 'supportsRowQualifiers')!;
  Reflect.deleteProperty(Matrix, 'supportsRowQualifiers');
  try {
    render(subject('1'));
    expect(screen.getByText('Update Omniview to view permissions')).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(Matrix, 'supportsRowQualifiers', saved);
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
  const rows = Array.from({ length: 33 }, (_, i) => ({ ...rule, id: String(i), resource: `resource-${i}`, resourceNames: [], verbs: ['v16'] }));
  call.mockResolvedValue(data('1', rows, columns));
  render(subject('1'));
  const table = await screen.findByRole('table');
  expect(within(table).getAllByRole('cell')).toHaveLength(512);
  fireEvent.click(screen.getByRole('button', { name: 'Next targets' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next verbs' }));
  expect(within(table).getAllByRole('cell')).toHaveLength(1);
  expect(within(table).getByRole('row', { name: /resource-32/u })).toBeTruthy();
  expect(within(table).getByRole('img', { name: 'Granted by this rule target' })).toBeTruthy();
});
