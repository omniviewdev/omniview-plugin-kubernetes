import { createHistoryDouble, type GraphHistoryChanges, type HistoryDouble } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { momentText } from './format';
import { topologyBanner } from './marks';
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
  const history = createHistoryDouble();
  const hook = renderHook(() => useTopology({ history: history.host, reference: POD_REFERENCE, historyStart, kindName }));
  return { history, ...hook };
}

const AROUND = neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]);

async function settle(history: HistoryDouble, operation: 'neighbourhood', index: number) {
  await act(async () => {
    history.readsOf(operation)[index]?.answer(AROUND);
    await Promise.resolve();
  });
}

const changesOf = (times: readonly string[], over: Partial<GraphHistoryChanges> = {}): GraphHistoryChanges => ({
  nodes: times.map((time) => ({ kind: 'modified' as const, at: time, atGap: '', resource: AROUND.nodes[0]?.resource as never })),
  edges: [],
  next: '',
  coverage: COVERAGE,
  truncation: COMPLETE,
  ...over,
});

describe('looking at the past', () => {
  it('asks for the graph as of the instant, keeps the graph before drawn while it reads, ends the read it replaces, and no longer follows the live state', async () => {
    const { history, result } = mount();
    await settle(history, 'neighbourhood', 0);
    expect(result.current).toMatchObject({ at: 'live', following: true, busy: false });

    act(() => {
      result.current.setAt(THEN);
    });

    expect(history.readsOf('neighbourhood')[1]?.request).toMatchObject({ at: THEN });
    expect(history.readsOf('neighbourhood')[0]?.aborted()).toBe(true);
    expect(result.current).toMatchObject({ at: THEN, following: false, busy: true });
    expect(result.current.graph.kind).toBe('ready');

    await settle(history, 'neighbourhood', 1);
    expect(result.current.busy).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(120_000);
      await Promise.resolve();
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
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

  it('is a starting graph while the host answers that it is not reading the kind, asks again with a longer wait each time, and keeps a graph that is drawn', async () => {
    const { history, result } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail({ code: 'UNAVAILABLE', title: 'Unavailable', message: 'Not read just now.' });
      await Promise.resolve();
    });
    expect(result.current.graph).toEqual({ kind: 'starting' });

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    await settle(history, 'neighbourhood', 1);
    expect(result.current.graph.kind).toBe('ready');

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    await act(async () => {
      history.readsOf('neighbourhood')[2]?.fail({ code: 'UNAVAILABLE', title: 'Unavailable', message: 'Not read just now.' });
      await Promise.resolve();
    });
    expect(result.current.graph.kind).toBe('ready');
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
