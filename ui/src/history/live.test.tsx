import type { ContextV1, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import { createHistoryDouble, type HistoryDouble, type HistoryHostV1, type HistoryInfoV1, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { expectNoProse } from '../contract/prose';

import { COVERAGE, HISTORY_START, POD, POD_REFERENCE, at, coverageOf, infoOf, neighbourhoodOf, recordedOf, versionOf, versionsOf } from './testing';
import { useHistoryTabs } from './useHistoryTabs';
import { HISTORY, MARKS } from './words';

// The page and its tabs together, over a handle that counts what it is asked: how the history is followed from the page that holds the tabs. What is under test is what the host's signals do to the whole: nothing is asked for time passing, one more
// read is asked for any number of changes that came while one was out, a tab that is not shown holds no interest, and a history that was cleared is dropped at once, whatever the tabs were showing, and is read afresh when it has been cleared.

const TEN_MINUTES = 10 * 60_000;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const OVERVIEW = { kind: 'custom', content: 'overview' } as const;

const sourceOf = (): DetailSource => ({ state: { kind: 'ready' }, view: { tabs: { overview: OVERVIEW } }, refreshing: false, refresh: async () => undefined });

const contextOf = (history: HistoryHostV1): ContextV1 => ({ plugin: 'kubernetes', route: { page: 'pod', connection: 'north', params: { namespace: 'shop', name: 'web-7d9' } }, history });

/** The page: the tab of the object that is shown (or none), as the page draws it. */
function Page({ history, shown, reference = POD_REFERENCE }: { readonly history: HistoryHostV1; readonly shown: 'history' | 'topology' | undefined; readonly reference?: ResourceReference }) {
  const source = useHistoryTabs(sourceOf(), { context: contextOf(history), reference, name: 'web-7d9', kind: 'Pod' });
  const tab = shown === undefined ? undefined : source.view?.tabs[shown];
  return <div>{tab?.kind === 'custom' ? tab.content : null}</div>;
}

const mount = (history: HistoryDouble, shown: 'history' | 'topology' | undefined) => render(<Page history={history.host} shown={shown} />);

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The host answers the read of `info` of that number. */
async function know(history: HistoryDouble, index: number, info: HistoryInfoV1) {
  await act(async () => {
    history.readsOf('info')[index]?.answer(info);
    await Promise.resolve();
  });
}

const RECORDING = infoOf([recordedOf(POD)]);

/** What the host says while it is clearing the history, and once it has: `cleared` is the instant the person chose it, and the start of the history is what it holds after. */
const clearingInfo = (clearing: boolean, historyStart = ''): HistoryInfoV1 => {
  const types = [recordedOf(POD, { state: clearing ? 'starting' : 'recording' })];
  return infoOf(types, { historyStart, recording: { connected: true, environment: !clearing, cleared: at('2026-12-05T00:00:00Z'), clearing, types, unrecordedRelationships: [] } });
};

const list = () => screen.queryByRole('listbox', { name: HISTORY.listLabel('web-7d9') });

/** The versions and the stretches of the History tab are answered, as the host would. */
async function load(history: HistoryDouble, index: number) {
  await act(async () => {
    history.readsOf('versions')[index]?.answer(versionsOf([versionOf({ from: at('2026-12-04T10:00:00Z') })]));
    history.readsOf('coverage')[index]?.answer(coverageOf());
    await Promise.resolve();
  });
}

describe('the page with the History tab shown', () => {
  it('asks the host what it records and reads the versions once, and makes no other call in ten minutes while the host says nothing changed', async () => {
    const history = createHistoryDouble();
    mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    expect(history.reads()).toHaveLength(3);

    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(3);
    expect(list()).toBeInTheDocument();
  });

  it('is not another object when the page renews its record: a new reference that names the same object reads nothing', async () => {
    const history = createHistoryDouble();
    const { rerender } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);

    for (let renewed = 0; renewed < 3; renewed += 1) {
      rerender(<Page history={history.host} shown="history" reference={{ ...POD_REFERENCE }} />);
    }
    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(3);
    expect(list()).toBeInTheDocument();
  });

  it('asks again for what the host says changed and for nothing else: what it records for a change in that, and the versions for a change in the history', async () => {
    const history = createHistoryDouble();
    mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);

    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('info')).toHaveLength(1);
    expect(history.readsOf('versions')).toHaveLength(2);
    await load(history, 1);
    act(() => {
      history.change({ recording: true });
    });

    expect(history.readsOf('info')).toHaveLength(2);
    expect(history.readsOf('versions')).toHaveLength(3);
  });

  it('holds no interest in the history of a tab that is not shown but the page\u2019s own, and reads the tab once when it is shown', async () => {
    const history = createHistoryDouble();
    const { rerender } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    // The page follows what the host records (one interest, one liveness), and the tab follows the versions (the same) and draws whether it is live (one more liveness).
    expect(history.listening()).toEqual({ changes: 2, live: 3 });

    rerender(<Page history={history.host} shown={undefined} />);
    expect(history.listening()).toEqual({ changes: 1, live: 1 });
    act(() => {
      history.change({ data: true });
    });
    await pass(TEN_MINUTES);
    expect(history.readsOf('versions')).toHaveLength(1);

    rerender(<Page history={history.host} shown="history" />);

    expect(history.readsOf('versions')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
  });

  it('draws the stale mark and asks nothing while the host says the page is not told of changes, and no sentence stands on the page', async () => {
    const history = createHistoryDouble();
    const { container } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);

    act(() => {
      history.live(false);
    });
    act(() => {
      history.change({ data: true, recording: true });
    });
    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(3);
    expect(screen.getByRole('img', { name: MARKS.notLive.label })).toBeInTheDocument();
    expectNoProse(container);
  });

  it('drops the list at once when the host says the history was cleared, asks nothing of it while it is being cleared, and reads it afresh when it has been', async () => {
    const history = createHistoryDouble();
    const { container } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    expect(list()).toBeInTheDocument();

    act(() => {
      history.change({ recording: true });
    });
    const inFlight = history.readsOf('versions').length;
    await know(history, 1, clearingInfo(true));

    expect(list()).toBeNull();
    expect(screen.getByRole('img', { name: 'Clearing' })).toBeInTheDocument();
    expect(history.readsOf('versions').slice(inFlight - 1).every((read) => read.aborted())).toBe(true);
    expectNoProse(container);
    act(() => {
      history.change({ data: true, recording: true });
    });
    await pass(TEN_MINUTES);
    const reads = history.readsOf('versions').length;
    expect(reads).toBe(inFlight);

    await know(history, 2, clearingInfo(false, HISTORY_START));

    expect(screen.queryByRole('img', { name: 'Clearing' })).toBeNull();
    expect(list()).toBeNull();
    expect(history.readsOf('versions')).toHaveLength(reads + 1);
    await load(history, reads);
    expect(list()).toBeInTheDocument();
  });
});

describe('the page with the Topology tab shown', () => {
  const settle = async (history: HistoryDouble) => {
    await act(async () => {
      history.readsOf('neighbourhood').at(-1)?.answer(neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]));
      await Promise.resolve();
    });
    await act(async () => {
      for (const read of history.readsOf('coverage')) {
        read.answer(coverageOf());
      }

      for (const read of history.readsOf('changes')) {
        read.answer({ nodes: [], edges: [], next: '', coverage: COVERAGE, truncation: { truncated: false, causes: [] } });
      }

      await Promise.resolve();
    });
  };

  it('asks for the graph and the strip once, and makes no other call in ten minutes while the host says nothing changed', async () => {
    const history = createHistoryDouble();
    mount(history, 'topology');
    await know(history, 0, RECORDING);
    await settle(history);
    expect(history.reads()).toHaveLength(4);

    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(4);
  });

  it('is dropped at once when the host says the history was cleared, with its range, and asks for it afresh, from the start the history holds now, when it has been cleared', async () => {
    const history = createHistoryDouble();
    mount(history, 'topology');
    await know(history, 0, RECORDING);
    await settle(history);
    expect(history.readsOf('coverage')[0]?.request.from).toBe(at('2026-12-04T00:00:00Z'));

    act(() => {
      history.change({ recording: true });
    });
    await know(history, 1, clearingInfo(true));
    expect(screen.getByRole('img', { name: 'Clearing' })).toBeInTheDocument();
    expect(screen.queryByText(/Not read/)).toBeNull();
    act(() => {
      history.change({ recording: true });
    });
    const started = at('2026-12-04T23:55:00Z');
    await know(history, 2, clearingInfo(false, started));

    expect(screen.queryByRole('img', { name: 'Clearing' })).toBeNull();
    await settle(history);
    // The strip begins a little before the start of the history, as the kit draws it: minutes before the new start, not the day before it that the old range began at.
    const from = BigInt(history.readsOf('coverage').at(-1)?.request.from ?? '0');
    expect(from).toBeGreaterThan(BigInt(at('2026-12-04T23:50:00Z')));
    expect(from).toBeLessThanOrEqual(BigInt(started));
  });
});
