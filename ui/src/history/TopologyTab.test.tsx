import { expectNoProse } from '@omniviewdev/runtime/ui/testing';
import { createHistoryDouble, type GraphHistoryNeighbourhood, type HistoryDouble } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Followed } from './recording';
import { COMPLETE, CONFIG_MAP, COVERAGE, DEPLOYMENT, DEPLOYMENT_REFERENCE, POD, POD_REFERENCE, REPLICA_SET, at, coverageOf, neighbourhoodOf, referenceOf } from './testing';
import { TopologyTab } from './TopologyTab';
import { HISTORY, MARKS, TOPOLOGY } from './words';

// The Topology tab through the runtime's test double. What is under test is what a person sees: the resources around the object and how many, as counts with a glyph; a read that failed or was cut; part of the history that was not observed,
// as a mark with a name; an object with nothing around it; that the graph follows the live state; the one banner for the past; and that no sentence stands on the page. The words are the names and the tips of the marks.

const TEN_MINUTES = 10 * 60_000;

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

async function answerStrip(history: HistoryDouble, gaps: Parameters<typeof coverageOf>[0] = []) {
  await act(async () => {
    history.readsOf('coverage').at(-1)?.answer(coverageOf(gaps));
    history.readsOf('changes').at(-1)?.answer({ nodes: [], edges: [], next: '', coverage: COVERAGE, truncation: COMPLETE });
    await Promise.resolve();
  });
}

const radio = (name: string) => screen.getByRole('radio', { name });

function choose(control: 'Lens' | 'Group by', name: string) {
  const select = screen.getByRole('combobox', { name: control });
  const option = within(select).getByRole<HTMLOptionElement>('option', { name });
  fireEvent.change(select, { target: { value: option.value } });
  expect(select).toHaveDisplayValue(name);
}

const members = () => within(screen.getByRole('table')).getAllByRole('rowheader').map((header) => within(header).getByRole('button').textContent).sort();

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

  it('reads the graph again when the host says that the history changed, and the strip for each answer, and none of what is answered is ended', async () => {
    const { history } = mount();
    await answer(history);
    expect(history.readsOf('coverage')).toHaveLength(1);
    expect(history.readsOf('changes')).toHaveLength(1);

    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    expect(history.readsOf('neighbourhood')[1]?.request).toEqual(history.readsOf('neighbourhood')[0]?.request);
    await answer(history, AROUND(), 1);

    expect(history.readsOf('coverage')).toHaveLength(2);
    expect(history.readsOf('changes')).toHaveLength(2);
    expect(history.readsOf('neighbourhood')[0]?.aborted()).toBe(false);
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

  it('does not say that an object has no relationships when the object itself was not observed', async () => {
    const { history } = mount();
    await answer(history, neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }], [], { coverage: { ...COVERAGE, partial: true, unobserved: [{ type: POD, scope: '' }], unobservedTotal: 1 } }));

    expect(screen.getByText(MARKS.notObserved.label)).toBeInTheDocument();
    expect(screen.queryByText(TOPOLOGY.empty)).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Structure' })).toBeNull();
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

describe('the same neighbourhood in Rings and Structure', () => {
  it('keeps every original and the chosen Service across directions, role lanes, grouping and a return to Rings', async () => {
    const { history } = mount();
    await answer(history, neighbourhoodOf(
      [
        { reference: POD_REFERENCE, depth: 0 },
        { reference: referenceOf('k8s:/services', 'frontend'), depth: -1 },
        { reference: referenceOf('k8s:networking.k8s.io/ingresses', 'edge'), depth: -2 },
        { reference: referenceOf(CONFIG_MAP, 'settings'), depth: 1 },
      ],
      [
        { source: 2, target: 1, type: 'exposes' },
        { source: 1, target: 0, type: 'selects' },
        { source: 0, target: 3, type: 'uses' },
      ],
    ));

    expect(radio('Rings')).toBeChecked();
    expect(screen.queryByRole('combobox', { name: 'Lens' })).toBeNull();
    fireEvent.click(radio('List'));
    const originals = members();
    expect(originals).toEqual(['edge', 'frontend', 'settings', 'web-7d9']);
    fireEvent.click(screen.getByRole('button', { name: 'frontend' }));
    fireEvent.click(radio('Graph'));
    fireEvent.click(radio('Structure'));
    expect(screen.getByRole('combobox', { name: 'Lens' })).toHaveDisplayValue('Ownership');
    expect(radio('Right')).toBeChecked();

    choose('Lens', 'Traffic');
    choose('Group by', 'None');
    fireEvent.click(radio('Down'));
    expect(radio('Down')).toBeChecked();
    fireEvent.keyDown(screen.getByRole('group', { name: TOPOLOGY.canvas('web-7d9') }), { key: 'l' });
    expect(radio('List')).toBeChecked();
    expect(members()).toEqual(originals);
    expect(screen.getByRole('button', { name: 'frontend', pressed: true })).toHaveFocus();
    expect(screen.queryByRole('columnheader', { name: 'Group' })).toBeNull();
    expect(screen.getByRole('rowheader', { name: /^edge\b/ })).toHaveTextContent('Lane: Ingress');
    expect(screen.getByRole('rowheader', { name: /^frontend\b/ })).toHaveTextContent('Lane: Service');
    expect(screen.getByRole('rowheader', { name: /^web-7d9\b/ })).toHaveTextContent('Lane: Pod');
    expect(screen.getByText(/Selects Pod web-7d9/)).toBeInTheDocument();
    expect(screen.queryByText(/Uses ConfigMap settings/)).toBeNull();

    fireEvent.click(radio('Graph'));
    choose('Lens', 'Dependencies');
    expect(radio('Down')).toBeChecked();
    fireEvent.click(radio('Right'));
    expect(radio('Right')).toBeChecked();
    choose('Group by', 'Scope');
    fireEvent.click(radio('List'));
    expect(members()).toEqual(originals);
    expect(screen.getAllByRole('cell', { name: 'shop' })).toHaveLength(originals.length);
    expect(screen.getByText(/Uses ConfigMap settings/)).toBeInTheDocument();
    expect(screen.queryByText(/Lane:/)).toBeNull();

    fireEvent.click(radio('Graph'));
    fireEvent.click(radio('Rings'));
    expect(screen.queryByRole('radiogroup', { name: 'Direction' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull();
    fireEvent.click(radio('List'));
    expect(members()).toEqual(originals);
    expect(screen.getByRole('button', { name: 'frontend', pressed: true })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Group' })).toBeNull();
    expect(history.reads()).toHaveLength(3);
  });

  it('keeps a closed frame closed through a read made again, and opens every frame of another grouping', async () => {
    const { history } = mount();
    await answer(history);
    fireEvent.click(radio('Structure'));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse shop' }));
    expect(screen.getByRole('button', { name: 'Expand shop' })).toBeInTheDocument();

    act(() => {
      history.change({ data: true });
    });
    await answer(history, neighbourhoodOf(
      [{ reference: POD_REFERENCE, depth: 0 }, { reference: SET_REFERENCE, depth: -1 }, { reference: DEPLOYMENT_REFERENCE, depth: -2 }, { reference: referenceOf(CONFIG_MAP, 'settings'), depth: 1 }],
      [{ source: 1, target: 0, type: 'owns' }, { source: 2, target: 1, type: 'owns' }, { source: 0, target: 3, type: 'uses' }],
    ), 1);
    expect(screen.getByRole('button', { name: 'Expand shop' })).toBeInTheDocument();

    choose('Group by', 'Kind');
    expect(screen.queryByRole('button', { name: 'Expand shop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Collapse Pod' })).toBeInTheDocument();
  });

  it('offers Traffic and Dependencies only when a line of that kind reaches the object', async () => {
    const { history } = mount();
    await answer(history);
    fireEvent.click(radio('Structure'));
    const lenses = () => within(screen.getByRole('combobox', { name: 'Lens' })).getAllByRole('option').map((option) => option.textContent);

    expect(lenses()).toContain('Ownership');
    expect(lenses()).not.toContain('Traffic');
    expect(lenses()).not.toContain('Dependencies');

    act(() => {
      history.change({ data: true });
    });
    await answer(history, neighbourhoodOf(
      [{ reference: POD_REFERENCE, depth: 0 }, { reference: referenceOf('k8s:/services', 'frontend'), depth: -1 }, { reference: referenceOf(CONFIG_MAP, 'settings'), depth: 1 }],
      [{ source: 1, target: 0, type: 'selects' }, { source: 0, target: 2, type: 'uses' }],
    ), 1);

    expect(radio('Structure')).toBeChecked();
    expect(lenses()).toEqual(expect.arrayContaining(['Ownership', 'Traffic', 'Dependencies']));
  });

  it('uses the recorded placement while inactive without requesting facts, another read or another subscription', async () => {
    const { history } = mount();
    const worker = { address: { ...referenceOf('k8s:/nodes', 'worker-a').address, scope: [] } };
    await answer(history, neighbourhoodOf([{ reference: POD_REFERENCE, depth: 0 }, { reference: worker, depth: 1 }], [{ source: 0, target: 1, type: 'runs_on' }]));
    await answerStrip(history);
    act(() => {
      history.live(false);
      history.change({ data: true });
    });
    const subscriptions = history.listening();
    fireEvent.click(radio('Structure'));
    choose('Lens', 'Placement');
    fireEvent.click(radio('List'));
    expect(members()).toEqual(['web-7d9', 'worker-a']);
    expect(screen.getByRole('cell', { name: 'worker-a' })).toBeInTheDocument();
    expect(history.reads()).toHaveLength(3);
    expect(history.listening()).toEqual(subscriptions);

    act(() => {
      history.live(true);
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    expect(history.readsOf('neighbourhood')[1]?.request).toEqual({ reference: POD_REFERENCE, up: 2, down: 2, maxNodes: 60 });
  });

  it.each([
    { when: 'an observed time', gaps: [], pod: 'Exists' },
    { when: 'a gap', gaps: [{ from: at('2026-12-04T23:30:00Z'), to: at('2026-12-04T23:55:00Z') }], pod: 'Not observed' },
  ])('keeps replacements and removals distinct in Structure at $when, then returns to live', async ({ gaps, pod }) => {
    const { history } = mount();
    await answer(history);
    await answerStrip(history, gaps);
    fireEvent.click(radio('Structure'));
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const instant = at('2026-12-04T23:45:00Z');
    expect(history.readsOf('neighbourhood')[1]?.request).toEqual({ reference: POD_REFERENCE, up: 2, down: 2, maxNodes: 60, at: instant });
    await answer(history, neighbourhoodOf(
      [
        { reference: POD_REFERENCE, depth: 0 },
        { reference: SET_REFERENCE, depth: -1, state: 'historical' },
        { reference: DEPLOYMENT_REFERENCE, depth: -2, state: 'removed' },
      ],
      AROUND().edges,
    ), 1);
    await answerStrip(history, gaps);
    fireEvent.click(radio('List'));
    expect(screen.getByRole('row', { name: /^web-7d9\s/ })).toHaveTextContent(pod);
    expect(screen.getByRole('row', { name: /^web-7d\s/ })).toHaveTextContent('Replaced');
    expect(screen.getByRole('row', { name: /^web\s/ })).toHaveTextContent('Removed');
    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));
    expect(history.shown()).toEqual([{ reference: POD_REFERENCE, at: instant }]);

    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: TOPOLOGY.banners.live }));
    await answer(history, AROUND(), 2);
    expect(radio('Structure')).toBeChecked();
    expect(screen.getAllByRole('cell', { name: 'Exists' })).toHaveLength(3);
  });
});

describe('a kind the host is about to read', () => {
  it('is a glyph that turns in place of the graph, and neither a failure nor an empty graph, and it waits for the host to say that the history changed, however long that takes', async () => {
    const { history, container } = mount();
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(UNAVAILABLE);
      await Promise.resolve();
    });

    expect(screen.getByRole('img', { name: MARKS.starting.label }).getAttribute('data-ov-spin')).toBe('true');
    expect(screen.queryByRole('button', { name: /try again|retry/i })).toBeNull();
    expect(screen.queryByText(TOPOLOGY.empty)).toBeNull();
    expect(screen.queryByText(TOPOLOGY.loadingFailed)).toBeNull();
    expectNoProse(container);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(1);
    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    await answer(history, AROUND(), 1);

    expect(screen.getByLabelText(TOPOLOGY.canvas('web-7d9'))).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: MARKS.starting.label })).toBeNull();
  });
});

describe('following the history', () => {
  const changed = (history: HistoryDouble, times = 1) => {
    for (let count = 0; count < times; count += 1) {
      act(() => {
        history.change({ data: true });
      });
    }
  };

  /** Every read the tab made is answered: the graph, and then the strip. */
  const settle = async (history: HistoryDouble) => {
    await answer(history, AROUND(), history.readsOf('neighbourhood').length - 1);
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

  it('makes no call to the history in ten minutes when the host says nothing changed', async () => {
    const { history } = mount();
    await settle(history);
    const made = history.reads().length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(made).toBe(3);
    expect(history.reads()).toHaveLength(made);
  });

  it('reads the graph once more for any number of changes that came while it was reading, and then no more', async () => {
    const { history } = mount();
    changed(history, 8);
    expect(history.readsOf('neighbourhood')).toHaveLength(1);

    await answer(history);
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    changed(history, 5);
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    await answer(history, AROUND(), 1);
    expect(history.readsOf('neighbourhood')).toHaveLength(3);
    await answer(history, AROUND(), 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(3);
  });

  it('reads the graph once for the one telling the host makes when the page is shown again, whatever it says changed, and nothing for the time it was hidden', async () => {
    const { history } = mount();
    await settle(history);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(3);

    act(() => {
      history.change({ data: true, recording: true, record: true });
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('makes no call while the host says it is not told of changes, says so with the kit\u2019s stale mark and no sentence, and reads once when it is told again', async () => {
    const { history, container } = mount();
    await settle(history);

    act(() => {
      history.live(false);
    });
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(1);
    expect(screen.getByRole('img', { name: MARKS.notLive.label })).toBeInTheDocument();
    expectNoProse(container);
    act(() => {
      history.live(true);
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    await answer(history, AROUND(), 1);
    expect(screen.queryByRole('img', { name: MARKS.notLive.label })).toBeNull();
  });

  it('makes no call while it is not shown, listens to nothing, and reads once when it is shown again', async () => {
    const { history, unmount } = mount();
    await settle(history);

    unmount();
    expect(history.listening()).toEqual({ changes: 0, live: 0 });
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(3);

    render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" historyStart={COVERAGE.historyStart} />);

    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('is the glyph that turns and the one word of the Graph page, and reads nothing, while the host is clearing the history, and begins to read when it has', async () => {
    const history = createHistoryDouble();
    const clearing: Followed = { ...FOLLOWED, state: 'clearing' };
    const { container, rerender } = render(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={clearing} name="web-7d9" historyStart={COVERAGE.historyStart} />);

    expect(screen.getByRole('img', { name: 'Clearing' }).getAttribute('data-ov-spin')).toBe('true');
    expect(screen.queryByLabelText(TOPOLOGY.canvas('web-7d9'))).toBeNull();
    expectNoProse(container);
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(0);

    rerender(<TopologyTab history={history.host} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" historyStart={COVERAGE.historyStart} />);

    expect(screen.queryByRole('img', { name: 'Clearing' })).toBeNull();
    expect(history.readsOf('neighbourhood')).toHaveLength(1);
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
