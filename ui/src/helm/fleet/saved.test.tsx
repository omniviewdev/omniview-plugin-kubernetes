import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useChoices } from './choices';
import { useHolds } from './holds';

// The two documents of the releases as they lie in the saved data, to the letter: another version of the plugin reads them. A store here keeps the TEXT of what was written, and hands out what that text says.

const disk = vi.hoisted(() => ({ texts: {} as Record<string, string>, stores: {} as Record<string, PluginData>, asked: [] as string[] }));

function storeFor(key: string): PluginData {
  const listeners = new Set<() => void>();
  const read = (revision: number): PluginDataSnapshot => ({ phase: 'ready', value: disk.texts[key] === undefined ? undefined : JSON.parse(disk.texts[key]), revision: String(revision) });
  let snapshot = read(0);
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    refresh: async () => undefined,
    swap: async (revision, value) => {
      if (revision !== snapshot.revision) return { kind: 'conflict' };
      disk.texts[key] = JSON.stringify(value);
      snapshot = read(Number(revision) + 1);
      for (const listener of listeners) listener();
      return { kind: 'swapped' };
    },
  };
}
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  pluginData: ({ pluginID, key }: { pluginID: string; key: string }) => { disk.asked.push(`${pluginID} ${key}`); return disk.stores[key] ??= storeFor(key); },
}));

beforeEach(() => { Object.assign(disk, { texts: {}, stores: {}, asked: [] }); vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-24T12:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

const release = { cluster: 'prod', identity: 'uid-of-prod', identified: true, namespace: 'shop', name: 'web', chart: 'web', version: '1.2.0', revision: 3, status: 'Deployed', firstDeployed: '2026-12-01T08:00:00.000Z', origin: undefined };

it('keeps the chosen source of a release under its key and in its form, and what a later version put beside it', async () => {
  disk.texts['helm-sources.v1'] = '{"version":1,"entries":{"other":{"a/b":{"chart":"b","kept":[1]}}},"later":{"x":1}}';
  const { result } = renderHook(() => useChoices('kubernetes', []));
  await act(async () => { expect(await result.current.choose([release], { id: 'repo:lab', mark: '9f86d081884c7d65' })).toBeUndefined(); });
  expect(disk.texts).toEqual({ 'helm-sources.v1': '{"later":{"x":1},"version":1,"entries":{"other":{"a/b":{"chart":"b","kept":[1]}},"prod":{"shop/web":{"chart":"web","source":"repo:lab","mark":"9f86d081884c7d65","at":3,"first":"2026-12-01T08:00:00.000Z"}}}}' });
  expect(new Set(disk.asked)).toEqual(new Set(['kubernetes helm-sources.v1']));
  expect(result.current.chosenFor(release)).toBe('repo:lab 9f86d081884c7d65');
});

it('keeps a hold under its key and in its form, and what a later version put beside it', async () => {
  disk.texts['helm-holds.v1'] = '{"version":1,"entries":{},"later":true}';
  const { result } = renderHook(() => useHolds('kubernetes', []));
  await act(async () => { expect(await result.current.hold([release], true)).toBeUndefined(); });
  expect(disk.texts).toEqual({ 'helm-holds.v1': '{"later":true,"version":1,"entries":{"uid-of-prod":{"shop/web":{"chart":"web","at":"1.2.0","revision":3,"since":"2026-12-01T08:00:00.000Z","seen":"2026-12-24"}}}}' });
  expect(new Set(disk.asked)).toEqual(new Set(['kubernetes helm-holds.v1']));
  expect(result.current.heldAt(release)).toBe('1.2.0');
});

it('writes nothing over a document of a later version', async () => {
  const later = '{"version":2,"entries":{}}';
  disk.texts = { 'helm-sources.v1': later, 'helm-holds.v1': later };
  const choices = renderHook(() => useChoices('kubernetes', [])), holds = renderHook(() => useHolds('kubernetes', []));
  await act(async () => {
    expect(await choices.result.current.choose([release], { id: 'repo:lab', mark: 'm' })).toBe('Saved by a newer version');
    expect(await holds.result.current.hold([release], true)).toBe('Saved by a newer version');
  });
  expect(disk.texts).toEqual({ 'helm-sources.v1': later, 'helm-holds.v1': later });
});
