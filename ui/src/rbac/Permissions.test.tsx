import { Matrix, PENDING_DELAY_MS, VisualSourceProvider, type VisualSource } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { Permissions } from './Permissions';
import type { PermissionGrid, PermissionRow } from './read';

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof runtime>(), callAction: vi.fn(), useConnectionMetadata: vi.fn() }));
const call = vi.mocked(runtime.callAction);
function subject(version: string, kind: 'Role' | 'ClusterRole' = 'Role') {
  const roles = kind === 'Role';
  const record = hostRecord({ metadata: { name: 'reader', ...(roles && { namespace: 'test' }) } }, 'role-1', `k8s:rbac.authorization.k8s.io/${roles ? 'roles' : 'clusterroles'}`);
  if (!roles) record.record.reference.address.scope = [];
  record.record.sourceRevision = version;
  record.record.reference.incarnation = 'uid';
  const target = { targetId: record.targetId, catalogRevision: 'epoch', authority: { continuity: 'stable', limitations: [] }, target: { ...record.record.reference.address, route: record.route, scope: [], representation: record.record.representation.id } };
  return <Permissions pluginID="kubernetes" target={target} record={record} />;
}
const rule: PermissionRow = { id: 'pods-log', group: '', resource: 'pods/log', nonResourceURL: '', cells: { get: ['example'], watch: null }, operations: { get: 'served', watch: 'served', delete: 'served' } };
const resourceRow = (name: string): PermissionRow => ({ ...rule, id: name, resource: name });
const urlRow = (path: string): PermissionRow => ({ id: path, group: '', resource: '', nonResourceURL: path, cells: { get: null }, operations: {} });
const data = (resourceVersion: string, rows: readonly PermissionRow[] = [rule], columns = ['get', 'watch', 'delete'], urlRows: readonly PermissionRow[] = [], urlColumns: string[] = [], discovery: Partial<Pick<PermissionGrid, 'catalogRevision' | 'discoveryIncomplete' | 'nextCursor' | 'urlCount' | 'groups'>> = {}) =>
  runtime.jsonToValue({ resourceVersion, catalogRevision: 'inventory-a', discoveryIncomplete: false, nextCursor: '', groups: [...new Set(rows.map(row => row.group))], urlCount: urlRows.length, rows, columns, urlRows, urlColumns, ...discovery });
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
  const table = screen.getByRole('table', { name: /^Declared permissions by rule target/u });
  expect(within(table).getAllByRole('rowheader', { name: '(core)' })).toHaveLength(1);
  expect(within(table).getAllByRole('rowheader', { name: 'core' })).toHaveLength(1);
  expect(within(table).getAllByRole('rowheader', { name: 'apps' })).toHaveLength(1);
  expect(within(table).getByRole('rowheader', { name: '*' })).toBeTruthy();
  expect(screen.queryByText('Resource permissions')).toBeNull();
  const subresource = within(table).getByRole('rowheader', { name: 'pods/log' });
  expect(subresource.querySelector('svg')?.getAttribute('data-ov-glyph')).toBe('rocket');
  const urls = await screen.findByRole('table', { name: /^Declared permissions by URL/u });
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
  call.mockResolvedValue(data('1', [{ ...rule, cells: { ['__proto__']: null }, operations: { constructor: 'served', toString: 'not-served' } as const }], ['__proto__', 'constructor', 'toString']));
  render(subject('1'));
  const row = await screen.findByRole('row', { name: /pods\/log/u });
  expect(within(row).getAllByRole('img', { name: 'Granted by these rules' })).toHaveLength(1);
  expect(within(row).getByLabelText(/constructor: none$/u)).toBeTruthy();
  expect(within(row).getByRole('cell', { name: 'pods/log, toString: not applicable' })).toBeInTheDocument();
  expect(within(row).queryByRole('button', { name: /constructor|toString|__proto__/u })).toBeNull();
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
  expect(call).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('No rules')).toBeNull();
});

it.each(['notApplicable', 'supportsViewport', 'supportsActivity', 'supportsFillViewport'] as const)('requires an older host to update rather than misrepresent grants, windowing or pending state without %s', flag => {
  const saved = Object.getOwnPropertyDescriptor(Matrix, flag)!;
  Reflect.deleteProperty(Matrix, flag);
  try {
    render(subject('1'));
    expect(screen.getByText('Update Omniview to view permissions')).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(Matrix, flag, saved);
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

function sizedViewport() {
  // A browser measures the viewport; jsdom gives the scroll region zero layout height.
  return vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return this.getAttribute('role') === 'region' ? 144 : 0; });
}

function observeRows(container: HTMLElement, names: readonly string[]) {
  const frames = new Set<string>();
  const dom = within(container);
  const sample = () => { frames.add(names.filter(name => dom.queryByRole('rowheader', { name })).join(' ')); };
  // Sample what can reach the screen after DOM mutations, not React's render count.
  const observer = new MutationObserver(sample);
  observer.observe(container, { subtree: true, childList: true, characterData: true, attributes: true });
  sample();
  return { frames, stop: () => observer.disconnect() };
}

it('reaches the last resource and verb by scrolling a bounded window, without replacing the table or requiring a paging command', async () => {
  const size = sizedViewport();
  try {
    const columns = Array.from({ length: 17 }, (_, i) => `v${i}`);
    const rows = Array.from({ length: 33 }, (_, i) => ({ ...rule, id: String(i), resource: `resource-${i}`, cells: { v16: null } }));
    call.mockResolvedValueOnce(data('1', rows.slice(0, 32), columns, [], [], { nextCursor: 'remaining' })).mockResolvedValueOnce(data('1', rows.slice(32), columns));
    render(subject('1'));
    await screen.findByRole('rowheader', { name: 'resource-0' });
    const table = screen.getByRole('table');
    const viewport = screen.getByRole('region', { name: /^Declared permissions by rule target/u });
    expect(within(table).getByRole('columnheader', { name: 'v16' })).toBeInTheDocument();
    expect(call).toHaveBeenCalledTimes(1);
    viewport.focus();
    fireEvent.scroll(viewport, { target: { scrollTop: 26 * 24 } });
    const row = await within(table).findByRole('row', { name: /resource-32/u });
    expect(within(row).getByRole('img', { name: 'Granted by these rules' })).toBeInTheDocument();
    expect(within(table).queryByRole('rowheader', { name: 'resource-0' })).toBeNull();
    expect(viewport).toHaveFocus();
    expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, cursor: 'remaining' }));
    expect(screen.queryByRole('button', { name: /next|previous/iu })).toBeNull();
  } finally { size.mockRestore(); }
});

it('switches an empty Role to discovered targets from the shared toolbar using the keyboard, with separate evidence for grants and operations', async () => {
  const target = { ...rule, cells: { get: ['named'], watch: null }, operations: { get: 'served', watch: 'not-served', update: 'served', delete: 'not-served' } } satisfies PermissionRow;
  call.mockResolvedValueOnce(data('1', [], [])).mockResolvedValueOnce(data('1', [target], ['get', 'watch', 'update', 'delete', 'bind'], [], [], { discoveryIncomplete: true }));
  render(subject('1'));
  await screen.findByText('No rules');
  const toolbar = screen.getByRole('group', { name: 'Search and filter permissions' });
  expect(within(toolbar).getByRole('searchbox')).toBeInTheDocument();
  const declared = within(toolbar).getByRole('radio', { name: 'Declared', checked: true });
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

it.each([false, true])('changes projection without dropping or rereading URL grants (slow: %s)', async slow => {
  vi.useFakeTimers();
  try {
    const discovered = Promise.withResolvers<runtime.Value>();
    const url = urlRow('/healthz');
    call.mockResolvedValueOnce(data('1', [rule], ['get'], [], [], { urlCount: 1 }))
      .mockResolvedValueOnce(data('1', [], [], [url], ['get'])).mockReturnValueOnce(discovered.promise);
    const { container } = render(subject('1', 'ClusterRole'));
    await act(async () => {});
    const paints = observeRows(container, ['pods/log', 'services', '/healthz']);
    try {
      const mode = screen.getByRole('radio', { name: 'Discovered' });
      mode.focus();
      fireEvent.click(mode);
      const previous = screen.getByRole('region', { name: /Declared permissions by rule target/u });
      expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(PENDING_DELAY_MS - 1));
      expect(within(previous).getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Updating permissions' })).toBeNull();
      if (slow) {
        act(() => vi.advanceTimersByTime(1));
        expect(within(previous).getByRole('status', { name: 'Updating permissions' })).toBeInTheDocument();
        expect(within(previous).getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
      }
      await act(async () => discovered.resolve(data('1', [resourceRow('services')], ['get'], [], [], { urlCount: 1 })));
      act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
      const current = screen.getByRole('region', { name: /^Permissions by discovered resource/u });
      expect(within(current).getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
      expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Updating permissions' })).toBeNull();
      expect(mode).toHaveFocus();
      expect(paints.frames).toEqual(new Set(['pods/log /healthz', 'services /healthz']));
      expect(call).toHaveBeenCalledTimes(3);
    } finally { paints.stop(); }
  } finally { vi.useRealTimers(); }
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
  await screen.findByText('API discovery changed');
  expect(screen.queryByRole('rowheader', { name: 'mismatched' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh results' }));
  await screen.findByRole('rowheader', { name: 'first' });
  expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32 }));
});

// The plugin refuses the revision a host last read once its catalog has moved, and the host reads the catalog for the call after it. A group that stops
// answering moves it twice in a row at most: a first page is asked twice more, and no longer.
it.each([[2, 'the rules'], [3, 'the refusal']])('after %i catalog refusals in a row draws %s', async (refusals) => {
  const moved = () => Object.assign(new Error('Catalog changed'), { type: 'omniview:resource/error', status: 409, code: 'RESET_REQUIRED', title: 'Catalog changed', detail: 'Start over.' });
  for (let i = 0; i < refusals; i++) call.mockRejectedValueOnce(moved());
  call.mockResolvedValue(data('1', [{ ...rule, resource: 'kept' }], ['get']));
  render(subject('1'));
  if (refusals === 2) {
    await screen.findByRole('rowheader', { name: 'kept' });
    expect(screen.queryByText('API discovery changed')).toBeNull();
  } else {
    await screen.findByText('API discovery changed');
    expect(screen.queryByRole('rowheader', { name: 'kept' })).toBeNull();
  }
  expect(call).toHaveBeenCalledTimes(3);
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

it.each([false, true])('only paints a quiet table skeleton after the IDE delay (slow: %s) and retains search focus', async slow => {
  vi.useFakeTimers();
  try {
    const first = Promise.withResolvers<runtime.Value>();
    call.mockReturnValueOnce(first.promise);
    render(subject('1'));
    const search = screen.getByRole('searchbox');
    search.focus();
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS - 1));
    expect(screen.queryByRole('status', { name: /loading/iu })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    if (slow) {
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole('status', { name: /^Loading Declared permissions by rule target/u })).toBeInTheDocument();
      expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByRole('img', { name: /granted/iu })).toBeNull();
    }
    await act(async () => first.resolve(data('1')));
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
    expect(screen.getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: /loading/iu })).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(search).toHaveFocus();
    expect(call).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('queries every target, not just loaded rows; a superseded search cannot replace URL matches or move search focus', async () => {
  const first = Promise.withResolvers<runtime.Value>();
  const second = Promise.withResolvers<runtime.Value>();
  const url = { id: 'metrics', group: '', resource: '', nonResourceURL: '/metrics', cells: { get: null }, operations: {} };
  call.mockResolvedValueOnce(data('1')).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(data('1', [], [], [url], ['get'], { urlCount: 2, nextCursor: 'url-tail' }))
    .mockResolvedValueOnce(data('1', [], [], [{ ...url, id: 'metrics-extra', nonResourceURL: '/metrics/*' }], ['get'], { urlCount: 2 }));
  render(subject('1'));
  await screen.findByRole('rowheader', { name: 'pods/log' });
  const search = screen.getByRole('searchbox');
  search.focus();
  fireEvent.change(search, { target: { value: 'met' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  const superseded = call.mock.lastCall![0].signal;
  fireEvent.change(search, { target: { value: 'metrics' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(superseded?.aborted).toBe(true);
  expect(screen.getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
  await act(async () => second.resolve(data('1', [], [], [], [], { urlCount: 2 })));
  const urls = await screen.findByRole('table', { name: /^Declared permissions by URL/u });
  await within(urls).findByRole('rowheader', { name: '/metrics/*' });
  expect(within(urls).getByRole('rowheader', { name: '/metrics' })).toBeInTheDocument();
  expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, domain: 'urls', search: 'metrics', cursor: 'url-tail' }));
  await act(async () => first.resolve(data('1', [{ ...rule, resource: 'obsolete' }])));
  expect(screen.queryByRole('rowheader', { name: /obsolete|pods\/log/u })).toBeNull();
  expect(screen.getByText('No matching resource targets')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: /by rule target/u })).toBeNull();
  expect(screen.queryByText('No rules')).toBeNull();
  expect(search).toHaveFocus();
});

it.each(['Role', 'ClusterRole'] as const)('%s combines searchable group and state choices and clears them without changing projection', async kind => {
  const core = { ...rule, cells: { get: null }, operations: {} };
  const widgets = { ...core, id: 'widgets', group: 'core', resource: 'widgets' };
  const apps = { ...core, id: 'deployments', group: 'apps', resource: 'deployments' };
  const groups = ['', 'core', 'apps'];
  const initial = data('1', [core, widgets, apps], ['get'], [], [], { groups });
  const selected = data('1', [core, widgets], ['get'], [], [], { groups });
  const empty = data('1', [], [], [], [], { groups });
  const first = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(selected).mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(initial);
  render(subject('1', kind));
  await screen.findByRole('rowheader', { name: 'pods/log' });
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  await screen.findByRole('table', { name: /^Permissions by discovered resource/u });
  const groupTrigger = screen.getByRole('combobox', { name: 'API groups' });
  fireEvent.click(groupTrigger);
  const groupSearch = screen.getByRole('combobox', { name: 'Search API groups' });
  const groupList = within(screen.getByRole('listbox', { name: 'API groups' }));
  fireEvent.change(groupSearch, { target: { value: 'core' } });
  expect(groupList.queryByRole('option', { name: 'apps' })).toBeNull();
  fireEvent.click(groupList.getByRole('option', { name: '(core)' }));
  const superseded = call.mock.lastCall![0];
  expect(runtime.valueToJSON(superseded.request.input!)).toMatchObject({ groups: [''] });
  fireEvent.click(groupList.getByRole('option', { name: 'core' }));
  expect(superseded.signal?.aborted).toBe(true);
  expect(runtime.valueToJSON(call.mock.lastCall![0].request.input!)).toMatchObject({ groups: ['', 'core'] });
  expect(groupList.getByRole('option', { name: '(core)' })).toHaveAttribute('aria-selected', 'true');
  expect(groupList.getByRole('option', { name: 'core' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(groupSearch, { key: 'Escape' });
  expect(groupTrigger).toHaveFocus();
  await act(async () => first.resolve(data('1', [{ ...core, resource: 'obsolete' }])));
  expect(screen.queryByRole('rowheader', { name: 'obsolete' })).toBeNull();

  const stateTrigger = screen.getByRole('combobox', { name: 'Permission states' });
  fireEvent.click(stateTrigger);
  const stateList = within(screen.getByRole('listbox', { name: 'Permission states' }));
  fireEvent.click(stateList.getByRole('option', { name: 'Without grants' }));
  fireEvent.click(stateList.getByRole('option', { name: 'Name-limited grants' }));
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search Permission states' }), { key: 'Escape' });
  await screen.findByText('No matching resource targets');
  expect(runtime.valueToJSON(call.mock.lastCall![0].request.input!)).toMatchObject({ groups: ['', 'core'], filters: ['ungranted', 'limited'] });
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await screen.findByRole('rowheader', { name: 'deployments' });
  const cleared = runtime.valueToJSON(call.mock.lastCall![0].request.input!);
  expect(cleared).toMatchObject({ mode: 'all' });
  expect(cleared).not.toHaveProperty('groups');
  expect(cleared).not.toHaveProperty('filters');
  expect(groupTrigger).toHaveTextContent('All API groups');
  expect(stateTrigger).toHaveTextContent('All permission states');
  expect(screen.getByRole('radio', { name: 'Discovered' })).toBeChecked();
});

it('retains the folded outline and fetches a skipped group tail only when reopened and reached, without losing later groups', async () => {
  const size = sizedViewport();
  try {
    const core = Array.from({ length: 32 }, (_, i) => ({ ...rule, id: String(i), resource: `core-${i}` }));
    const app = { ...rule, id: 'deploy', group: 'apps', resource: 'deployments' };
    const pending = Promise.withResolvers<runtime.Value>();
    call.mockResolvedValueOnce(data('1', core, ['get'], [], [], { nextCursor: 'raw-tail' })).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(data('1', [{ ...rule, id: 'last', resource: 'core-final' }, app], ['get']));
    render(subject('1'));
    const toggle = await screen.findByRole('button', { name: '(core)', expanded: true });
    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('rowheader', { name: 'core-0' })).toBeNull();
    expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, collapsedGroups: [''], cursor: 'raw-tail' }));
    await act(async () => pending.resolve(data('1', [app], ['get'])));
    await screen.findByRole('rowheader', { name: 'deployments' });
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);
    expect(call).toHaveBeenCalledTimes(2);
    const viewport = screen.getByRole('region', { name: /^Declared permissions by rule target/u });
    fireEvent.scroll(viewport, { target: { scrollTop: 26 * 24 } });
    await screen.findByRole('rowheader', { name: 'core-final' });
    expect(screen.getByRole('rowheader', { name: 'deployments' })).toBeInTheDocument();
    expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, cursor: 'raw-tail' }));
  } finally { size.mockRestore(); }
});

it('cancels superseded scopes and reads a previously reached cursor again when the user returns before the intervening scope resolves', async () => {
  const more = Promise.withResolvers<runtime.Value>();
  const other = Promise.withResolvers<runtime.Value>();
  const first = data('1', [rule], ['get'], [], [], { nextCursor: 'same-opaque-token' });
  call.mockResolvedValueOnce(first).mockReturnValueOnce(more.promise).mockReturnValueOnce(other.promise).mockResolvedValueOnce(first)
    .mockResolvedValueOnce(data('1', [{ ...rule, id: 'new', resource: 'services' }], ['get']));
  render(subject('1'));
  await screen.findByRole('rowheader', { name: 'pods/log' });
  const oldCursor = call.mock.lastCall![0];
  expect(oldCursor.request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, cursor: 'same-opaque-token' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  const staleScope = call.mock.lastCall![0];
  fireEvent.click(screen.getByRole('radio', { name: 'Declared' }));
  await screen.findByRole('rowheader', { name: 'services' });
  expect(staleScope.signal?.aborted).toBe(true);
  expect(oldCursor.signal?.aborted).toBe(true);
  await act(async () => { more.resolve(data('1', [{ ...rule, resource: 'obsolete' }])); other.resolve(data('1', [{ ...rule, resource: 'obsolete' }])); });
  expect(screen.queryByRole('rowheader', { name: 'obsolete' })).toBeNull();
});

it('retains the search control and drops all grants synchronously when the watched rules are replaced', async () => {
  const refreshed = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(data('1')).mockReturnValueOnce(refreshed.promise);
  const view = render(subject('1'));
  await screen.findByRole('rowheader', { name: 'pods/log' });
  const search = screen.getByRole('searchbox');
  search.focus();
  view.rerender(subject('2'));
  expect(search).toHaveFocus();
  expect(screen.queryByRole('rowheader', { name: 'pods/log' })).toBeNull();
  expect(screen.queryByRole('status', { name: /loading/iu })).toBeNull();
  await act(async () => refreshed.resolve(data('2', [{ ...rule, resource: 'services' }])));
  expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
});

it('debounces ordinary typing and clears immediately on Escape, without changing the selected scope', async () => {
  vi.useFakeTimers();
  try {
    call.mockResolvedValue(data('1'));
    render(subject('1'));
    await act(async () => {});
    fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
    await act(async () => {});
    const search = screen.getByRole('searchbox');
    for (const value of ['p', 'pod', 'pods/status']) {
      fireEvent.change(search, { target: { value } });
      act(() => vi.advanceTimersByTime(75));
    }
    expect(call).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTime(250));
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32, search: 'pods/status' }));
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', mode: 'all', pageSize: 32 }));
    await act(async () => {});
  } finally { vi.useRealTimers(); }
});

it('waits for the complete first frame and invalidates both domains after a URL continuation denial', async () => {
  const more = Promise.withResolvers<runtime.Value>();
  const firstURLs = Promise.withResolvers<runtime.Value>();
  const moreURLs = Promise.withResolvers<runtime.Value>();
  const fresh = Promise.withResolvers<runtime.Value>();
  let cursor: AbortSignal | undefined;
  call.mockImplementation(({ request, signal }) => {
    const input = runtime.valueToJSON(request.input!) as { domain?: string; search?: string; cursor?: string };
    if (input.search) return fresh.promise;
    if (input.domain === 'urls') return input.cursor ? moreURLs.promise : firstURLs.promise;
    if (input.cursor) { cursor = signal; return more.promise; }
    return Promise.resolve(data('1', [rule], ['get'], [], [], { nextCursor: 'resource-tail', urlCount: 2 }));
  });
  render(subject('1', 'ClusterRole'));
  await act(async () => {});
  expect(call).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('rowheader', { name: 'pods/log' })).toBeNull();
  await act(async () => firstURLs.resolve(data('1', [], [], [urlRow('/healthz')], ['get'], { nextCursor: 'url-tail', urlCount: 2 })));
  expect(screen.getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
  expect(call).toHaveBeenCalledTimes(4);
  await act(async () => moreURLs.reject(Object.assign(new Error('Forbidden'), { type: 'omniview:resource/error', status: 403, code: 'FORBIDDEN', title: 'Forbidden', detail: 'Access denied.' })));
  expect(screen.getByText('Permission to read rules denied')).toBeInTheDocument();
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  expect(cursor?.aborted).toBe(true);
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'services' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  await act(async () => more.resolve(data('1', [{ ...rule, resource: 'secrets' }])));
  expect(screen.queryAllByRole('rowheader')).toEqual([]);
  await act(async () => fresh.resolve(data('1', [{ ...rule, resource: 'services' }])));
  expect(screen.getByRole('rowheader', { name: 'services' })).toBeInTheDocument();
});

it('shows the readable resource prefix with a partial error when the first URL read fails', async () => {
  const urls = Promise.withResolvers<runtime.Value>();
  call.mockResolvedValueOnce(data('1', [rule], ['get'], [], [], { urlCount: 1 })).mockReturnValueOnce(urls.promise);
  render(subject('1', 'ClusterRole'));
  await act(async () => {});
  expect(screen.queryByRole('rowheader', { name: 'pods/log' })).toBeNull();
  await act(async () => urls.reject(new Error('URL read interrupted')));
  expect(screen.getByText('Some permission targets could not be loaded')).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
  expect(screen.queryByRole('table', { name: /Declared permissions by URL/u })).toBeNull();
  expect(screen.queryByText('No rules')).toBeNull();
  expect(call).toHaveBeenCalledTimes(2);
});

it('rehydrates a folded group on the original query axis, preserving operation evidence from another group’s verb', async () => {
  const pod = { ...rule, id: 'pod', resource: 'pods', cells: { get: null }, operations: { get: 'served', bind: 'served' } } satisfies PermissionRow;
  const deploy = { ...rule, id: 'deploy', group: 'apps', resource: 'deployments', cells: { get: null }, operations: { get: 'served', bind: 'not-served' } } satisfies PermissionRow;
  const status = { ...deploy, id: 'status', resource: 'deployments/status' };
  const policy = { ...rule, id: 'policy', group: 'policy', resource: 'poddisruptionbudgets' };
  const axis = ['get', 'bind'];
  call.mockResolvedValueOnce(data('1', [deploy], ['get'])).mockResolvedValueOnce(data('1', [pod, deploy, policy], axis))
    .mockResolvedValueOnce(data('1', [pod, deploy, status, policy], axis));
  render(subject('1'));
  fireEvent.click(await screen.findByRole('button', { name: 'apps', expanded: true }));
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  await screen.findByRole('rowheader', { name: 'poddisruptionbudgets' });
  expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, mode: 'all', collapsedGroups: ['apps'] }));
  fireEvent.click(screen.getByRole('button', { name: 'apps', expanded: false }));
  await screen.findByRole('cell', { name: 'deployments/status, bind: not applicable' });
  expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, mode: 'all' }));
  expect(screen.getAllByRole('rowheader', { name: 'pods' })).toHaveLength(1);
  expect(screen.getAllByRole('rowheader', { name: 'poddisruptionbudgets' })).toHaveLength(1);
});

it('continues an empty nonterminal window and still shows a real discovered target when no verbs are advertised', async () => {
  call.mockResolvedValueOnce(data('1', [], [])).mockResolvedValueOnce(data('1', [], [], [], [], { nextCursor: 'scan' }))
    .mockResolvedValueOnce(data('1', [{ ...rule, cells: {}, operations: {}, resource: 'widgets' }], []));
  render(subject('1'));
  await screen.findByText('No rules');
  fireEvent.click(screen.getByRole('radio', { name: 'Discovered' }));
  await screen.findByRole('rowheader', { name: 'widgets' });
  expect(screen.queryByText('No resources discovered')).toBeNull();
  expect(screen.queryByRole('img', { name: /grant/iu })).toBeNull();
});

it.each([false, true])('shows a tail cue only for a delayed scroll continuation (slow: %s), without replacing or moving existing rows', async slow => {
  const size = sizedViewport();
  vi.useFakeTimers();
  try {
    const page = Promise.withResolvers<runtime.Value>();
    const rows = Array.from({ length: 32 }, (_, i) => ({ ...rule, id: String(i), resource: `target-${i}` }));
    call.mockResolvedValueOnce(data('1', rows, ['get'], [], [], { nextCursor: 'tail' })).mockReturnValueOnce(page.promise);
    render(subject('1'));
    await act(async () => {});
    const region = screen.getByRole('region', { name: /^Declared permissions by rule target/u });
    region.focus();
    fireEvent.scroll(region, { target: { scrollTop: 26 * 24 } });
    const row = within(region).getByRole('rowheader', { name: 'target-29' }).closest('tr')!;
    const index = row.getAttribute('aria-rowindex');
    expect(call.mock.lastCall![0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', cursor: 'tail', pageSize: 32 }));
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS - 1));
    expect(within(region).queryByRole('status')).toBeNull();
    if (slow) {
      act(() => vi.advanceTimersByTime(1));
      expect(within(region).getByRole('status', { name: 'Loading more resource targets' })).toBeInTheDocument();
      expect(within(region).getByRole('rowheader', { name: 'target-29' }).closest('tr')).toBe(row);
      expect(row).toHaveAttribute('aria-rowindex', index);
      expect(region.scrollTop).toBe(26 * 24);
      expect(region).toHaveFocus();
    }
    await act(async () => page.resolve(data('1', [{ ...rule, id: 'last', resource: 'last-target' }], ['get'])));
    act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
    expect(within(region).getByRole('rowheader', { name: 'last-target' })).toBeInTheDocument();
    expect(within(region).queryByRole('status')).toBeNull();
    expect(region).toHaveFocus();
  } finally { size.mockRestore(); vi.useRealTimers(); }
});

it.each([false, true])('replaces filtered resource and URL rows together (slow: %s)', async slow => {
  vi.useFakeTimers();
  try {
    const resources = Promise.withResolvers<runtime.Value>();
    const urls = Promise.withResolvers<runtime.Value>();
    call.mockResolvedValueOnce(data('1', [rule], ['get'], [], [], { urlCount: 1 }))
      .mockResolvedValueOnce(data('1', [], [], [urlRow('/healthz')], ['get']))
      .mockReturnValueOnce(resources.promise).mockReturnValueOnce(urls.promise);
    const { container } = render(subject('1', 'ClusterRole'));
    await act(async () => {});
    const search = screen.getByRole('searchbox');
    const paints = observeRows(container, ['pods/log', '/healthz', 'metrics', '/metrics']);
    try {
      search.focus();
      fireEvent.change(search, { target: { value: 'metrics' } });
      fireEvent.keyDown(search, { key: 'Enter' });
      await act(async () => resources.resolve(data('1', [resourceRow('metrics')], ['get'], [], [], { urlCount: 1 })));
      expect(call.mock.lastCall?.[0].request.input).toEqual(runtime.jsonToValue({ resourceVersion: '1', pageSize: 32, domain: 'urls', search: 'metrics' }));
      const previous = screen.getByRole('region', { name: /Declared permissions by rule target/u });
      act(() => vi.advanceTimersByTime(PENDING_DELAY_MS - 1));
      expect(within(previous).queryByRole('status')).toBeNull();
      if (slow) {
        act(() => vi.advanceTimersByTime(1));
        expect(within(previous).getByRole('status', { name: 'Updating permissions' })).toBeInTheDocument();
        expect(previous).toHaveAccessibleName('Previous results: Declared permissions by rule target · all API groups · all permission states');
      }
      expect(within(previous).getByRole('rowheader', { name: 'pods/log' })).toBeInTheDocument();
      expect(screen.getByRole('rowheader', { name: '/healthz' })).toBeInTheDocument();
      expect(screen.queryByRole('rowheader', { name: 'metrics' })).toBeNull();
      await act(async () => urls.resolve(data('1', [], [], [urlRow('/metrics')], ['get'])));
      act(() => vi.advanceTimersByTime(PENDING_DELAY_MS));
      expect(screen.getByRole('rowheader', { name: 'metrics' })).toBeInTheDocument();
      expect(screen.getByRole('rowheader', { name: '/metrics' })).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Updating permissions' })).toBeNull();
      expect(search).toHaveFocus();
      expect(paints.frames).toEqual(new Set(['pods/log /healthz', 'metrics /metrics']));
      expect(call).toHaveBeenCalledTimes(4);
    } finally { paints.stop(); }
  } finally { vi.useRealTimers(); }
});
