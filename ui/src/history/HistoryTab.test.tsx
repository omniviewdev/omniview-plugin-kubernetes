import { expectNoProse } from '@omniviewdev/runtime/ui/testing';
import { type GraphCoverageResult, type GraphHistoryResult, type GraphShowRequestV1, type GraphShowResultV1 } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HistoryTab } from './HistoryTab';
import type { Followed } from './recording';
import { createPageGraph, type PageGraphDouble, targetOf } from './testing';
import { COVERAGE, HISTORY_START, POD, POD_REFERENCE, at, coverageOf, versionOf, versionsOf } from './testing';
import { HISTORY, MARKS } from './words';

// The History tab through the runtime's test double: the test answers each read when it chooses, and sees what the tab asked and whether it ended the read. What is under test is what a person sees: the versions in their places, the time
// nobody observed as a mark, what was recorded and what changed, how far to trust any of it as marks with names, and that no sentence stands on the page. The words are the names and the tips of the marks.

afterEach(cleanup);

const T1 = at('2026-12-02T10:00:00Z');
const GAP_FROM = at('2026-12-02T20:00:00Z');
const GAP_TO = at('2026-12-03T09:00:00Z');
const T3 = at('2026-12-04T10:00:00Z');

const V1 = versionOf({ from: T1, to: GAP_TO, toGap: GAP_FROM, endReason: 'changed', attributes: { phase: 'Pending', restarts: 0 } });
const V2 = versionOf({ from: GAP_TO, fromGap: GAP_FROM, to: T3, endReason: 'changed', labels: { app: 'web' }, withheldLabels: ['owner'], attributes: { phase: 'Running', restarts: 0 } });
const V3 = versionOf({ from: T3, labels: { app: 'web', tier: 'frontend' }, withheldLabels: ['owner'], attributes: { phase: 'Running', restarts: 1 } });

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

const UNAVAILABLE = { code: 'UNAVAILABLE', title: 'Unavailable', message: 'The history of this kind is not being read just now.' };

function mount(over: { readonly followed?: Followed; readonly show?: (request: GraphShowRequestV1) => GraphShowResultV1 } = {}) {
  const history = createPageGraph(over.show);
  const view = render(<HistoryTab graph={history.page} reference={POD_REFERENCE} followed={over.followed ?? FOLLOWED} name="web-7d9" />);
  return { history, ...view };
}

/** The first read of the versions and of the stretches nobody observed are answered, together, as the host would answer them. */
async function load(history: PageGraphDouble, versions: GraphHistoryResult = versionsOf([V3, V2, V1]), coverage: GraphCoverageResult = coverageOf()) {
  await act(async () => {
    history.readsOf('history')[0]?.answer(versions);
    history.readsOf('coverage')[0]?.answer(coverage);
    await Promise.resolve();
  });
}

const list = () => screen.getByRole('listbox', { name: HISTORY.listLabel('web-7d9') });
const optionNamed = (name: RegExp) => within(list()).getByRole('option', { name });
const optionNames = () => within(list()).getAllByRole('option').map((option) => option.getAttribute('aria-label') ?? '');
/** The banners and the notices that are on the page. */
const banners = () => document.querySelectorAll('[data-ov-part="notice"]');
/** The marks named `name` whose tip says `sentence`: the facts of a version carry a partial mark of their own, so a mark of the toolbar is told by what it says. */
const marksSaying = (name: string, sentence: string) => screen.queryAllByRole('img', { name }).filter((mark) => mark.getAttribute('data-ov-tip')?.includes(sentence) === true);
/** What is on the page, not in a tip or a description that is held back. */
const shown = (text: string) => screen.queryAllByText(text).filter((element) => !element.hasAttribute('hidden'));

describe('what the tab asks, and while it waits', () => {
  it('asks for the versions of the object and for the stretches nobody observed in its population, both at once', () => {
    const { history } = mount();

    expect(history.readsOf('history')[0]?.request).toMatchObject({ target: { reference: POD_REFERENCE }, limit: 100 });
    expect(history.readsOf('coverage')[0]?.request).toEqual({ target: { pluginID: history.page.pluginID, route: history.page.route }, units: [{ type: POD, scope: [{ dimension: 'namespace', value: 'shop' }] }] });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('ends what it asked when the page goes', () => {
    const { history, unmount } = mount();

    unmount();

    expect(history.readsOf('history')[0]?.aborted()).toBe(true);
    expect(history.readsOf('coverage')[0]?.aborted()).toBe(true);
  });
});

describe('the versions', () => {
  it('are drawn newest first with the stretch nobody observed in its place as a divider that says how long, and the start of the history last as a tick', async () => {
    const { history } = mount();
    await load(history);

    const options = within(list()).getAllByRole('option');

    expect(options).toHaveLength(5);
    expect(options[0]?.textContent).toMatch(/Restarted/);
    expect(options[1]?.textContent).toMatch(/Running/);
    expect(options[2]?.getAttribute('aria-label')).toMatch(/^Not observed from/);
    expect(options[2]?.textContent).not.toMatch(/unknown|recorded|absent/);
    expect(options[3]?.textContent).toMatch(/Pending/);
    expect(options[4]?.getAttribute('aria-label')).toMatch(/^History starts/);
    expect(options[4]?.textContent).not.toMatch(/recorded/);
  });

  it('say what was recorded in the newest in the plugin’s words, with the mark of a count that is as it was when the version began, the labels, and the lock of the one recorded by name only', async () => {
    const { history } = mount();
    await load(history);

    expect(screen.getByRole('heading', { name: 'Restarted' })).toBeInTheDocument();
    const facts = screen.getAllByRole('region', { name: HISTORY.detail.facts })[0] as HTMLElement;
    expect(within(facts).getByText('Status')).toBeInTheDocument();
    expect(within(facts).getByText('Running')).toBeInTheDocument();
    expect(within(facts).getByText('Restarts')).toBeInTheDocument();
    const partial = within(facts).getByRole('img', { name: MARKS.partial.label });
    expect(partial.getAttribute('data-ov-tip')).toBe(`${MARKS.partial.label}\n${HISTORY.detail.lastKnown('Restarts')}`);
    const labels = screen.getAllByRole('region', { name: HISTORY.detail.labels })[0] as HTMLElement;
    expect(within(labels).getByRole('img', { name: `${MARKS.nameOnly.label}: 1` }).getAttribute('data-ov-tip')).toBe(`${MARKS.nameOnly.label}: 1\n${MARKS.nameOnly.detail}`);
    expect(shown(HISTORY.detail.lastKnown('Restarts'))).toEqual([]);
  });

  it('draw the time of a version found after a gap as a tilde and the latest instant, with both ends of the stretch as its name and its tip, and the same for every row that changed in it', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(optionNamed(/Running/));

    expect(screen.getByRole('heading', { name: 'Running' })).toBeInTheDocument();
    const when = screen.getByRole('img', { name: /^Between .* and .*\. Found after a gap\.$/ });
    expect(when.textContent).toMatch(/^~ /);
    expect(when.getAttribute('data-ov-tip')).toMatch(/\nFound after a gap\.$/);
    const notes = [...document.querySelectorAll('[data-ov-part="note"]')];
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) {
      expect(note.textContent).toBe('~');
      expect(note.getAttribute('data-ov-tip')).toMatch(/^Changed some time between .* and .*\. When is not known\.$/);
    }
  });

  it('are compared with the version before, in a comparison that has a name and counts what did not change', async () => {
    const { history } = mount();
    await load(history);

    const comparison = screen.getByRole('group', { name: HISTORY.diff.label('web-7d9') });
    const ends = within(comparison).getByRole('group', { name: 'Versions compared' });

    expect(ends.textContent).toContain(HISTORY.diff.before);
    expect(ends.textContent).toContain(HISTORY.diff.after);
    expect(within(comparison).getByRole('button', { name: HISTORY.diff.facts })).toBeInTheDocument();
    expect(within(comparison).getByRole('button', { name: HISTORY.diff.labels })).toBeInTheDocument();
    expect(within(comparison).getAllByRole('button', { name: /unchanged$/ }).length).toBeGreaterThan(0);
  });

  it('draw no comparison for the first of a history that is all loaded, and no sentence in its place', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(optionNamed(/First seen/));

    expect(screen.getByRole('heading', { name: 'Pending' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: HISTORY.diff.label('web-7d9') })).toBeNull();
  });

  it('are asked for a page at a time: the list offers more, and the next page is asked for with the cursor the first gave', async () => {
    const { history } = mount();
    await load(history, versionsOf([V3, V2], { next: 'cursor-1' }));

    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    expect(history.readsOf('history')[1]?.request).toMatchObject({ target: { reference: POD_REFERENCE }, cursor: 'cursor-1' });
    await act(async () => {
      history.readsOf('history')[1]?.answer(versionsOf([V1]));
      await Promise.resolve();
    });

    expect(within(list()).getAllByRole('option').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
  });

  it('say that the next page could not be read as the one banner, with a retry that asks again, and keep what was read', async () => {
    const { history } = mount();
    await load(history, versionsOf([V3, V2], { next: 'cursor-1' }));

    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    await act(async () => {
      history.readsOf('history')[1]?.fail(new Error('The page could not be read.'));
      await Promise.resolve();
    });

    expect(banners()).toHaveLength(1);
    expect(screen.getByText(HISTORY.notices.more)).toBeInTheDocument();
    expect(within(list()).getAllByRole('option').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole('button', { name: HISTORY.retry }));
    expect(history.readsOf('history')).toHaveLength(3);
  });

  it('put the removal of the object above its last version, as a title and a time with nothing under them', async () => {
    const gone = versionOf({ from: T1, to: T3, endReason: 'removed', attributes: { phase: 'Running' } });
    const { history } = mount();
    await load(history, versionsOf([gone]));

    const removed = optionNamed(/Removed/);
    fireEvent.click(removed);

    expect(within(list()).getAllByRole('option')[0]).toBe(removed);
    expect(screen.getByRole('heading', { name: 'Removed' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: HISTORY.detail.facts })).toBeNull();
    expect(screen.queryByRole('img', { name: /^Between / })).toBeNull();
  });
});

describe('the states of the tab', () => {
  it('draws a list that could not be read as a title and a retry that asks again, with no sentence about it', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('history')[0]?.fail(new Error('The history could not be read.'));
      history.readsOf('coverage')[0]?.answer(coverageOf());
      await Promise.resolve();
    });

    expect(screen.queryByText(/could not be read/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(history.readsOf('history')).toHaveLength(2);
  });

  it('draws an object with no version as not recorded yet, and not as nothing that changed', async () => {
    const { history } = mount();
    await load(history, versionsOf([]));

    expect(screen.getByText(HISTORY.empty.notObserved)).toBeInTheDocument();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('draws an object with no version in a history that began after it as older than the history', async () => {
    const { history } = mount();
    await load(history, versionsOf([], { coverage: { ...COVERAGE, beforeHistoryStart: true } }));

    expect(screen.getByText(HISTORY.empty.beforeStart)).toBeInTheDocument();
  });

  it('draws what makes the versions less than the whole truth as marks, and the plus of a list that was cut, and no banner', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, state: 'interrupted', connected: false } });
    await load(history, versionsOf([V3], { coverage: { ...COVERAGE, beforeHistoryStart: true }, truncation: { truncated: true, causes: ['rows'] } }));

    const mark = screen.getByRole('img', { name: MARKS.notObserved.label });
    expect(mark.getAttribute('data-ov-tip')).toBe(`${MARKS.notObserved.label}\n${HISTORY.state.interrupted} ${HISTORY.state.disconnected}`);
    expect(screen.getByText(/of 2\+ versions/)).toBeInTheDocument();
    expect(banners()).toHaveLength(0);
  });

  it('marks no stretch as a banner: the list marks each, and the toolbar says nothing of them', async () => {
    const { history } = mount();
    await load(history);

    expect(optionNames().filter((name) => name.startsWith('Not observed from'))).toHaveLength(1);
    expect(banners()).toHaveLength(0);
    expect(marksSaying(MARKS.partial.label, HISTORY.state.gaps)).toEqual([]);
    expect(screen.queryByRole('img', { name: MARKS.notObserved.label })).toBeNull();
  });

  it('draws no row for the moment before the object’s kind was first listed, and says it in the start of the history', async () => {
    const seen = String(BigInt(HISTORY_START) + 354_000n);
    const first = versionOf({ from: seen, attributes: { phase: 'Running' } });
    const coverage = { ...COVERAGE, partial: true, unobserved: [{ type: POD, scope: 'namespace=shop' }], unobservedTotal: 1 };
    const { history } = mount();
    await load(history, versionsOf([first], { coverage }), coverageOf([{ from: HISTORY_START, to: seen }]));

    const options = within(list()).getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[1]?.getAttribute('aria-label')).toMatch(/Nothing was observed in its first 354 ms/);
    expect(screen.queryByRole('img', { name: MARKS.notObserved.label })).toBeNull();
  });

  it('marks nothing for the populations of other kinds, or for a kind the host lists scope by scope: neither is a stretch of this object’s history', async () => {
    const other = { ...COVERAGE, partial: true, unobserved: [{ type: 'k8s:apps/deployments', scope: '' }], unobservedTotal: 1 };
    const { history } = mount({ followed: { ...FOLLOWED, partial: true } });
    await load(history, versionsOf([V3], { coverage: other }));

    expect(list()).toBeInTheDocument();
    expect(optionNames().filter((name) => name.startsWith('Not observed from'))).toHaveLength(0);
    expect(marksSaying(MARKS.partial.label, HISTORY.state.undeclared)).toEqual([]);
    expect(marksSaying(MARKS.partial.label, HISTORY.state.gaps)).toEqual([]);
  });

  it('marks the stretches that could not be read as partial, in the colour of what needs a look, and still draws the versions with the gaps they name', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('history')[0]?.answer(versionsOf([V3, V2, V1]));
      history.readsOf('coverage')[0]?.fail(new Error('The coverage could not be read.'));
      await Promise.resolve();
    });

    const [mark] = marksSaying(MARKS.partial.label, HISTORY.state.gaps);
    expect(mark?.getAttribute('data-ov-tone')).toBe('warning');
    expect(mark?.getAttribute('data-ov-tip')).toContain(HISTORY.state.gaps);
    expect(optionNames().filter((name) => name.startsWith('Not observed from')).length).toBeGreaterThan(0);
  });

  it('draws a kind that records identity and relationships only with a shield, and no fact, no label and no comparison', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, details: 'sensitive' } });
    await load(history, versionsOf([V3, V2]));

    expect(screen.getByRole('img', { name: MARKS.sensitive.label }).getAttribute('data-ov-tip')).toBe(`${MARKS.sensitive.label}\n${MARKS.sensitive.detail}`);
    expect(screen.queryByRole('region', { name: HISTORY.detail.facts })).toBeNull();
    expect(screen.queryByRole('region', { name: HISTORY.detail.labels })).toBeNull();
    expect(screen.queryByRole('group', { name: HISTORY.diff.label('web-7d9') })).toBeNull();
    expect(screen.queryByText('Status')).toBeNull();
    expect(within(list()).queryByText(/Restarts/)).toBeNull();
  });

  it('marks a kind that does not say which of its facts to follow, and a kind with only part of its listing, as partial', async () => {
    const { history, unmount } = mount({ followed: { ...FOLLOWED, details: 'undeclared' } });
    await load(history);
    expect(marksSaying(MARKS.partial.label, HISTORY.state.undeclared)).toHaveLength(1);
    unmount();

    const incomplete = mount({ followed: { ...FOLLOWED, state: 'incomplete' } });
    await load(incomplete.history);

    expect(marksSaying(MARKS.partial.label, HISTORY.state.incomplete)).toHaveLength(1);
  });

  it('marks a kind that has only begun to be followed with a glyph that turns', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, state: 'starting' } });
    await load(history);

    expect(screen.getByRole('img', { name: MARKS.starting.label }).getAttribute('data-ov-spin')).toBe('true');
  });
});

const TEN_MINUTES = 10 * 60_000;

describe('a kind the host is about to read', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const refuse = async (history: PageGraphDouble, index: number) => {
    await act(async () => {
      history.readsOf('history')[index]?.fail(UNAVAILABLE);
      history.readsOf('coverage')[index]?.fail(UNAVAILABLE);
      await Promise.resolve();
    });
  };

  it('is a glyph that turns, and neither a failure nor an empty history, and it waits for the host to say that the history changed, however long that takes', async () => {
    const { history, container } = mount();
    await refuse(history, 0);

    expect(screen.getByRole('img', { name: MARKS.starting.label }).getAttribute('data-ov-spin')).toBe('true');
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
    expect(screen.queryByText(HISTORY.empty.notObserved)).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
    expectNoProse(container);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.readsOf('history')).toHaveLength(1);
    expect(history.readsOf('coverage')).toHaveLength(1);
    act(() => {
      history.change({ data: true });
    });

    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
  });

  it('draws the versions when the host answers them after it said that it was not reading the kind', async () => {
    const { history } = mount();
    await refuse(history, 0);
    act(() => {
      history.change({ data: true });
    });
    await refuse(history, 1);
    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('history')).toHaveLength(3);

    await act(async () => {
      history.readsOf('history')[2]?.answer(versionsOf([V3, V2, V1]));
      history.readsOf('coverage')[2]?.answer(coverageOf());
      await Promise.resolve();
    });

    expect(list()).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: MARKS.starting.label })).toBeNull();
  });

  it('keeps the list that is drawn while the host is not reading its kind, and reads it again when the host next says that the history changed', async () => {
    const { history } = mount();
    await load(history);
    act(() => {
      history.change({ data: true });
    });
    await refuse(history, 1);

    expect(list()).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: MARKS.starting.label })).toBeNull();
    act(() => {
      history.change({ data: true });
    });

    expect(history.readsOf('history')).toHaveLength(3);
  });

  it('is read again by the next change when a read failed, and by nothing else', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('history')[0]?.fail(new Error('The history could not be read.'));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.readsOf('history')).toHaveLength(1);

    act(() => {
      history.change({ data: true });
    });
    expect(history.readsOf('history')).toHaveLength(2);
  });
});

describe('following the history', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const changed = (history: PageGraphDouble, times = 1) => {
    for (let count = 0; count < times; count += 1) {
      act(() => {
        history.change({ data: true });
      });
    }
  };

  const answerBoth = async (history: PageGraphDouble, index: number) => {
    await act(async () => {
      history.readsOf('history')[index]?.answer(versionsOf([V3, V2, V1]));
      history.readsOf('coverage')[index]?.answer(coverageOf());
      await Promise.resolve();
    });
  };

  it('makes no call to the history in ten minutes when the host says nothing changed', async () => {
    const { history } = mount();
    await load(history);
    const made = history.reads().length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(made).toBe(2);
    expect(history.reads()).toHaveLength(made);
  });

  it('reads once more for any number of changes that came while it was reading, and once more for those that came during that, and then no more', async () => {
    const { history } = mount();
    changed(history, 8);
    expect(history.readsOf('history')).toHaveLength(1);

    await answerBoth(history, 0);
    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
    changed(history, 5);
    await answerBoth(history, 1);
    expect(history.readsOf('history')).toHaveLength(3);
    expect(history.readsOf('coverage')).toHaveLength(3);
    await answerBoth(history, 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(history.readsOf('history')).toHaveLength(3);
    expect(history.readsOf('coverage')).toHaveLength(3);
  });

  it('reads again for a change in what the host records, and not for a change in its record of the person\u2019s choices', async () => {
    const { history } = mount();
    await load(history);

    act(() => {
      history.change({ record: true });
    });
    expect(history.readsOf('history')).toHaveLength(1);
    act(() => {
      history.change({ recording: true });
    });

    expect(history.readsOf('history')).toHaveLength(2);
  });

  it('reads once for the one telling the host makes when the page is shown again, whatever it says changed, and nothing for the time it was hidden', async () => {
    const { history } = mount();
    await load(history);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(2);

    act(() => {
      history.change({ data: true, recording: true, record: true });
    });

    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
  });

  it('makes no call while the host says it is not told of changes, says so with the kit\u2019s stale mark and no sentence, and reads once when it is told again', async () => {
    const { history, container } = mount();
    await load(history);

    act(() => {
      history.live(false);
    });
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });

    expect(history.reads()).toHaveLength(2);
    expect(screen.getByRole('img', { name: MARKS.notLive.label })).toBeInTheDocument();
    expectNoProse(container);
    act(() => {
      history.live(true);
    });

    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
    await answerBoth(history, 1);
    expect(screen.queryByRole('img', { name: MARKS.notLive.label })).toBeNull();
  });

  it('makes no call while it is not shown, listens to nothing, and reads once when it is shown again', async () => {
    const { history, unmount } = mount();
    await load(history);

    unmount();
    expect(history.listening()).toEqual({ info: 0, changes: 0 });
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(2);

    render(<HistoryTab graph={history.page} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" />);

    expect(history.readsOf('history')).toHaveLength(2);
    expect(history.readsOf('coverage')).toHaveLength(2);
  });

  it('does not replace what the person is reading while another page is being loaded', async () => {
    const { history } = mount();
    await load(history, versionsOf([V3, V2], { next: 'cursor-1' }));
    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    expect(history.readsOf('history')).toHaveLength(2);

    changed(history, 3);

    expect(history.readsOf('history')).toHaveLength(2);
  });

  it('is the glyph that turns and the one word of the Graph page, and reads nothing, while the host is clearing the history, and begins to read when it has', async () => {
    const history = createPageGraph();
    const clearing: Followed = { ...FOLLOWED, state: 'clearing' };
    const { container, rerender } = render(<HistoryTab graph={history.page} reference={POD_REFERENCE} followed={clearing} name="web-7d9" />);

    expect(screen.getByRole('img', { name: 'Clearing' }).getAttribute('data-ov-spin')).toBe('true');
    expect(screen.queryByRole('listbox')).toBeNull();
    expectNoProse(container);
    changed(history, 3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    });
    expect(history.reads()).toHaveLength(0);

    rerender(<HistoryTab graph={history.page} reference={POD_REFERENCE} followed={FOLLOWED} name="web-7d9" />);

    expect(screen.queryByRole('img', { name: 'Clearing' })).toBeNull();
    expect(history.readsOf('history')).toHaveLength(1);
  });
});

describe('the way to the Graph page', () => {
  it('opens the object as it is now for the newest version, and as it was when the version began for another', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));
    fireEvent.click(optionNamed(/First seen/));
    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(history.shown()).toEqual([{ target: targetOf(history, POD_REFERENCE) }, { target: targetOf(history, POD_REFERENCE), at: T1 }]);
  });

  it('says that the Graph page did not open with the glyph and the colour of the command, and gives the host’s reason as its tip and its description, not as text on the page', async () => {
    const reason = 'The Graph page is not available in this window.';
    const { history } = mount({ show: () => ({ ok: false, reason }) });
    await load(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    const button = screen.getByRole('button', { name: HISTORY.openInGraph });
    expect(button.querySelector('[data-ov-glyph="triangle-alert"]')).not.toBeNull();
    expect(button.getAttribute('data-ov-tip')).toBe(`${HISTORY.openFailed}\n${reason}`);
    expect(shown(reason)).toEqual([]);
  });
});

describe('the page', () => {
  it('carries no sentence in any state it draws: not while it reads, not when it could not read, not empty, not as a list of versions, not for a kind that records identity only', async () => {
    const states: Array<() => Promise<{ readonly container: HTMLElement; readonly unmount: () => void }>> = [
      async () => mount(),
      async () => {
        const view = mount();
        await act(async () => {
          view.history.readsOf('history')[0]?.fail(new Error('The history could not be read.'));
          await Promise.resolve();
        });
        return view;
      },
      async () => {
        const view = mount();
        await load(view.history, versionsOf([]));
        return view;
      },
      async () => {
        const view = mount({ followed: { ...FOLLOWED, state: 'interrupted', connected: false, details: 'undeclared' } });
        await load(view.history, versionsOf([V3, V2, V1], { next: 'cursor-1', truncation: { truncated: true, causes: ['rows'] } }));
        return view;
      },
      async () => {
        const view = mount({ followed: { ...FOLLOWED, details: 'sensitive' } });
        await load(view.history, versionsOf([V3, V2]));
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
