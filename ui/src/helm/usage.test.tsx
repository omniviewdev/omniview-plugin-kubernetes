import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { SignalResult, SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useUsage } from './usage';
import { known, type Member, type ReleaseFacts } from './views/facts';
import { usageColumns, usageLine } from './views/usage';

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof runtime>(), useSignalQuery: vi.fn() }));
const asked: string[][] = [];
let old: { value: number; readAt: number } | undefined;
let results: Record<string, number | SignalResult['status']> = {}, phase = 'ready', off = false;
const answer = (value: number | SignalResult['status'] | undefined): SignalResult | undefined => value === undefined ? undefined
  : { status: typeof value === 'number' ? 'ok' : value, message: undefined, truncated: false, series: typeof value === 'number' ? [{ labels: [], unit: undefined, display: undefined, times: [1], values: [value] }] : [] };
beforeEach(() => {
  vi.useFakeTimers();
  asked.length = 0; old = undefined; results = {}; phase = 'ready'; off = false;
  vi.mocked(runtime.useSignalQuery).mockImplementation(({ subjects, enabled }) => {
    const ids = subjects.map(({ reference }) => `${reference!.address.id}@${reference!.incarnation}`);
    if (enabled && asked.at(-1)?.join() !== ids.join()) asked.push(ids);
    return { phase, off, lastOf: () => old && { result: answer(old.value), readAt: old.readAt, old: true }, resultOf: (subject: SignalSubjectRequest, signal: string) => answer(results[`${subject.reference!.address.id} ${signal}`]) } as never;
  });
});
afterEach(() => { vi.useRealTimers(); });

const record = { route: { connection: 'work' }, record: { reference: { address: { provider: 'kubernetes', authority: 'a', type: 'helm:releases', id: 'web', scope: [] } } } } as unknown as runtime.HostRecord;
const pod = (name: string, uid = `u-${name}`): Member => ({ id: `/Pod/shop/${name}`, ref: { group: '', kind: 'Pod', name }, relation: 'controller', owner: 'w', live: known({ state: { role: 'healthy', label: 'Ready' }, uid, pod: { ready: true, requests: { cpu: 0.25 }, limits: { cpu: 0.5 } } }) }) as Member;
const factsOf = (...members: readonly Member[]) => ({ members, release: { name: 'web', namespace: 'shop' } }) as unknown as ReleaseFacts;
const measure = (first: ReleaseFacts, shown = true) => renderHook(({ facts, on }) => useUsage('kubernetes', record, facts, on), { initialProps: { facts: first, on: shown } });
const both = (name: string, cpu: number, memory: number) => ({ [`${name} cpu.usage`]: cpu, [`${name} memory.working_set`]: memory });

it('asks for each Pod by its identity at the address of its cluster, and for none while the page shows something else', () => {
  measure(factsOf(pod('a')), false);
  expect(asked).toEqual([]);
  measure(factsOf(pod('a')));
  expect(asked).toEqual([['a@u-a']]);
  expect(vi.mocked(runtime.useSignalQuery).mock.lastCall![0].subjects[0]!.reference).toEqual({ address: { provider: 'kubernetes', authority: 'a', type: 'k8s:/pods', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'a' }, incarnation: 'u-a' });
});

it('asks once for the Pods of a restart, when it is quiet', () => {
  const { rerender } = measure(factsOf(pod('a'), pod('b')));
  for (const members of [[pod('b'), pod('c')], [pod('c'), pod('d')], [pod('d'), pod('e')]]) {
    rerender({ facts: factsOf(...members), on: true });
    act(() => { vi.advanceTimersByTime(1_000); });
  }
  expect(asked).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(3_000); });
  expect(asked).toEqual([['a@u-a', 'b@u-b'], ['d@u-d', 'e@u-e']]);
});

it('never gives a Pod the value of one before it, or of another cluster', () => {
  results = both('db-0', 0.1, 2 ** 20);
  const seen: unknown[] = [];
  const { rerender, result } = renderHook(({ from, uid }) => { const usage = useUsage('kubernetes', from, factsOf(pod('db-0', uid), pod('web', 'w')), true); seen.push(usage?.of('/Pod/shop/db-0')?.cpu); return usage; }, { initialProps: { from: record, uid: 'one' } });
  expect(result.current!.together).toMatchObject({ cpu: 0.1, pods: 1 });
  // Another Pod of this name.
  seen.length = 0;
  rerender({ from: record, uid: 'two' });
  expect(seen.every(cpu => (cpu as { state: string } | undefined)?.state !== 'value')).toBe(true);
  expect(result.current?.together).toBeUndefined();
  act(() => { vi.advanceTimersByTime(3_000); });
  expect(asked.at(-1)).toEqual(['db-0@two', 'web@w']);
  // Another cluster is asked at once.
  rerender({ from: { ...record, route: { connection: 'prod' } } as runtime.HostRecord, uid: 'three' });
  expect(asked.at(-1)).toEqual(['db-0@three', 'web@w']);
});

it('leaves a value of long ago out of the sum', () => {
  old = { value: 0.4, readAt: 0 };
  results = both('b', 0.3, 2 ** 20);
  const usage = measure(factsOf(pod('a'), pod('b'))).result.current!;
  expect(usage.of('/Pod/shop/a')!.cpu).toMatchObject({ state: 'value', value: 0.4 });
  expect(usage.together).toEqual({ cpu: 0.3, memory: 2 ** 20, pods: 1 });
});

it('adds up only what was measured, and says of how many Pods that is', () => {
  results = { ...both('a', 0.2, 100 * 2 ** 20), ...both('b', 0.3, 50 * 2 ** 20), 'c cpu.usage': 'missing', 'c memory.working_set': 'missing' };
  const usage = measure(factsOf(pod('a'), pod('b'), pod('c'))).result.current!;
  expect(usage.together).toEqual({ cpu: 0.5, memory: 150 * 2 ** 20, pods: 2 });
  expect(usageLine(usage, 45)).toBe('500 mCPU · 150 MiB · 2 of 45 Pods');
  expect(usageLine(usage, 2)).toBe('500 mCPU · 150 MiB');
});

it.each(['unsupported', undefined] as const)('is not there where nothing measures Pods: %s', status => {
  if (status) results = { 'a cpu.usage': status, 'a memory.working_set': status };
  phase = status ? 'ready' : 'loading';
  expect(measure(factsOf(pod('a'))).result.current).toBeUndefined();
});

it('draws a Pod that nobody measured as a dash with the reason, and never as 0', () => {
  results = { ...both('a', 0.2, 2 ** 20), 'b cpu.usage': 'denied', 'b memory.working_set': 'denied' };
  const [a, b] = [pod('a'), pod('b')], usage = measure(factsOf(a, b)).result.current!, [cpu] = usageColumns(usage);
  render(<>{cpu!.cell!(a, {} as never)}</>);
  expect(screen.getByText('200 mCPU')).toBeTruthy();
  expect(screen.getByRole('img').getAttribute('aria-label')).toMatch(/Request.*Limit|Limit.*Request/);
  const { container } = render(<>{cpu!.cell!(b, {} as never)}</>);
  expect(container.textContent).not.toMatch(/\d/);
  expect(container.innerHTML).toContain('Not measured');
});
