import { createHistoryDouble, type GraphHistoryCoverageResult, type GraphHistoryVersions, type HistoryDouble, type HistoryShowRequestV1, type HistoryShowResultV1 } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { HistoryTab } from './HistoryTab';
import type { Followed } from './recording';
import { COVERAGE, HISTORY_START, POD, POD_REFERENCE, at, coverageOf, versionOf, versionsOf } from './testing';
import { HISTORY, NOTICE } from './words';

// The History tab through the runtime's test double: the test answers each read when it chooses, and sees what the tab asked and whether it ended the read. What is under test is what a person is told: the versions in their places, the
// time nobody observed said as such, what was recorded and what changed, and how far to trust any of it.

afterEach(cleanup);

const T1 = at('2026-12-02T10:00:00Z');
const GAP_FROM = at('2026-12-02T20:00:00Z');
const GAP_TO = at('2026-12-03T09:00:00Z');
const T3 = at('2026-12-04T10:00:00Z');

const V1 = versionOf({ from: T1, to: GAP_TO, toGap: GAP_FROM, endReason: 'changed', attributes: { phase: 'Pending', restarts: 0 } });
const V2 = versionOf({ from: GAP_TO, fromGap: GAP_FROM, to: T3, endReason: 'changed', labels: { app: 'web' }, withheldLabels: ['owner'], attributes: { phase: 'Running', restarts: 0 } });
const V3 = versionOf({ from: T3, labels: { app: 'web', tier: 'frontend' }, withheldLabels: ['owner'], attributes: { phase: 'Running', restarts: 1 } });

const FOLLOWED: Followed = { state: 'recording', details: 'recorded', partial: false, connected: true };

function mount(over: { readonly followed?: Followed; readonly show?: (request: HistoryShowRequestV1) => HistoryShowResultV1 } = {}) {
  const history = createHistoryDouble(over.show);
  const view = render(<HistoryTab history={history.host} reference={POD_REFERENCE} followed={over.followed ?? FOLLOWED} name="web-7d9" />);
  return { history, ...view };
}

/** The first read of the versions and of the stretches nobody observed are answered, together, as the host would answer them. */
async function load(history: HistoryDouble, versions: GraphHistoryVersions = versionsOf([V3, V2, V1]), coverage: GraphHistoryCoverageResult = coverageOf()) {
  await act(async () => {
    history.readsOf('versions')[0]?.answer(versions);
    history.readsOf('coverage')[0]?.answer(coverage);
    await Promise.resolve();
  });
}

const list = () => screen.getByRole('listbox', { name: HISTORY.listLabel('web-7d9') });
const optionNamed = (name: RegExp) => within(list()).getByRole('option', { name });

describe('what the tab asks, and while it waits', () => {
  it('asks for the versions of the object and for the stretches nobody observed in its population, both at once', () => {
    const { history } = mount();

    expect(history.readsOf('versions')[0]?.request).toMatchObject({ reference: POD_REFERENCE, limit: 100 });
    expect(history.readsOf('coverage')[0]?.request).toEqual({ units: [{ type: POD, scope: [{ dimension: 'namespace', value: 'shop' }] }] });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('ends what it asked when the page goes', () => {
    const { history, unmount } = mount();

    unmount();

    expect(history.readsOf('versions')[0]?.aborted()).toBe(true);
    expect(history.readsOf('coverage')[0]?.aborted()).toBe(true);
  });
});

describe('the versions', () => {
  it('are drawn newest first with the stretch nobody observed in its place, and the start of the history last', async () => {
    const { history } = mount();
    await load(history);

    const names = within(list())
      .getAllByRole('option')
      .map((option) => option.textContent ?? '');

    expect(names).toHaveLength(5);
    expect(names[0]).toMatch(/Restarted/);
    expect(names[1]).toMatch(/Running/);
    expect(names[2]).toMatch(HISTORY.gap);
    expect(names[3]).toMatch(/Pending/);
    expect(names[4]).toMatch(/nothing earlier was recorded/);
  });

  it('say what was recorded in the newest, in the plugin\'s words, with the labels and the one that is recorded by name only', async () => {
    const { history } = mount();
    await load(history);

    expect(screen.getByRole('heading', { name: 'Restarted' })).toBeInTheDocument();
    const facts = screen.getByRole('region', { name: HISTORY.detail.recorded });
    expect(within(facts).getByText('Status')).toBeInTheDocument();
    expect(within(facts).getByText('Running')).toBeInTheDocument();
    expect(within(facts).getByText('Restarts')).toBeInTheDocument();
    expect(within(facts).getByText(HISTORY.detail.lastKnown('Restarts'))).toBeInTheDocument();
    expect(screen.getByText(HISTORY.detail.nameOnly)).toBeInTheDocument();
  });

  it('say, for a version found after a gap, that when it began is not known, and on every row that changed that when it changed is not known', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(optionNamed(/Running/));

    expect(screen.getByRole('heading', { name: 'Running' })).toBeInTheDocument();
    expect(screen.getByText(/Began some time between .* and .*\. When is not known\./)).toBeInTheDocument();
    expect(screen.getAllByText(/Changed some time between .*\. When is not known\./).length).toBeGreaterThan(0);
  });

  it('are compared with the version before, in a comparison that has a name', async () => {
    const { history } = mount();
    await load(history);

    expect(screen.getByRole('region', { name: HISTORY.diff.label('web-7d9') })).toBeInTheDocument();
    expect(screen.getByText('Facts')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: HISTORY.diff.label('web-7d9') })).getByText('Labels')).toBeInTheDocument();
  });

  it('say of the first, in a history that is all loaded, that there is nothing before it to compare with', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(optionNamed(/First seen/));

    expect(screen.getByText(HISTORY.detail.first)).toBeInTheDocument();
  });

  it('are asked for a page at a time: the list offers more, and the next page is asked for with the cursor the first gave', async () => {
    const { history } = mount();
    await load(history, versionsOf([V3, V2], { next: 'cursor-1' }));

    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    expect(history.readsOf('versions')[1]?.request).toMatchObject({ reference: POD_REFERENCE, cursor: 'cursor-1' });
    await act(async () => {
      history.readsOf('versions')[1]?.answer(versionsOf([V1]));
      await Promise.resolve();
    });

    expect(within(list()).getAllByRole('option').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
  });

  it('say that the next page could not be read, and keep what was read', async () => {
    const { history } = mount();
    await load(history, versionsOf([V3, V2], { next: 'cursor-1' }));

    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    await act(async () => {
      history.readsOf('versions')[1]?.fail(new Error('The page could not be read.'));
      await Promise.resolve();
    });

    expect(screen.getByText(HISTORY.more.failed)).toBeInTheDocument();
    expect(within(list()).getAllByRole('option').length).toBeGreaterThanOrEqual(2);
  });

  it('put the removal of the object above its last version, and say what it is', async () => {
    const gone = versionOf({ from: T1, to: T3, endReason: 'removed', attributes: { phase: 'Running' } });
    const { history } = mount();
    await load(history, versionsOf([gone]));

    const removed = optionNamed(/Removed/);
    fireEvent.click(removed);

    expect(within(list()).getAllByRole('option')[0]).toBe(removed);
    expect(screen.getByText(HISTORY.detail.removedAt)).toBeInTheDocument();
  });
});

describe('the states of the tab', () => {
  it('says a list that could not be read, with a retry that asks again', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('versions')[0]?.fail(new Error('The history could not be read.'));
      history.readsOf('coverage')[0]?.answer(coverageOf());
      await Promise.resolve();
    });

    expect(screen.getByText(HISTORY.failed)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(history.readsOf('versions')).toHaveLength(2);
  });

  it('says an object with no version is not recorded yet, and not that nothing changed', async () => {
    const { history } = mount();
    await load(history, versionsOf([]));

    expect(screen.getByText(HISTORY.empty.notObserved.title)).toBeInTheDocument();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('says an object with no version in a history that began after it is older than the history', async () => {
    const { history } = mount();
    await load(history, versionsOf([], { coverage: { ...COVERAGE, beforeHistoryStart: true } }));

    expect(screen.getByText(HISTORY.empty.beforeStart.title)).toBeInTheDocument();
  });

  it('says what makes the versions less than the whole truth: before the history starts, cut by a bound, interrupted, and not connected', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, state: 'interrupted', connected: false } });
    await load(history, versionsOf([V3], { coverage: { ...COVERAGE, beforeHistoryStart: true }, truncation: { truncated: true, causes: ['rows'] } }));

    for (const { title } of [NOTICE.beforeStart, NOTICE.cut, NOTICE.interrupted, NOTICE.disconnected]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
  });

  it('says how many stretches nobody observed the object in, as the list marks them', async () => {
    const { history } = mount();
    await load(history);

    expect(screen.getByText(NOTICE.unobserved.title)).toBeInTheDocument();
    expect(screen.getByText(NOTICE.unobserved.text(1))).toBeInTheDocument();
  });

  it('says nothing of unobserved time when the list marks none, though the read calls the population unobserved for the moment before it was first listed: the start of the history says that moment', async () => {
    const seen = String(BigInt(HISTORY_START) + 354_000n);
    const first = versionOf({ from: seen, attributes: { phase: 'Running' } });
    const coverage = { ...COVERAGE, partial: true, unobserved: [{ environment: 'env', type: POD, scope: 'namespace=shop' }], unobservedTotal: 1 };
    const { history } = mount();
    await load(history, versionsOf([first], { coverage }), coverageOf([{ from: HISTORY_START, to: seen }]));

    expect(screen.queryByText(NOTICE.unobserved.title)).toBeNull();
    const options = within(list()).getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[1]?.textContent).toMatch(/nothing was observed in its first 354 ms/);
  });

  it('says nothing of unobserved time for the populations of other kinds, or for a kind the host lists scope by scope: neither is a stretch of this object’s history', async () => {
    const other = { ...COVERAGE, partial: true, unobserved: [{ environment: 'env', type: 'k8s:apps/deployments', scope: '' }], unobservedTotal: 1 };
    const { history } = mount({ followed: { ...FOLLOWED, partial: true } });
    await load(history, versionsOf([V3], { coverage: other }));

    expect(screen.getByRole('listbox', { name: HISTORY.listLabel('web-7d9') })).toBeInTheDocument();
    expect(screen.queryByText(NOTICE.unobserved.title)).toBeNull();
  });

  it('says the stretches nobody observed could not be read, and still draws the versions, with the gaps their versions name', async () => {
    const { history } = mount();
    await act(async () => {
      history.readsOf('versions')[0]?.answer(versionsOf([V3, V2, V1]));
      history.readsOf('coverage')[0]?.fail(new Error('The coverage could not be read.'));
      await Promise.resolve();
    });

    expect(screen.getByText(NOTICE.gaps.title)).toBeInTheDocument();
    expect(within(list()).getByText(/Nothing was recorded then\./)).toBeInTheDocument();
  });

  it('says a kind that records identity and relationships only is, draws no fact and no comparison for it, and says the kind is not compared', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, details: 'sensitive' } });
    await load(history, versionsOf([V3, V2]));

    expect(screen.getByText(NOTICE.sensitive.title)).toBeInTheDocument();
    expect(screen.getByText(HISTORY.detail.factsNotRecorded)).toBeInTheDocument();
    expect(screen.getByText(HISTORY.detail.labelsNotRecorded)).toBeInTheDocument();
    expect(screen.getByText(HISTORY.detail.sensitive)).toBeInTheDocument();
    expect(screen.queryByText('Status')).toBeNull();
    expect(within(list()).queryByText(/Restarts/)).toBeNull();
  });

  it('says a kind that does not say which of its facts to follow keeps them as last known', async () => {
    const { history } = mount({ followed: { ...FOLLOWED, details: 'undeclared' } });
    await load(history);

    expect(screen.getByText(NOTICE.undeclared.title)).toBeInTheDocument();
  });
});

describe('the way to the Graph page', () => {
  it('opens the object as it is now for the newest version, and as it was when the version began for another', async () => {
    const { history } = mount();
    await load(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));
    fireEvent.click(optionNamed(/First seen/));
    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(history.shown()).toEqual([{ reference: POD_REFERENCE }, { reference: POD_REFERENCE, at: T1 }]);
  });

  it('says why the Graph page did not open when the host would not', async () => {
    const { history } = mount({ show: () => ({ ok: false, reason: 'The Graph page is not available in this window.' }) });
    await load(history);

    fireEvent.click(screen.getByRole('button', { name: HISTORY.openInGraph }));

    expect(screen.getByText(HISTORY.openFailed('The Graph page is not available in this window.'))).toBeInTheDocument();
  });
});
