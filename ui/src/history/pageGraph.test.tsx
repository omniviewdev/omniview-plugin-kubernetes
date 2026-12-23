import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useUsedBy } from '../related/useUsedBy';

import { CONFIG_MAP, createPageGraph, neighbourhoodOf, referenceOf, targetOf } from './testing';

// What makes a card of a neighbourhood read again: the followed info and changes moving, once for each move, and never time passing.

const CONFIG = referenceOf(CONFIG_MAP, 'settings');
const AROUND = neighbourhoodOf([{ reference: CONFIG, depth: 0 }]);

afterEach(() => {
  vi.useRealTimers();
});

describe('a read of a neighbourhood that follows the graph', () => {
  it('reads again once for each move of the followed reads, not for time passing, and not while they are not live', async () => {
    vi.useFakeTimers();
    const graph = createPageGraph();
    renderHook(() => useUsedBy({ graph: graph.page, reference: CONFIG, enabled: true }));
    const answer = async (index: number) => {
      await act(async () => {
        graph.readsOf('neighbourhood')[index]?.answer(AROUND);
        await vi.advanceTimersByTimeAsync(0);
      });
    };
    const pass = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
    };
    await answer(0);
    await pass();
    expect(graph.readsOf('neighbourhood')).toHaveLength(1);
    // What the card draws is what uses the object, so only the steps up from it are followed.
    expect(graph.following()).toEqual({ target: targetOf(graph, CONFIG), up: 3, down: 0, limit: 1 });

    act(() => {
      graph.change({ data: true });
    });
    await answer(1);
    await pass();
    expect(graph.readsOf('neighbourhood')).toHaveLength(2);

    act(() => {
      graph.change({ recording: true });
    });
    await answer(2);
    await pass();
    expect(graph.readsOf('neighbourhood')).toHaveLength(3);

    act(() => {
      graph.live(false);
      graph.change({ data: true });
    });
    await pass();
    expect(graph.readsOf('neighbourhood')).toHaveLength(3);
    act(() => {
      graph.live(true);
    });
    expect(graph.readsOf('neighbourhood')).toHaveLength(4);
  });
});
