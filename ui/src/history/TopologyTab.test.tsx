import { createHistoryDouble, type GraphHistoryNeighbourhood, type HistoryDouble } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Followed } from './recording';
import { COVERAGE, DEPLOYMENT, DEPLOYMENT_REFERENCE, POD, POD_REFERENCE, REPLICA_SET, coverageOf, neighbourhoodOf, referenceOf } from './testing';
import { TopologyTab } from './TopologyTab';
import { HISTORY, TOPOLOGY } from './words';

// The Topology tab through the runtime's test double. What is under test is what a person is told: the resources around the object and how many, a read that failed or was cut, part of the history that was not observed, an object with
// nothing around it, and that the graph follows the live state. The time strip's own behaviour is the kit's; what the tab gives it is tested with the hook (`useTopology.test.tsx`).

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

const SET_REFERENCE = referenceOf(REPLICA_SET, 'web-7d');

const AROUND = (over: Partial<GraphHistoryNeighbourhood> = {}) =>
  neighbourhoodOf(
    [
      { reference: POD_REFERENCE, depth: 0 },
      { reference: SET_REFERENCE, depth: -1 },
      { reference: DEPLOYMENT_REFERENCE, depth: -2 },
    ],
    [
      { source: 1, target: 0, type: 'owns' },
      { source: 2, target: 1, type: 'owns' },
    ],
    over,
  );

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(over: { readonly followed?: Followed; readonly show?: Parameters<typeof createHistoryDouble>[0] } = {}) {
  const history = createHistoryDouble(over.show);
  const view = render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={over.followed ?? FOLLOWED} name="web-7d9" historyStart={COVERAGE.historyStart} />);
  return { history, ...view };
}

async function answer(history: HistoryDouble, read: GraphHistoryNeighbourhood = AROUND(), index = 0) {
  await act(async () => {
    history.readsOf('neighbourhood')[index]?.answer(read);
    await Promise.resolve();
  });
}

describe('what the tab asks', () => {
  it('asks for the resources around the object, live, two relationships each way and at most sixty of them', () => {
    const { history } = mount();

    const [read] = history.readsOf('neighbourhood');

    expect(read?.request).toEqual({ reference: POD_REFERENCE, up: 2, down: 2, maxNodes: 60 });
  });

  it('asks what the strip needs once it knows which populations are in view: the stretches observed, and the changes, for the range it draws', async () => {
    const { history } = mount();
    expect(history.readsOf('coverage')).toHaveLength(0);

    await answer(history);

    const [coverage] = history.readsOf('coverage');
    const [changes] = history.readsOf('changes');
    expect(coverage?.request.units).toEqual([
      { type: POD, scope: [{ dimension: 'namespace', value: 'shop' }] },
      { type: REPLICA_SET, scope: [{ dimension: 'namespace', value: 'shop' }] },
      { type: DEPLOYMENT, scope: [{ dimension: 'namespace', value: 'shop' }] },
    ].slice(0, 3));
    expect(coverage?.request.from).toBe(changes?.request.from);
    expect(changes?.request).toMatchObject({ reference: POD_REFERENCE, up: 2, down: 2, limit: 500 });
  });

  it('ends what it asked when the page goes', async () => {
    const { history, unmount } = mount();
    await answer(history);

    unmount();

    expect(history.readsOf('coverage')[0]?.aborted()).toBe(true);
    expect(history.readsOf('changes')[0]?.aborted()).toBe(true);
  });

  it('follows the live state: it asks again every thirty seconds, and each read that is replaced ends', async () => {
    const { history } = mount();
    await answer(history);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    expect(history.readsOf('neighbourhood')[0]?.aborted()).toBe(true);
    expect(history.readsOf('neighbourhood')[1]?.request).toEqual(history.readsOf('neighbourhood')[0]?.request);
  });
});

describe('what the tab draws', () => {
  it('draws the resources around the object on a canvas that has a name, and says how many resources and relationships there are', async () => {
    const { history } = mount();
    await answer(history);

    expect(screen.getByLabelText(TOPOLOGY.canvas('web-7d9'))).toBeInTheDocument();
    expect(screen.getByText(TOPOLOGY.status(3, 2))).toBeInTheDocument();
  });

  it('says a read that could not be done, with a retry that asks again', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(new Error('The neighbourhood could not be read.'));
      await Promise.resolve();
    });

    expect(screen.getByText(TOPOLOGY.loadingFailed.title)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('says an object with nothing around it as that, and says so when part of the history was not observed, so there may be', async () => {
    const lone = neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]);
    const { history, unmount } = mount();
    await answer(history, lone);
    expect(screen.getByText(TOPOLOGY.empty.hint)).toBeInTheDocument();
    unmount();

    const partial = mount();
    await answer(partial.history, neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }], [], { coverage: { ...COVERAGE, partial: true } }));

    expect(screen.getByText(TOPOLOGY.empty.partial)).toBeInTheDocument();
  });

  it('says what makes the graph less than the whole truth: part of it not observed at this time, a kind listed scope by scope, and cut by a bound', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, partial: true } });
    await answer(history, AROUND({ coverage: { ...COVERAGE, partial: true }, truncation: { truncated: true, causes: ['nodes'] } }));

    expect(screen.getByText(TOPOLOGY.banners.partial.title)).toBeInTheDocument();
    expect(screen.getByText(TOPOLOGY.banners.scopes.title)).toBeInTheDocument();
    expect(screen.getByText(TOPOLOGY.banners.cut.title)).toBeInTheDocument();
  });

  it('says neither that part of it was not observed nor that the kind is listed scope by scope when everything around the object was observed and the kind is listed whole', async () => {
    const { history } = mount();
    await answer(history, AROUND());

    expect(screen.queryByText(TOPOLOGY.banners.partial.title)).toBeNull();
    expect(screen.queryByText(TOPOLOGY.banners.scopes.title)).toBeNull();
  });

  it('says a read that only stopped at its depth as that, an info and not a read that was cut', async () => {
    const { history } = mount();
    await answer(history, AROUND({ truncation: { truncated: true, causes: ['depth'] } }));

    expect(screen.getByText(TOPOLOGY.banners.depth.title)).toBeInTheDocument();
    expect(screen.queryByText(TOPOLOGY.banners.cut.title)).toBeNull();
  });

  it('says the changes of the strip could not be read, with a retry that asks again', async () => {
    const { history } = mount();
    await answer(history);
    await act(async () => {
      history.readsOf('coverage')[0]?.answer(coverageOf());
      history.readsOf('changes')[0]?.fail(new Error('The changes could not be read.'));
      await Promise.resolve();
    });

    expect(screen.getByText(TOPOLOGY.banners.changes.title)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: TOPOLOGY.banners.retry }));

    expect(history.readsOf('changes')).toHaveLength(2);
  });
});

describe('the way to the Graph page', () => {
  it('opens the object as it is now', async () => {
    const { history } = mount();
    await answer(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(history.shown()).toEqual([{ reference: POD_REFERENCE }]);
  });

  it('says why the Graph page did not open when the host would not', async () => {
    const { history } = mount({ show: () => ({ ok: false, reason: 'The Graph page is not available in this window.' }) });
    await answer(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(screen.getByText(HISTORY.openFailed('The Graph page is not available in this window.'))).toBeInTheDocument();
  });
});
