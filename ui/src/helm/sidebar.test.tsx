import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue, type DataState } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useHolding } from './held';
import { listOf, RELEASE_TYPE, type ReleaseBinding } from './releases';
import { helmGroup, summaryOf, useHelm, useHelmClosed } from './sidebar';

type Answer = { readonly data?: unknown; readonly state: Partial<DataState> };
const host = vi.hoisted(() => ({ answer: undefined as unknown as (representation: string, namespaces: readonly string[] | undefined) => unknown, asked: [] as unknown[], idle: { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined }, kept: new Map<string, unknown>() }));
vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding(binding?: ReleaseBinding) {
    if (binding === undefined) return host.idle;
    host.asked.push(binding);
    const key = JSON.stringify(binding), [scope] = binding.scope;
    if (!host.kept.has(key)) host.kept.set(key, { generation: 1, refresh: async () => undefined, ...host.answer(binding.representation, scope.match === 'oneOf' ? scope.values : undefined) as object });
    return host.kept.get(key);
  },
}));

const complete = { phase: 'ready', coverage: 'complete' } as Partial<DataState>;
const release = (name: string, status: string, health?: unknown, namespace = 'shop') => ({
  key: name, addressKey: name, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: 'a', type: RELEASE_TYPE, id: name, scope: [{ dimension: 'namespace', value: namespace }] } }, coverage: { kind: 'complete', paths: [] }, representation: { id: 'helm.release.index', revision: '1' },
    ...tellBody(jsonToValue({ metadata: { namespace, name }, revision: 1, status, ...(health ? { health } : {}) } as never)) },
});
const judged = (word: string, ready: number, desired: number) => ({ state: 'known', value: { word, ready, desired, failing: [] } });
type Release = readonly [name: string, status: string, health?: unknown];
/** The names have no health. The list has. */
const holds = (...rows: readonly Release[]) => { host.kept.clear(); host.answer = (representation) => ({ data: rows.map(([name, status, health]) => release(name, status, representation === 'helm.release.health' ? health : undefined)), state: complete }); };
const answers = (answer: (representation: string, namespaces: readonly string[] | undefined) => Answer) => { host.kept.clear(); host.answer = answer; };
const scope = { kind: 'all' } as unknown as Parameters<typeof useHelm>[0]['scope'];
const question = { plugin: 'kubernetes', connection: 'work', scope };
const read = (open = true) => renderHook(() => useHelm({ ...question, home: 'shop', open })).result.current;
const closed = () => summaryOf(renderHook(() => useHelmClosed({ ...question, closed: true })).result.current);
const asked = () => new Set(host.asked.map((binding) => (binding as ReleaseBinding).representation));
beforeEach(() => { host.asked = []; holds(); });
afterEach(cleanup);
const attention = (open?: { readonly namespace: string; readonly name: string }) => helmGroup(read(), open).children?.find(({ label }) => label === 'Needs attention');

it('reads nothing until the entries are on screen, and then what the list reads', () => {
  read(false);
  expect(host.asked).toEqual([]);
  read();
  expect(asked()).toEqual(new Set(['helm.release.index', 'helm.release.health']));
});

it('counts the releases, and says that a count is not whole', () => {
  const two = [release('a', 'deployed'), release('b', 'deployed')];
  answers(() => ({ data: two, state: complete }));
  expect(read().count).toBe(2);
  answers(() => ({ data: two, state: { phase: 'ready', coverage: 'partial' } as Partial<DataState> }));
  expect(read().count).toEqual({ value: 2, approximate: true });
  answers(() => ({ state: { phase: 'loading' } }));
  expect(read().count).toBeNull();
  answers(() => ({ state: { phase: 'denied' } }));
  expect(read()).toEqual({ count: null, wanting: [], going: [], unread: 0, why: 'no-access' });
});

it('counts the names that the host has already until the health is there', () => {
  answers((representation) => representation === 'helm.release.index' ? { data: [release('a', 'failed')], state: complete } : { state: { phase: 'loading' } });
  expect(read()).toMatchObject({ count: 1, unread: 'all', wanting: [{ name: 'a' }] });
});

it('has the releases that Helm calls deployed and whose workloads do not run, first and by the word of their health', () => {
  holds(['calm', 'deployed', judged('ready', 1, 1)], ['bad', 'failed', judged('ready', 1, 1)], ['broken', 'deployed', judged('degraded', 0, 1)], ['moving', 'deployed', judged('progressing', 1, 2)]);
  const group = attention()!;
  expect(group.count).toBe(2);
  expect(group.children?.map(({ label, status }) => [label, status?.role, status?.label])).toEqual([['broken', 'error', 'Degraded 0/1'], ['bad', 'error', 'Failed']]);
});

it('keeps what runs apart from what needs a look, until nothing was heard of it for ten minutes', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-23T19:10:00Z') });
  host.kept.clear();
  const began = (name: string, updated: string) => { const row = release(name, 'pending-upgrade'); return { ...row, record: { ...row.record, ...tellBody(jsonToValue({ metadata: { namespace: 'shop', name }, revision: 9, status: 'pending-upgrade', updated })) } }; };
  host.answer = () => ({ data: [began('now', '2026-12-23T19:08:00Z'), began('old', '2026-12-23T18:55:00Z'), release('moving', 'deployed', judged('progressing', 1, 2))], state: complete });
  const { result } = renderHook(() => useHelm({ ...question, home: 'shop', open: true }));
  const groups = () => helmGroup(result.current).children?.slice(1).map(({ label, children }) => [label, ...children!.map(({ label: name, status }) => `${name} ${status?.role} ${status?.label}`.replaceAll('\u00a0', ' '))]);
  expect(groups()).toEqual([['Needs attention', 'old attention Pending upgrade'], ['Running', 'now progress Upgrading', 'moving progress Progressing 1/2']]);
  expect(summaryOf(result.current)).toEqual({ role: 'attention', label: '1+ stuck' });
  await act(async () => { await vi.advanceTimersByTimeAsync(8 * 60_000); });
  expect(groups()?.map(([label, ...rows]) => [label, rows.length])).toEqual([['Needs attention', 2], ['Running', 1]]);
  vi.useRealTimers();
});

it('counts an operation whose run ended without a result as stuck at once', () => {
  vi.useFakeTimers({ now: new Date('2026-12-23T19:10:00Z') });
  const row = release('now', 'pending-upgrade'), told = (over?: true) => ({ ...row, record: { ...row.record, ...tellBody(jsonToValue({ metadata: { namespace: 'shop', name: 'now' }, revision: 9, status: 'pending-upgrade', updated: '2026-12-23T19:09:00Z', ...(over ? { over } : {}) })) } });
  for (const [data, label] of [[told(), '1+ running'], [told(true), '1+ stuck']] as const) {
    cleanup();
    answers(() => ({ data: [data], state: complete }));
    const { result } = renderHook(() => useHelm({ ...question, home: 'shop', open: true }));
    expect(summaryOf(result.current)?.label).toBe(label);
  }
  vi.useRealTimers();
});

it('lists at most five, always the one whose page is open, and leads to the list that holds them all', () => {
  holds(['calm', 'deployed', judged('ready', 1, 1)], ['waits', 'superseded', judged('ready', 1, 1)], ...Array.from({ length: 6 }, (_, index): Release => [`bad-${index}`, 'failed', judged('ready', 1, 1)]));
  const labels = (open?: { readonly namespace: string; readonly name: string }) => attention(open)?.children?.map(({ label }) => label);
  expect(labels()).toEqual(['bad-0', 'bad-1', 'bad-2', 'bad-3', 'bad-4', 'Show all 7']);
  expect(labels({ namespace: 'shop', name: 'waits' })).toEqual(['bad-0', 'bad-1', 'bad-2', 'bad-3', 'waits', 'Show all 7']);
  expect(labels({ namespace: 'shop', name: 'calm' })).toEqual(['bad-0', 'bad-1', 'bad-2', 'bad-3', 'bad-4', 'Show all 7']);
  expect(labels({ namespace: 'other', name: 'waits' })).not.toContain('waits');
  const { children = [] } = attention()!;
  expect(children[0]).toMatchObject({ page: 'helm-release', params: { namespace: 'shop', name: 'bad-0' } });
  expect(children[5]).toMatchObject({ page: 'helm-releases', params: { attention: 'Needs attention' } });
});

it('reads the namespace of the context where every namespace is refused, and says that the count is not whole', () => {
  answers((representation, namespaces) => namespaces?.[0] === 'shop' && representation === 'helm.release.health' ? { data: [release('broken', 'deployed', judged('degraded', 0, 1))], state: complete } : { state: { phase: 'denied' } });
  expect(read()).toMatchObject({ count: { value: 1, approximate: true }, wanting: [{ name: 'broken' }] });
});

it('says while it is closed that it does not know the health, and reads none for it', () => {
  holds(['broken', 'deployed', judged('degraded', 0, 1)], ['bad', 'failed', judged('ready', 1, 1)]);
  expect(closed()).toEqual({ role: 'error', label: '1+ failed' });
  expect(asked()).toEqual(new Set(['helm.release.index']));
  holds(['broken', 'deployed', judged('degraded', 0, 1)]);
  expect(closed()).toEqual({ role: 'stopped', label: 'Unknown' });
  holds();
  expect(closed()).toBeUndefined();
});

it('knows the health while it is closed for as long as another part of the window reads it', () => {
  holds(['broken', 'deployed', judged('degraded', 0, 1)], ['bad', 'failed', judged('ready', 1, 1)], ['calm', 'deployed', judged('ready', 1, 1)]);
  const list = listOf('kubernetes', 'work', []);
  const page = renderHook(() => { useHolding(list, list); });
  const summary = renderHook(() => summaryOf(useHelmClosed({ ...question, closed: true })));
  expect(summary.result.current).toEqual({ role: 'error', label: '1 degraded' });
  page.unmount();
  summary.rerender();
  expect(summary.result.current).toEqual({ role: 'error', label: '1+ failed' });
});

it('counts what nobody observed, and says nothing where everything is known and well', () => {
  holds(['broken', 'deployed', judged('degraded', 0, 1)], ['dark', 'deployed']);
  const list = listOf('kubernetes', 'work', []);
  const page = renderHook(() => { useHolding(list, list); });
  expect(closed()).toEqual({ role: 'error', label: '1+ degraded' });
  page.unmount();
  holds(['calm', 'deployed', judged('ready', 1, 1)]);
  renderHook(() => { useHolding(list, list); });
  expect(closed()).toBeUndefined();
});

it('has room in the narrowest sidebar, whatever needs a look', () => {
  const list = listOf('kubernetes', 'work', []);
  renderHook(() => { useHolding(list, list); });
  const many = (status: string, health?: unknown) => Array.from({ length: 12 }, (_, index): Release => [`${status}-${index}`, status, health]);
  const labels = [many('deployed', judged('degraded', 0, 1)), many('failed'), many('superseded'), many('pending-upgrade'), many('deployed'), [...many('deployed'), ['calm', 'x-new', judged('ready', 1, 1)] as Release]].map((rows) => { holds(...rows); return closed()?.label ?? ''; });
  expect(labels).toEqual(['12 degraded', '12+ failed', '12+ to check', '12+ running', 'Unknown', '1+ to check']);
  expect(Math.max(...labels.map(({ length }) => length))).toBeLessThanOrEqual(12);
});
