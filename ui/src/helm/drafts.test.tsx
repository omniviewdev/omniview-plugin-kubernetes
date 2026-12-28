import { act, renderHook } from '@testing-library/react';
import { jsonToValue, type ActionOutcome } from '@omniviewdev/runtime/ui/v2';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { draftOf, dropDraft, keepDraft, typedGone, type Draft } from './drafts';
import { OF_PLUGIN, send, useSent } from './operate';

const answers = vi.hoisted(() => [] as ((outcome: ActionOutcome) => void)[]);
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<object>(), runAction: async () => new Promise<ActionOutcome>(resolve => { answers.push(resolve); }) }));

const release = (at: number) => ({ namespace: 'shop', name: `web-${at}` });
const typed = (text: string, plan = text): Draft => ({ plan, choice: {} as Draft['choice'], text });
const held = (many: number) => Array.from({ length: many }, (_, at) => at).filter(at => draftOf('work', release(at)));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { for (const at of held(30)) dropDraft('work', release(at)); vi.useRealTimers(); });

// What a person typed can be secret, and it is held for `Plan again` alone.
it('holds the last eight drafts', () => {
  for (let at = 0; at < 10; at += 1) keepDraft('work', release(at), typed(`password: ${at}`));
  expect(held(10)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  keepDraft('work', release(2), typed('again')); // It is the newest one now.
  keepDraft('work', release(10), typed('one more'));
  expect(held(11)).toEqual([2, 4, 5, 6, 7, 8, 9, 10]);
  expect(draftOf('work', release(2))?.text).toBe('again');
});

it('knows of the last eight drafts that are gone whether something was typed', () => {
  keepDraft('work', release(0), typed('password: 1', 'one'));
  keepDraft('work', release(1), typed(' \n', 'blank'));
  expect([typedGone('one'), typedGone('blank'), typedGone('never')]).toEqual([false, false, false]);
  vi.advanceTimersByTime(4 * 3_600_000);
  expect([typedGone('one'), typedGone('blank'), typedGone('never')]).toEqual([true, false, false]);
  for (let at = 0; at < 15; at += 1) keepDraft('work', release(at), typed('x', `plan-${at}`));
  expect([typedGone('one'), typedGone('plan-0'), typedGone('plan-7')]).toEqual([true, true, false]);
  keepDraft('work', release(15), typed('x', 'plan-15'));
  expect([typedGone('one'), typedGone('plan-0'), typedGone('plan-7')]).toEqual([false, true, true]);
});

it('lets go of a draft after four hours, counted from its last start', () => {
  keepDraft('work', release(0), typed('a'));
  vi.advanceTimersByTime(3 * 3_600_000);
  keepDraft('work', release(0), typed('b'));
  keepDraft('work', release(1), typed('c'));
  dropDraft('work', release(1));
  keepDraft('work', release(1), typed('d'));
  vi.advanceTimersByTime(4 * 3_600_000 - 1);
  expect(held(2)).toEqual([0, 1]);
  vi.advanceTimersByTime(1);
  expect(held(2)).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('holds what came of the last fifty calls, and every one that waits for its answer', async () => {
  const state = (at: number) => { const { result, unmount } = renderHook(() => useSent(`plan-${at}`)); const { current } = result; unmount(); return current?.state; };
  for (let at = 0; at < 60; at += 1) send('kubernetes', OF_PLUGIN, `plan-${at}`, { action: 'x', input: jsonToValue({}) });
  expect([state(0), state(59)]).toEqual(['asked', 'asked']);
  await act(async () => { for (const answer of answers.slice(1)) answer({ status: 'ok' } as ActionOutcome); await Promise.resolve(); });
  expect([state(0), state(1), state(9), state(10), state(59)]).toEqual(['asked', undefined, undefined, 'over', 'over']);
});
