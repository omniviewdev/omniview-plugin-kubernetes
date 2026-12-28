import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../../kinds/testing';
import { podDetail } from '../data/object';

import { usePodProblems } from './usePodProblems';

// Some of what is wrong with a Pod is wrong only once it has lasted: an open page says it then, though the Pod has not changed.

const NOW = Date.parse('2026-12-25T12:00:00Z');
const pod = (status: object, metadata: object = {}) => podDetail(hostRecord({ metadata: { name: 'web', namespace: 'shop', ...metadata }, spec: { containers: [{ name: 'app', image: 'nginx' }] }, status }));
const container = (more: object) => ({ name: 'app', ready: false, restartCount: 0, ...more });
const wait = (ms: number) => act(() => {
  vi.advanceTimersByTime(ms);
});

describe('the problems of a Pod on an open page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('says that a container is not ready once it has run for a minute, and then waits for nothing', () => {
    const shown = pod({ phase: 'Running', containerStatuses: [container({ state: { running: { startedAt: '2026-12-25T11:59:30Z' } } })] });
    const { result, unmount } = renderHook(() => usePodProblems(shown));

    expect(result.current?.problems).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    wait(29_999);
    expect(result.current?.problems).toEqual([]);
    wait(1);
    expect(result.current?.problems).toMatchObject([{ word: 'Not ready' }]);
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  it('asks why a container is still being made once it has been a minute', () => {
    const shown = pod({ phase: 'Pending', containerStatuses: [container({ state: { waiting: { reason: 'ContainerCreating' } } })] }, { creationTimestamp: '2026-12-25T11:59:30Z' });
    const { result, unmount } = renderHook(() => usePodProblems(shown));

    expect(result.current?.making).toBeUndefined();
    wait(30_000);
    expect(result.current?.making).toEqual({ word: 'ContainerCreating', subject: 'app' });
    unmount();
  });

  it('lets a loop that is over be said as what is left of it', () => {
    const crashed = { terminated: { exitCode: 1, reason: 'Error', finishedAt: '2026-12-25T11:51:00Z' } };
    const shown = pod({ phase: 'Running', containerStatuses: [container({ restartCount: 5, state: { running: { startedAt: '2026-12-25T11:51:05Z' } }, lastState: crashed })] });
    const { result, unmount } = renderHook(() => usePodProblems(shown));

    expect(result.current?.problems).toMatchObject([{ word: 'CrashLoopBackOff' }]);
    wait(60_000);
    expect(result.current?.problems).toMatchObject([{ word: 'Not ready' }]);
    unmount();
  });

  it('sets no timer for a Pod that nothing is due of', () => {
    const shown = pod({ phase: 'Running', containerStatuses: [container({ ready: true, state: { running: { startedAt: '2026-12-25T11:59:30Z' } } })] });
    const { unmount } = renderHook(() => usePodProblems(shown));

    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });
});
