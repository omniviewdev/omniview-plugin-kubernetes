import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { PermissionGrid, PermissionQuery, PermissionRow } from './read';
import { usePermissionWindow, type ReadWindow } from './usePermissionWindow';

function target(resource: string, group = ''): PermissionRow {
  return { id: resource, resource, group, nonResourceURL: '', cells: { get: null }, operations: { get: 'served' } };
}

function page(rows: readonly PermissionRow[], nextCursor = ''): PermissionGrid {
  return { resourceVersion: '1', catalogRevision: 'inventory', discoveryIncomplete: false, groups: ['', 'apps', 'policy'],
    columns: ['get'], urlCount: 0, rows, nextCursor };
}

it.each([false, true])('reopens a folded group without rereading the global cursor (tail loaded: %s)', async tailLoaded => {
  const core = Array.from({ length: 31 }, (_, i) => target(`core-${i}`));
  const apps = Array.from({ length: 33 }, (_, i) => target(`apps-${i}`, 'apps'));
  const policy = target('poddisruptionbudgets', 'policy');
  const first = [...core, apps[0]];
  const replay = Promise.withResolvers<PermissionGrid>();
  const tail = Promise.withResolvers<PermissionGrid>();
  const read = vi.fn<ReadWindow>((_query, cursor, folded) => {
    if (cursor === 'after-apps') return tail.promise;
    if (cursor === 'inside-apps') return Promise.resolve(page(apps.slice(1), 'after-apps'));
    return folded.includes('apps') ? Promise.resolve(page(first, 'after-apps')) : replay.promise;
  });
  const query: PermissionQuery = { resourceVersion: '1', mode: 'all', search: '', filters: [], domain: 'resources' };
  const folded = new Set(['apps']);
  const { result } = renderHook(() => usePermissionWindow('authority', query, undefined, 0, read, folded));
  await act(async () => {});
  act(() => {
    result.current.fold(new Set());
    result.current.range(0, core.length + apps.length);
    result.current.next();
  });
  if (tailLoaded) await act(async () => tail.resolve(page([policy])));
  await act(async () => replay.resolve(page(first, 'inside-apps')));
  const tailReads = () => read.mock.calls.filter(([, cursor, projection]) => cursor === 'after-apps' && projection.length === 0);
  expect(tailReads()).toHaveLength(1);
  if (!tailLoaded) await act(async () => tail.resolve(page([policy])));
  expect(result.current.current?.view?.rows.map(row => row.id)).toEqual([...core, ...apps, policy].map(row => row.id));
  expect(tailReads()).toHaveLength(1);
});
