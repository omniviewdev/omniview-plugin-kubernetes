import type { ContextV1, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import { type GraphPageInfo, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { isValidElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PageGraph } from './pageGraph';
import { createPageGraph, type PageGraphDouble } from './testing';
import { CONFIG_MAP, DEPLOYMENT, DEPLOYMENT_REFERENCE, POD, POD_REFERENCE, at, infoOf, recordedOf, referenceOf } from './testing';
import { useHistoryTabs } from './useHistoryTabs';

// What an object's page offers of the history. The handle is the runtime's test double: it answers what the test says, when it says it. What is under test is when a tab is offered (a handle, a view, an object, and the host saying it follows
// the kind) and when none is: the answer that has not come, the one that failed and a kind that is not followed each offer nothing.

afterEach(cleanup);

const OVERVIEW = { kind: 'custom', content: 'overview' } as const;

const sourceOf = (view: DetailSource['view'] = { tabs: { overview: OVERVIEW } }): DetailSource => ({ state: { kind: 'ready' }, view, refreshing: false, refresh: async () => undefined });

type Mounted = { readonly history: PageGraph | undefined; readonly reference: ResourceReference | undefined; readonly kind: string; readonly source: DetailSource };

function mount(over: Partial<Mounted> = {}) {
  const props: Mounted = { history: undefined, reference: POD_REFERENCE, kind: 'Pod', source: sourceOf(), ...over };
  return renderHook((input: Mounted) => useHistoryTabs(input.source, { graph: input.history, reference: input.reference, name: 'web-7d9', kind: input.kind }), { initialProps: props });
}

const tabIds = (source: DetailSource): readonly string[] | undefined => source.view?.extraTabs?.map((tab) => tab.id);

/** The key of the element that draws a tab: a tab that is drawn again with another key is another tab, with nothing of what the first held. */
function keyOf(source: DetailSource, id: string): string | undefined {
  const tab = source.view?.tabs[id];
  return tab?.kind === 'custom' && isValidElement(tab.content) ? (tab.content.key ?? undefined) : undefined;
}

/** The host says what it records: the first `info` read is answered. */
async function know(history: PageGraphDouble, info: GraphPageInfo) {
  await act(async () => {
    history.readsOf('info')[0]?.answer(info);
    await Promise.resolve();
  });
}

describe('when a page offers the history\'s tabs', () => {
  it('offers none, and reads nothing, where the window has no history for the connection', () => {
    const props = { source: sourceOf() };

    const { result } = mount(props);

    expect(result.current).toBe(props.source);
  });

  it('offers none until the host has said what it records, and then a History tab and a Topology tab for a Pod, as the view\'s extra tabs', async () => {
    const history = createPageGraph();
    const props = { history: history.page, source: sourceOf() };
    const { result } = mount(props);

    expect(history.readsOf('info')).toHaveLength(1);
    expect(result.current).toBe(props.source);

    await know(history, infoOf([recordedOf(POD)]));

    expect(tabIds(result.current)).toEqual(['history', 'topology']);
    expect(result.current.view?.tabs).toMatchObject({ overview: OVERVIEW, history: { kind: 'custom', fill: true }, topology: { kind: 'custom', fill: true } });
    expect(result.current.view?.extraTabs).toEqual([
      { id: 'history', label: 'History', icon: 'history' },
      { id: 'topology', label: 'Topology', icon: 'network' },
    ]);
  });

  it.each(['Deployment', 'StatefulSet', 'DaemonSet'])('offers a %s both tabs, and a kind that owns nothing the History tab alone', async (kind) => {
    const history = createPageGraph();
    const owner = mount({ history: history.page, kind, reference: DEPLOYMENT_REFERENCE });
    const other = createPageGraph();
    const config = mount({ history: other.page, kind: 'ConfigMap', reference: referenceOf(CONFIG_MAP, 'settings') });

    await know(history, infoOf([recordedOf(DEPLOYMENT)]));
    await know(other, infoOf([recordedOf(CONFIG_MAP, { details: 'sensitive' })]));

    expect(tabIds(owner.result.current)).toEqual(['history', 'topology']);
    expect(tabIds(config.result.current)).toEqual(['history']);
    expect(config.result.current.view?.tabs).not.toHaveProperty('topology');
  });

  it('offers none for a kind the host does not follow, for a history that cannot serve the connection, and for an answer that failed', async () => {
    const unfollowed = createPageGraph();
    const unavailable = createPageGraph();
    const failed = createPageGraph();
    const a = mount({ history: unfollowed.page });
    const b = mount({ history: unavailable.page });
    const c = mount({ history: failed.page });

    await know(unfollowed, infoOf([recordedOf(POD, { state: 'overLimit' })]));
    await know(unavailable, infoOf([recordedOf(POD)], { available: false, reason: 'file' }));
    await act(async () => {
      failed.readsOf('info')[0]?.fail(new Error('The history could not be read.'));
      await Promise.resolve();
    });

    for (const { result } of [a, b, c]) {
      expect(tabIds(result.current)).toBeUndefined();
    }
  });

  it('offers none before the object is read or shown, and keeps the tabs the page already offered when it offers its own', async () => {
    const history = createPageGraph();
    const unread = mount({ history: history.page, reference: undefined });
    const unshown = mount({ history: history.page, source: { ...sourceOf(), view: undefined } });
    const withOwn = mount({ history: history.page, source: sourceOf({ tabs: { overview: OVERVIEW }, extraTabs: [{ id: 'logs', label: 'Logs' }] }) });

    await act(async () => {
      for (const read of history.readsOf('info')) {
        read.answer(infoOf([recordedOf(POD)]));
      }

      await Promise.resolve();
    });

    expect(tabIds(unread.result.current)).toBeUndefined();
    expect(unshown.result.current.view).toBeUndefined();
    expect(tabIds(withOwn.result.current)).toEqual(['logs', 'history', 'topology']);
  });

  it('reads what the host records once for each handle, and ends the read when the page goes', async () => {
    const history = createPageGraph();
    const { rerender, unmount } = mount({ history: history.page });

    rerender({ history: history.page, reference: POD_REFERENCE, kind: 'Pod', source: sourceOf() });
    expect(history.readsOf('info')).toHaveLength(1);

    unmount();
    expect(history.readsOf('info')[0]?.aborted()).toBe(true);
  });

  it('asks again when the connection\'s handle is another, and drops the tabs until the other has answered', async () => {
    const first = createPageGraph();
    const second = createPageGraph();
    const { result, rerender } = mount({ history: first.page });
    await know(first, infoOf([recordedOf(POD)]));
    expect(tabIds(result.current)).toEqual(['history', 'topology']);

    rerender({ history: second.page, reference: POD_REFERENCE, kind: 'Pod', source: sourceOf() });

    expect(tabIds(result.current)).toBeUndefined();
    expect(second.readsOf('info')).toHaveLength(1);
  });

  it('asks the host what it records again when it says that changed, and for nothing else however long the page stays', async () => {
    vi.useFakeTimers();
    try {
      const history = createPageGraph();
      mount({ history: history.page });
      await know(history, infoOf([recordedOf(POD)]));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(history.readsOf('info')).toHaveLength(1);
      act(() => {
        history.change({ recording: true });
      });

      expect(history.readsOf('info')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('makes each tab another one when the history was cleared, so that what it drew of what was deleted is dropped at once, and still offers it while the history is being cleared', async () => {
    const history = createPageGraph();
    const { result } = mount({ history: history.page });
    await know(history, infoOf([recordedOf(POD)]));
    const before = { history: keyOf(result.current, 'history'), topology: keyOf(result.current, 'topology') };
    act(() => {
      history.change({ recording: true });
    });

    const types = [recordedOf(POD, { state: 'starting' })];
    await act(async () => {
      history.readsOf('info')[1]?.answer(infoOf(types, { recording: { connected: true, environment: false, cleared: at('2026-12-05T10:00:00Z'), clearing: true, types, unrecordedRelationships: [] } }));
      await Promise.resolve();
    });

    expect(tabIds(result.current)).toEqual(['history', 'topology']);
    expect(keyOf(result.current, 'history')).not.toBe(before.history);
    expect(keyOf(result.current, 'topology')).not.toBe(before.topology);
  });
});
