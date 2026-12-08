import { createHistoryDouble, type GraphHistoryNeighbourhood, type HistoryDouble } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { expectNoProse } from '../contract/prose';

import type { Followed } from './recording';
import { COVERAGE, DEPLOYMENT, DEPLOYMENT_REFERENCE, POD, POD_REFERENCE, REPLICA_SET, coverageOf, neighbourhoodOf, referenceOf } from './testing';
import { TopologyTab } from './TopologyTab';
import { HISTORY, MARKS, TOPOLOGY } from './words';

// The Topology tab through the runtime's test double. What is under test is what a person sees: the resources around the object and how many, as counts with a glyph; a read that failed or was cut; part of the history that was not observed,
// as a mark with a name; an object with nothing around it; that the graph follows the live state; the one banner for the past; and that no sentence stands on the page. The words are the names and the tips of the marks.

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

const SET_REFERENCE = referenceOf(REPLICA_SET, 'web-7d');

const UNAVAILABLE = { code: 'UNAVAILABLE', title: 'Unavailable', message: 'The history of this kind is not being read just now.' };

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

/** The banners that are on the page. */
const banners = () => document.querySelectorAll('[data-ov-part="notice"]');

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
    ]);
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
  it('draws the resources around the object on a canvas that has a name, and counts the resources and the relationships with a glyph each', async () => {
    const { history } = mount();
    await answer(history);

    expect(screen.getByLabelText(TOPOLOGY.canvas('web-7d9'))).toBeInTheDocument();
    expect(screen.getByRole('img', { name: `${TOPOLOGY.counts.resources.label}: 3` }).textContent).toBe('3');
    expect(screen.getByRole('img', { name: `${TOPOLOGY.counts.relationships.label}: 2` }).textContent).toBe('2');
  });

  it('draws a read that could not be done as a title and a retry that asks again, with no sentence about it', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(new Error('The neighbourhood could not be read.'));
      await Promise.resolve();
    });

    expect(screen.getByText(TOPOLOGY.loadingFailed)).toBeInTheDocument();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('draws an object with nothing around it as that, and marks it as partial when part of the history was not observed, so there may be', async () => {
    const lone = neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]);
    const { history, unmount } = mount();
    await answer(history, lone);
    expect(screen.getByText(TOPOLOGY.empty)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: MARKS.partial.label })).toBeNull();
    unmount();

    const partial = mount();
    await answer(partial.history, neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }], [], { coverage: { ...COVERAGE, partial: true } }));

    expect(screen.getByText(TOPOLOGY.empty)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: MARKS.partial.label }).getAttribute('data-ov-tone')).toBe('warning');
  });

  it('marks what makes the graph less than the whole truth: part of it not observed and a kind listed scope by scope as one partial mark with both sentences, and the plus of a count that a bound cut', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, partial: true } });
    await answer(history, AROUND({ coverage: { ...COVERAGE, partial: true }, truncation: { truncated: true, causes: ['nodes'] } }));

    const partial = screen.getByRole('img', { name: MARKS.partial.label });
    expect(partial.getAttribute('data-ov-tip')).toBe(`${MARKS.partial.label}\n${TOPOLOGY.reasons.partial} ${TOPOLOGY.reasons.scopes}`);
    const cut = screen.getByRole('img', { name: `${TOPOLOGY.counts.resources.label}: 3 or more` });
    expect(cut.textContent).toBe('3+');
    expect(cut.getAttribute('data-ov-tone')).toBe('warning');
    expect(cut.getAttribute('data-ov-tip')).toContain(TOPOLOGY.counts.resources.cut);
    expect(banners()).toHaveLength(0);
  });

  it('marks nothing as partial and nothing as cut when everything around the object was observed and the kind is listed whole', async () => {
    const { history } = mount();
    await answer(history, AROUND());

    expect(screen.queryByRole('img', { name: MARKS.partial.label })).toBeNull();
    expect(screen.queryByRole('img', { name: /or more/ })).toBeNull();
  });

  it('counts a read that only stopped at its depth with a plus and no colour, and not as a read that was cut', async () => {
    const { history } = mount();
    await answer(history, AROUND({ truncation: { truncated: true, causes: ['depth'] } }));

    const count = screen.getByRole('img', { name: `${TOPOLOGY.counts.resources.label}: 3 or more` });
    expect(count.getAttribute('data-ov-tone')).toBeNull();
    expect(count.getAttribute('data-ov-tip')).toContain(TOPOLOGY.counts.resources.depth);
    expect(screen.getByRole('img', { name: `${TOPOLOGY.counts.relationships.label}: 2` })).toBeInTheDocument();
  });

  it('says the changes of the strip could not be read as the one banner, with a retry that asks again', async () => {
    const { history } = mount();
    await answer(history);
    await act(async () => {
      history.readsOf('coverage')[0]?.answer(coverageOf());
      history.readsOf('changes')[0]?.fail(new Error('The changes could not be read.'));
      await Promise.resolve();
    });

    expect(banners()).toHaveLength(1);
    expect(screen.getByText(TOPOLOGY.banners.changes)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: TOPOLOGY.banners.retry }));

    expect(history.readsOf('changes')).toHaveLength(2);
  });
});

describe('a kind the host is about to read', () => {
  it('is a glyph that turns in place of the graph, and neither a failure nor an empty graph, and it asks again after two seconds', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(UNAVAILABLE);
      await Promise.resolve();
    });

    expect(screen.getByRole('img', { name: MARKS.starting.label }).getAttribute('data-ov-spin')).toBe('true');
    expect(screen.queryByRole('button', { name: /try again|retry/i })).toBeNull();
    expect(screen.queryByText(TOPOLOGY.empty)).toBeNull();
    expect(screen.queryByText(TOPOLOGY.loadingFailed)).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    await answer(history, AROUND(), 1);

    expect(screen.getByLabelText(TOPOLOGY.canvas('web-7d9'))).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: MARKS.starting.label })).toBeNull();
  });
});

describe('the way to the Graph page', () => {
  it('opens the object as it is now', async () => {
    const { history } = mount();
    await answer(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(history.shown()).toEqual([{ reference: POD_REFERENCE }]);
  });

  it('says that the Graph page did not open with the glyph and the colour of the command, and gives the host’s reason as its tip, not as text on the page', async () => {
    const reason = 'The Graph page is not available in this window.';
    const { history } = mount({ show: () => ({ ok: false, reason }) });
    await answer(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    const button = screen.getByRole('button', { name: HISTORY.openInGraph });
    expect(button.querySelector('[data-ov-glyph="triangle-alert"]')).not.toBeNull();
    expect(button.getAttribute('data-ov-tip')).toBe(`${HISTORY.openFailed}\n${reason}`);
    expect(screen.queryAllByText(reason).filter((element) => !element.hasAttribute('hidden'))).toEqual([]);
  });
});

describe('the page', () => {
  it('carries no sentence in any state it draws: while it reads, when it could not read, with nothing around the object, as a graph, and cut by a bound', async () => {
    const states: Array<() => Promise<{ readonly container: HTMLElement; readonly unmount: () => void }>> = [
      async () => mount(),
      async () => {
        const view = mount();
        await act(async () => {
          view.history.readsOf('neighbourhood')[0]?.fail(new Error('The neighbourhood could not be read.'));
          await Promise.resolve();
        });
        return view;
      },
      async () => {
        const view = mount();
        await answer(view.history, neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }]));
        return view;
      },
      async () => {
        const view = mount();
        await answer(view.history);
        return view;
      },
      async () => {
        const view = mount({ followed: { ...FOLLOWED, partial: true } });
        await answer(view.history, AROUND({ coverage: { ...COVERAGE, partial: true }, truncation: { truncated: true, causes: ['nodes'] } }));
        return view;
      },
    ];
    for (const state of states) {
      const { container, unmount } = await state();
      expectNoProse(container);
      unmount();
    }
  });
});
