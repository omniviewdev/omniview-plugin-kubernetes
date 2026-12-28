import { instantFromMillis } from '@omniviewdev/kit';
import { type GraphChanges } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { momentText } from './format';
import { topologyBanner } from './marks';
import { createPageGraph, type PageGraphDouble } from './testing';
import { COMPLETE, COVERAGE, POD_REFERENCE, at, coverageOf, neighbourhoodOf } from './testing';
import { useTopology } from './useTopology';
import { TOPOLOGY } from './words';

// What the Topology tab reads, and when: the graph live or as of an instant, and what the strip under it is given. The history is the runtime's test double.

const NOW = '2026-12-05T00:00:00Z';
const THEN = at('2026-12-03T12:00:00Z');

const kindName = (type: string): string => type;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(NOW) });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(historyStart: string = COVERAGE.historyStart) {
  const history = createPageGraph();
  const hook = renderHook(() => useTopology({ page: history.page, reference: POD_REFERENCE, historyStart, kindName }));
  return { history, ...hook };
}

const AROUND = neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]);

async function settle(history: PageGraphDouble, operation: 'neighbourhood', index: number) {
  await act(async () => {
    history.readsOf(operation)[index]?.answer(AROUND);
    await Promise.resolve();
  });
}

const changesOf = (times: readonly string[], over: Partial<GraphChanges> = {}): GraphChanges => ({
  nodes: times.map((time) => ({ kind: 'modified' as const, at: time, atGap: '', resource: AROUND.nodes[0]?.resource as never })),
  edges: [],
  next: '',
  coverage: COVERAGE,
  truncation: COMPLETE,
  ...over,
});

describe('looking at the past', () => {
  it('asks for the graph as of the instant and keeps the graph before drawn while it reads, and does not read it again for a change in the history', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    expect(result.current).toMatchObject({ at: 'live', following: true, busy: false });

    act(() => {
      result.current.setAt(THEN);
    });

    expect(history.readsOf('neighbourhood')[1]?.request).toMatchObject({ at: THEN });
    expect(result.current).toMatchObject({ at: THEN, following: false, busy: true });
    expect(result.current.graph.kind).toBe('ready');

    await settle(history, 'neighbourhood', 1);
    expect(result.current.busy).toBe(false);

    act(() => {
      history.change({ data: true, recording: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('ends the read that is in flight when the person looks at another time', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);

    act(() => {
      result.current.setAt(THEN);
    });

    expect(history.readsOf('neighbourhood')[1]?.aborted()).toBe(true);
    expect(history.readsOf('neighbourhood')[2]?.request).toMatchObject({ at: THEN });
  });

  it('goes back to the live state, asks for it with no instant, and follows it again', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    act(() => {
      result.current.setAt(THEN);
    });
    await settle(history, 'neighbourhood', 1);

    act(() => {
      result.current.setAt('live');
    });

    expect(history.readsOf('neighbourhood')[2]?.request).not.toHaveProperty('at');
    expect(result.current).toMatchObject({ at: 'live', following: true });
  });

  it('is the one banner of the tab, a time with the way back, and a time that was not fully observed is the same banner in the colour of a warning, with the glyph of what was missing and its sentence off the page', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    expect(topologyBanner(result.current, 'observed')).toBeUndefined();
    act(() => {
      result.current.setAt(THEN);
    });
    await settle(history, 'neighbourhood', 1);

    const seen = topologyBanner(result.current, 'observed');
    const lost = topologyBanner(result.current, 'not-observed');
    const early = topologyBanner(result.current, 'before-start');
    const partial = topologyBanner(result.current, 'partial');
    act(() => {
      seen?.action.run();
    });

    expect(seen).toMatchObject({ id: 'past', tone: 'info', title: momentText(THEN), description: TOPOLOGY.banners.past });
    expect(seen?.icon).toBeUndefined();
    expect(lost).toMatchObject({ id: 'gap', tone: 'warning', icon: 'eye-off', title: momentText(THEN), description: TOPOLOGY.reasons.gap });
    expect(early).toMatchObject({ id: 'before-start', tone: 'warning', icon: 'history', description: TOPOLOGY.reasons.beforeStart });
    expect(partial).toMatchObject({ id: 'partial', tone: 'warning', icon: 'circle-half', description: TOPOLOGY.reasons.partial });
    expect(lost?.action.label).toBe(TOPOLOGY.banners.live);
    expect(history.readsOf('neighbourhood')).toHaveLength(3);
  });

  it('is a starting graph while the host answers that it is not reading the kind, is read again by the next change and not before, and keeps a graph that is drawn', async () => {
    const unavailable = { code: 'UNAVAILABLE', title: 'Unavailable', message: 'Not read just now.' };
    const { history, result } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(unavailable);
      await Promise.resolve();
    });
    expect(result.current.graph).toEqual({ kind: 'starting' });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(1);
    act(() => {
      history.change({ data: true });
    });
    await settle(history, 'neighbourhood', 1);
    expect(result.current.graph.kind).toBe('ready');

    act(() => {
      history.change({ data: true });
    });
    await act(async () => {
      history.readsOf('neighbourhood')[2]?.fail(unavailable);
      await Promise.resolve();
    });
    expect(result.current.graph.kind).toBe('ready');
  });
});

describe('what the live graph is as of', () => {
  const answerWith = async (history: PageGraphDouble, index: number, settled: string | undefined) => {
    await act(async () => {
      history.readsOf('neighbourhood')[index]?.answer({ ...AROUND, ...(settled === undefined ? {} : { settled }) });
      await Promise.resolve();
    });
  };

  it('is what the last answer is complete up to, and moves when the tab reads and never by itself', async () => {
    const { history, result } = mount();
    const first = at('2026-12-04T12:00:00Z');
    const second = at('2026-12-04T12:05:00Z');

    await answerWith(history, 0, first);
    expect(result.current.now).toBe(first);
    const graph = result.current.graph;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(result.current.now).toBe(first);

    act(() => {
      history.change({ data: true });
    });
    await answerWith(history, 1, second);

    expect(result.current.now).toBe(second);
    expect(result.current.graph).toBe(graph);
  });

  it('is the clock at the answer when the host names no instant, and is not moved by the graph of a time in the past', async () => {
    const { history, result } = mount();
    expect(result.current.now).toBe(instantFromMillis(Date.parse(NOW)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(result.current.now).toBe(instantFromMillis(Date.parse(NOW)));

    await answerWith(history, 0, undefined);
    const answered = instantFromMillis(Date.parse(NOW) + 5 * 60_000);
    expect(result.current.now).toBe(answered);

    act(() => {
      result.current.setAt(THEN);
    });
    await answerWith(history, 1, at('2026-12-03T12:00:00Z'));

    expect(result.current.now).toBe(answered);
  });
});

describe('what the strip is given', () => {
  it('is, once the graph is read, the stretches nobody observed and the changes in the range, with the times to step by', async () => {
    const { history, result } = mount();
    expect(result.current.axis).toEqual({ coverage: { kind: 'loading' }, changes: { kind: 'loading' } });
    await settle(history, 'neighbourhood', 0);

    await act(async () => {
      history.readsOf('coverage')[0]?.answer(coverageOf([{ from: at('2026-12-04T00:00:00Z'), to: at('2026-12-04T06:00:00Z') }]));
      history.readsOf('changes')[0]?.answer(changesOf([at('2026-12-04T10:00:00Z'), at('2026-12-04T11:00:00Z')]));
      await Promise.resolve();
    });

    const { coverage, changes } = result.current.axis;
    expect(coverage.kind === 'ready' && coverage.bands?.map((band) => band.kind)).toContain('not-observed');
    expect(changes.kind === 'ready' && changes.times).toHaveLength(2);
    expect(changes.kind === 'ready' && changes.density.reduce((total, bar) => total + bar.count, 0)).toBe(2);
  });

  it('says the changes were cut when the host has more of them than it answered, and draws no bars', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);

    await act(async () => {
      history.readsOf('changes')[0]?.answer(changesOf([at('2026-12-03T10:00:00Z')], { next: 'cursor-1' }));
      await Promise.resolve();
    });

    expect(result.current.axis.changes).toEqual({ kind: 'cut' });
  });

  it('says a read that failed, and asks again for both when told to', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    await act(async () => {
      history.readsOf('coverage')[0]?.fail(new Error('The coverage could not be read.'));
      await Promise.resolve();
    });
    expect(result.current.axis.coverage).toEqual({ kind: 'failed' });

    act(() => {
      result.current.retryAxis();
    });

    expect(history.readsOf('coverage')).toHaveLength(2);
    expect(history.readsOf('changes')).toHaveLength(2);
    expect(result.current.axis).toEqual({ coverage: { kind: 'loading' }, changes: { kind: 'loading' } });
  });

  it('offers a day only once the history is older than one, and shows all of the history until then, whatever was chosen', () => {
    const young = mount(at('2026-12-04T20:00:00Z'));
    const old = mount(at('2026-11-01T00:00:00Z'));

    expect(young.result.current).toMatchObject({ preset: 'all', presets: ['all'] });
    expect(old.result.current).toMatchObject({ preset: '24h', presets: ['24h', '7d', 'all'] });
    act(() => {
      old.result.current.setPreset('7d');
    });
    expect(old.result.current.preset).toBe('7d');
  });
});
