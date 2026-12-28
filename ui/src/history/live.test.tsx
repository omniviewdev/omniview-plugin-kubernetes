import type { DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import { expectNoProse } from '@omniviewdev/runtime/ui/testing';
import { ErrorTypes, type GraphActionRun, type GraphPageActionRunsResult, type GraphPageInfo, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { momentText } from './format';
import type { PageGraph } from './pageGraph';
import { createPageGraph, type PageGraphDouble, targetOf } from './testing';
import { CONFIG_MAP, COVERAGE, HISTORY_START, POD, POD_REFERENCE, at, coverageOf, infoOf, neighbourhoodOf, recordedOf, referenceOf, versionOf, versionsOf } from './testing';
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

/** The page: the tab of the object that is shown (or none), as the page draws it. */
function Page({ history, shown, reference = POD_REFERENCE, kind = 'Pod' }: { readonly history: PageGraph; readonly shown: 'history' | 'topology' | undefined; readonly reference?: ResourceReference; readonly kind?: string }) {
  const source = useHistoryTabs(sourceOf(), { graph: history, reference, name: reference.address.id, kind });
  const tab = shown === undefined ? undefined : source.view?.tabs[shown];
  return <div>{tab?.kind === 'custom' ? tab.content : null}</div>;
}

const mount = (history: PageGraphDouble, shown: 'history' | 'topology' | undefined) => render(<Page history={history.page} shown={shown} />);

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The host answers the read of `info` of that number. */
async function know(history: PageGraphDouble, index: number, info: GraphPageInfo) {
  await act(async () => {
    history.readsOf('info')[index]?.answer(info);
    await Promise.resolve();
  });
}

const RECORDING = infoOf([recordedOf(POD)]);

/** What the host says while it is clearing the history, and once it has: `cleared` is the instant the person chose it, and the start of the history is what it holds after. */
const clearingInfo = (clearing: boolean, historyStart = ''): GraphPageInfo => {
  const types = [recordedOf(POD, { state: clearing ? 'starting' : 'recording' })];
  return infoOf(types, { historyStart, recording: { connected: true, environment: !clearing, cleared: at('2026-12-05T00:00:00Z'), clearing, types, unrecordedRelationships: [] } });
};

const list = () => screen.queryByRole('listbox', { name: HISTORY.listLabel('web-7d9') });

/** The versions and the stretches of the History tab are answered, as the host would. */
async function load(history: PageGraphDouble, index: number) {
  await act(async () => {
    history.readsOf('history')[index]?.answer(versionsOf([versionOf({ from: at('2026-12-04T10:00:00Z') })]));
    history.readsOf('coverage')[index]?.answer(coverageOf());
    await Promise.resolve();
  });
}

describe('the page with the History tab shown', () => {
  it('asks the host what it records and reads the versions once, and makes no other call in ten minutes while the host says nothing changed', async () => {
    const history = createPageGraph();
    mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    expect(history.reads()).toHaveLength(3);

    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(3);
    expect(list()).toBeInTheDocument();
  });

  it('is not another object when the page renews its record: a new reference that names the same object reads nothing', async () => {
    const history = createPageGraph();
    const { rerender } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);

    for (let renewed = 0; renewed < 3; renewed += 1) {
      rerender(<Page history={history.page} shown="history" reference={{ ...POD_REFERENCE }} />);
    }
    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(3);
    expect(list()).toBeInTheDocument();
  });

  it('asks again for what the host says changed and for nothing else: what it records for a change in that, and the versions for a change in the history', async () => {
    const history = createPageGraph();
    mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);

    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('info')).toHaveLength(1);
    expect(history.readsOf('history')).toHaveLength(2);
    await load(history, 1);
    act(() => {
      history.change({ recording: true });
    });

    expect(history.readsOf('info')).toHaveLength(2);
    expect(history.readsOf('history')).toHaveLength(3);
  });

  it('holds no interest in the history of a tab that is not shown but the page\u2019s own, and reads the tab once when it is shown', async () => {
    const history = createPageGraph();
    const { rerender } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    // The page follows what the host records (`info`); the tab follows it too, and the changes around the Pod.
    expect(history.listening()).toEqual({ info: 2, changes: 1 });
    expect(history.following()).toEqual({ target: targetOf(history, POD_REFERENCE), up: 2, down: 2, limit: 1 });

    rerender(<Page history={history.page} shown={undefined} />);
    expect(history.listening()).toEqual({ info: 1, changes: 0 });
    act(() => {
      history.change({ data: true });
    });
    await pass(TEN_MINUTES);
    expect(history.readsOf('history')).toHaveLength(1);

    rerender(<Page history={history.page} shown="history" />);

    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
  });

  it('draws the stale mark and asks nothing while the host says the page is not told of changes, and no sentence stands on the page', async () => {
    const history = createPageGraph();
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

    // `info` alone is read again: it is what says why the page is not told.
    expect(history.reads()).toHaveLength(4);
    expect(history.readsOf('info')).toHaveLength(2);
    expect(screen.getByRole('img', { name: MARKS.notLive.label })).toBeInTheDocument();
    expectNoProse(container);
  });

  it('drops the list at once when the host says the history was cleared, asks nothing of it while it is being cleared, and reads it afresh when it has been', async () => {
    const history = createPageGraph();
    const { container } = mount(history, 'history');
    await know(history, 0, RECORDING);
    await load(history, 0);
    expect(list()).toBeInTheDocument();

    act(() => {
      history.change({ recording: true });
    });
    const inFlight = history.readsOf('history').length;
    await know(history, 1, clearingInfo(true));

    expect(list()).toBeNull();
    expect(screen.getByRole('img', { name: 'Clearing' })).toBeInTheDocument();
    expect(history.readsOf('history').slice(inFlight - 1).every((read) => read.aborted())).toBe(true);
    expectNoProse(container);
    act(() => {
      history.change({ data: true, recording: true });
    });
    await pass(TEN_MINUTES);
    const reads = history.readsOf('history').length;
    expect(reads).toBe(inFlight);

    await know(history, 2, clearingInfo(false, HISTORY_START));

    expect(screen.queryByRole('img', { name: 'Clearing' })).toBeNull();
    expect(list()).toBeNull();
    expect(history.readsOf('history')).toHaveLength(reads + 1);
    await load(history, reads);
    expect(list()).toBeInTheDocument();
  });
});

describe('Actions in a resource’s History tab', () => {
  const reference = { ...POD_REFERENCE, incarnation: 'uid-1' };
  const first: GraphActionRun = {
    runID: 'run-1', actionID: 'restart', actorKind: 'person', sessionLabel: '',
    started: at('2026-12-04T10:00:00Z'), finished: at('2026-12-04T10:00:37Z'),
    outcome: 'succeeded', role: 'target', disposition: '', incomplete: false,
  };

  async function answer(history: PageGraphDouble, index: number, page: Pick<GraphPageActionRunsResult, 'runs' | 'next'> & { readonly skipped?: GraphPageActionRunsResult['skipped'] }) {
    await act(async () => {
      history.readsOf('actionRuns')[index]?.answer({ skipped: [], ...page });
    });
  }

  const actions = () => within(screen.getByRole('region', { name: 'Actions' }));

  it('draws the title of a run, the id of one it has none for, and says where an action is no longer offered', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, {
      runs: [
        { ...first, title: 'Restart' },
        { ...first, runID: 'run-2', actionID: 'drain', removed: true },
        { ...first, runID: 'run-3', actionID: 'cordon' },
        { ...first, runID: 'run-4', title: '<img src="x">' },
      ],
      next: '',
    });

    expect(actions().getByText('Restart')).toBeInTheDocument();
    expect(actions().queryByText('restart')).not.toBeInTheDocument();
    expect(actions().getByText('drain (no longer offered)')).toBeInTheDocument();
    expect(actions().getByText('cordon')).toBeInTheDocument();
    expect(actions().getByText('<img src="x">')).toBeInTheDocument();
    expect(actions().queryByRole('img')).not.toBeInTheDocument();
  });

  it('uses the replacement Pod UID and discards an old page at the same address', async () => {
    const history = createPageGraph();
    const { rerender } = render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    expect(history.readsOf('actionRuns')[0]?.request).toEqual({ target: targetOf(history, reference) });
    await answer(history, 0, { runs: [first], next: 'old-cursor' });

    rerender(<Page history={history.page} shown="history" reference={{ ...reference }} />);
    expect(history.readsOf('actionRuns')).toHaveLength(1);
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    const oldPage = history.readsOf('actionRuns')[1];
    expect(oldPage?.request).toEqual({ target: targetOf(history, reference), cursor: 'old-cursor' });

    const replacement = { ...reference, incarnation: 'uid-2' };
    rerender(<Page history={history.page} shown="history" reference={replacement} />);
    expect(oldPage?.aborted()).toBe(true);
    expect(actions().queryByText('restart')).not.toBeInTheDocument();
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, replacement) });
    await answer(history, 1, { runs: [{ ...first, actionID: 'old-action' }], next: '' });
    await answer(history, 2, { runs: [{ ...first, actionID: 'new-action' }], next: '' });

    expect(actions().getByText('new-action')).toBeInTheDocument();
    expect(actions().queryByText('old-action')).not.toBeInTheDocument();
  });

  it('keeps versions available without an Actions UID', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={POD_REFERENCE} />);
    await know(history, 0, RECORDING);
    await load(history, 0);

    expect(list()).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Actions' })).not.toBeInTheDocument();
    expect(history.readsOf('actionRuns')).toHaveLength(0);
  });

  it('reaches page three under repeated commits and refreshes only on request', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'original-cursor' });

    act(() => history.change({ record: true }));
    await pass(TEN_MINUTES);
    expect(history.readsOf('actionRuns')).toHaveLength(1);
    act(() => {
      history.change({ data: true });
      history.change({ data: true });
      history.change({ data: true });
    });
    expect(history.readsOf('actionRuns')[1]?.request).toEqual({ target: targetOf(history, reference) });
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    expect(history.readsOf('actionRuns')).toHaveLength(2);

    await answer(history, 1, { runs: [first], next: 'cursor-2' });
    const secondPage = history.readsOf('actionRuns')[2];
    expect(secondPage?.request).toEqual({ target: targetOf(history, reference), cursor: 'cursor-2' });
    act(() => history.change({ data: true }));
    expect(secondPage?.aborted()).toBe(false);
    await answer(history, 2, { runs: [{ ...first, runID: 'run-2', actionID: 'older-action' }], next: 'cursor-3' });
    expect(history.readsOf('actionRuns')).toHaveLength(3);
    expect(actions().getByText('older-action')).toBeInTheDocument();

    act(() => history.change({ data: true }));
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    expect(history.readsOf('actionRuns')[3]?.request).toEqual({ target: targetOf(history, reference), cursor: 'cursor-3' });
    act(() => history.change({ data: true }));
    await answer(history, 3, { runs: [{ ...first, runID: 'run-3', actionID: 'oldest-action' }], next: '' });
    expect(history.readsOf('actionRuns')).toHaveLength(4);
    expect(actions().getByText('older-action')).toBeInTheDocument();
    expect(actions().getByText('oldest-action')).toBeInTheDocument();

    fireEvent.click(actions().getByRole('button', { name: 'Refresh actions' }));
    expect(history.readsOf('actionRuns')[4]?.request).toEqual({ target: targetOf(history, reference) });
    await answer(history, 4, { runs: [{ ...first, actionID: 'committed-action' }], next: '' });
    expect(actions().getByText('committed-action')).toBeInTheDocument();
    expect(actions().queryByText('oldest-action')).not.toBeInTheDocument();
    expect(actions().queryByRole('button', { name: 'Refresh actions' })).not.toBeInTheDocument();
  });

  it('marks the list partial while any page of it left a connection out, and not otherwise', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    const mark = () => actions().queryByRole('img', { name: MARKS.partial.label });
    await know(history, 0, RECORDING);

    await answer(history, 0, { runs: [first], next: 'cursor-2' });
    expect(mark()).not.toBeInTheDocument();

    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    await answer(history, 1, { runs: [{ ...first, runID: 'run-2', actionID: 'older-action' }], next: '', skipped: [{ plugin: 'example', connection: 'north', reason: 'notConnected' }] });
    expect(mark()).toBeInTheDocument();
    expect(actions().getByText('older-action')).toBeInTheDocument();

    act(() => history.change({ data: true }));
    fireEvent.click(actions().getByRole('button', { name: 'Refresh actions' }));
    await answer(history, 2, { runs: [first], next: '' });
    expect(mark()).not.toBeInTheDocument();
  });

  it('shows a completed empty result while a trailing refresh is pending', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    expect(actions().queryByText('No recorded actions')).not.toBeInTheDocument();

    act(() => history.change({ data: true }));
    await answer(history, 0, { runs: [], next: '' });

    expect(actions().getByText('No recorded actions')).toBeInTheDocument();
    expect(actions().getByRole('status')).toHaveTextContent('Refreshing actions');
    await answer(history, 1, { runs: [], next: '' });
    expect(actions().getByText('No recorded actions')).toBeInTheDocument();
    expect(actions().queryByRole('status')).not.toBeInTheDocument();
  });

  const cleared = infoOf([recordedOf(POD)], { recording: { connected: true, environment: true, cleared: at('2026-12-05T00:00:00Z'), types: [recordedOf(POD)], unrecordedRelationships: [] } });

  /** The page with its Actions, the followed changes and `info` not yet answered. */
  async function listed(next: string) {
    const history = createPageGraph();
    const view = render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next });
    return { history, ...view };
  }

  it('takes the first answer of the followed info as what there was, and drops nothing for it', async () => {
    const { history } = await listed('cursor');
    act(() => history.live(false, 'changes'));

    act(() => history.change({ info: RECORDING }));

    expect(actions().getByText('restart')).toBeInTheDocument();
    expect(history.readsOf('actionRuns')).toHaveLength(1);
  });

  it('keeps the loaded pages when the followed info is answered again and records the same, as when a hidden window is shown', async () => {
    const { history } = await listed('cursor');
    act(() => history.change({ info: RECORDING }));
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    await answer(history, history.readsOf('actionRuns').length - 1, { runs: [{ ...first, runID: 'run-2', actionID: 'older-action' }], next: '' });
    const reads = history.readsOf('actionRuns').length;

    act(() => history.change({ info: { ...RECORDING } }));

    expect(actions().getByText('older-action')).toBeInTheDocument();
    expect(history.readsOf('actionRuns')).toHaveLength(reads);
  });

  it('reads again, live or not, when the history was cleared', async () => {
    const { history } = await listed('');
    act(() => history.change({ info: RECORDING }));
    act(() => history.live(false, 'changes'));

    act(() => history.change({ info: cleared }));

    expect(actions().queryByText('restart')).not.toBeInTheDocument();
    expect(history.readsOf('actionRuns')).toHaveLength(2);
    await answer(history, 1, { runs: [], next: '' });
    expect(actions().getByText('No recorded actions')).toBeInTheDocument();
  });

  it('asks the host for a refused view of the changes again each time what it records moves, and not otherwise', async () => {
    const { history } = await listed('');
    act(() => history.change({ recording: true }));
    expect(history.asked()).toBe(0);
    act(() => history.refuse(true));
    act(() => history.change({ data: true }));
    expect(history.asked()).toBe(0);

    act(() => history.change({ recording: true }));
    const once = history.asked();
    expect(once).toBeGreaterThan(0);
    await pass(TEN_MINUTES);
    expect(history.asked()).toBe(once);
    act(() => history.refuse(false));
    act(() => history.change({ recording: true }));
    expect(history.asked()).toBe(once);
  });

  it('drops rows and aborts a refresh when recording changes', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'old-cursor' });
    act(() => history.change({ info: RECORDING }));
    act(() => history.change({ data: true }));

    const outdated = history.readsOf('actionRuns')[1];
    expect(actions().getByText('restart')).toBeInTheDocument();
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    act(() => history.change({ info: cleared }));
    expect(outdated?.aborted()).toBe(true);
    await act(async () => {
      outdated?.answer({ runs: [{ ...first, actionID: 'old-recording' }], next: '', skipped: [] });
    });

    expect(actions().queryByRole('list')).not.toBeInTheDocument();
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, reference) });
    await answer(history, 2, { runs: [{ ...first, actionID: 'new-recording' }], next: 'new-cursor' });
    expect(actions().getByText('new-recording')).toBeInTheDocument();
    expect(history.readsOf('actionRuns')).toHaveLength(3);
  });

  it('drops older pages immediately when recording changes during deferred refresh', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'cursor' });
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    await answer(history, 1, { runs: [{ ...first, runID: 'run-2', actionID: 'older-action' }], next: '' });

    act(() => history.change({ info: RECORDING }));
    act(() => history.change({ data: true }));
    expect(actions().getByRole('button', { name: 'Refresh actions' })).toBeInTheDocument();
    act(() => history.change({ info: cleared }));
    expect(actions().queryByRole('list')).not.toBeInTheDocument();
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, reference) });

    await know(history, 1, clearingInfo(true));
    expect(history.readsOf('actionRuns')[2]?.aborted()).toBe(true);
    expect(screen.queryByRole('region', { name: 'Actions' })).not.toBeInTheDocument();
  });

  it('retains rows after a transient refresh failure and retries from page one', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'cursor' });

    act(() => history.change({ data: true }));
    await act(async () => {
      history.readsOf('actionRuns')[1]?.fail(new Error('Refresh failed'));
    });
    expect(actions().getByText('restart')).toBeInTheDocument();
    expect(actions().getByRole('alert')).toHaveTextContent('Couldn’t refresh actions');
    expect(actions().getByRole('button', { name: 'Load more actions' })).toBeInTheDocument();
    fireEvent.click(actions().getByRole('button', { name: 'Retry refresh' }));
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, reference) });

    await answer(history, 2, { runs: [{ ...first, actionID: 'committed-action' }], next: '' });
    expect(actions().getByText('committed-action')).toBeInTheDocument();
    expect(actions().queryByText('restart')).not.toBeInTheDocument();
    expect(actions().queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps loaded actions if the next page fails and retries the same cursor', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'cursor' });
    fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    await act(async () => {
      history.readsOf('actionRuns')[1]?.fail(new Error('Action page failed'));
    });

    expect(actions().getByText('restart')).toBeInTheDocument();
    expect(actions().getByRole('alert')).toHaveTextContent('Couldn’t load more actions');
    fireEvent.click(actions().getByRole('button', { name: HISTORY.retry }));
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, reference), cursor: 'cursor' });
    await answer(history, 2, { runs: [], next: '' });

    expect(actions().getByText('restart')).toBeInTheDocument();
    expect(actions().queryByRole('alert')).not.toBeInTheDocument();
    expect(actions().queryByRole('button')).not.toBeInTheDocument();
  });

  const expiredCredential = { type: ErrorTypes.RESOURCE_UNAUTHORIZED, status: 401, title: 'Authentication required', detail: 'private resource name' };
  it.each([
    { name: 'pagination with 403', more: true, error: { code: 'FORBIDDEN', title: 'Access denied', message: 'private resource name' } },
    { name: 'pagination with 401', more: true, error: expiredCredential },
    { name: 'refresh with 401', more: false, error: expiredCredential },
  ])('drops loaded actions after denied $name', async ({ error, more }) => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await answer(history, 0, { runs: [first], next: 'old-cursor' });

    if (more) {
      fireEvent.click(actions().getByRole('button', { name: 'Load more actions' }));
    } else {
      act(() => history.change({ data: true }));
    }
    await act(async () => {
      history.readsOf('actionRuns')[1]?.fail(error);
    });

    expect(actions().queryByText('restart')).not.toBeInTheDocument();
    expect(actions().getByRole('alert')).toHaveTextContent('Couldn’t load actions');
    expect(actions().queryByText(/private resource name/u)).not.toBeInTheDocument();
    fireEvent.click(actions().getByRole('button', { name: HISTORY.retry }));
    expect(history.readsOf('actionRuns')[2]?.request).toEqual({ target: targetOf(history, reference) });
  });

  it('shows actors, terminal time, and uncertain or incomplete effects for a generic resource even when versions fail', async () => {
    const history = createPageGraph();
    const selected = { ...referenceOf(CONFIG_MAP, 'config'), incarnation: 'config-uid' };
    render(<Page history={history.page} shown="history" kind="ConfigMap" reference={selected} />);
    await know(history, 0, infoOf([recordedOf(CONFIG_MAP)]));
    expect(history.readsOf('actionRuns')[0]?.request).toEqual({ target: targetOf(history, selected) });
    await act(async () => {
      history.readsOf('history')[0]?.fail(new Error('Failed to read versions'));
      history.readsOf('coverage')[0]?.answer(coverageOf());
    });
    await answer(history, 0, {
      next: '',
      runs: [
        { ...first, actionID: 'update-config', actorKind: 'agent', sessionLabel: 'a1b2c3d4', role: 'affected', disposition: 'uncertain', incomplete: true, outcome: 'unknown' },
        { ...first, runID: 'run-2', actionID: 'delete-config', outcome: 'denied' },
      ],
    });

    const agent = within(actions().getAllByRole('listitem')[0]!);
    expect(agent.getByText('update-config')).toBeInTheDocument();
    expect(agent.getByText('Agent a1b2c3d4')).toBeInTheDocument();
    expect(agent.getByText(momentText(first.finished))).toBeInTheDocument();
    expect(agent.queryByText(momentText(first.started))).not.toBeInTheDocument();
    expect(agent.getByText('Unknown')).toBeInTheDocument();
    expect(agent.getByText('Uncertain effect')).toBeInTheDocument();
    expect(agent.getByText('Incomplete record')).toBeInTheDocument();

    const person = within(actions().getAllByRole('listitem')[1]!);
    expect(person.getByText('Person')).toBeInTheDocument();
    expect(person.getByText('Denied')).toBeInTheDocument();
    expect(person.queryByText('Uncertain effect')).not.toBeInTheDocument();
    expect(person.queryByText('Incomplete record')).not.toBeInTheDocument();
  });

  it('keeps version results when Actions fails and does not expose the denial reason', async () => {
    const history = createPageGraph();
    render(<Page history={history.page} shown="history" reference={reference} />);
    await know(history, 0, RECORDING);
    await load(history, 0);
    await act(async () => {
      history.readsOf('actionRuns')[0]?.fail(new Error('DENIED: private resource name'));
    });

    expect(list()).toBeInTheDocument();
    expect(actions().getByRole('alert')).toHaveTextContent('Couldn’t load actions');
    expect(screen.queryByText(/private resource name/u)).not.toBeInTheDocument();
    fireEvent.click(actions().getByRole('button', { name: HISTORY.retry }));
    await answer(history, 1, { runs: [], next: '' });

    expect(list()).toBeInTheDocument();
    expect(actions().getByText('No recorded actions')).toBeInTheDocument();
  });
});

describe('the page with the Topology tab shown', () => {
  const settle = async (history: PageGraphDouble) => {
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
    const history = createPageGraph();
    mount(history, 'topology');
    await know(history, 0, RECORDING);
    await settle(history);
    expect(history.reads()).toHaveLength(4);

    await pass(TEN_MINUTES);

    expect(history.reads()).toHaveLength(4);
  });

  it('is dropped at once when the host says the history was cleared, with its range, and asks for it afresh, from the start the history holds now, when it has been cleared', async () => {
    const history = createPageGraph();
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
