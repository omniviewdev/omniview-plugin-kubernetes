import type { ContextV1, DetailListSection, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import { createHistoryDouble, type GraphHistoryNeighbourhood, type HistoryDouble, type HistoryHostV1, type HistoryInfoV1, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { CONFIG_MAP, DEPLOYMENT, POD, REPLICA_SET, infoOf, neighbourhoodOf, recordedOf, referenceOf } from '../history/testing';

import { POD_USERS, STORAGE_USERS, type UsedByPlan } from './plan';
import { SHOWN } from './section';
import { POD_TYPE } from './usedBy';
import { useRelatedSections } from './useRelatedSections';

// What the page of an object adds to its Overview from the host's history: the Used by card, live. The history is the runtime's test double, which answers what the test says when it says it. What is under test is when the card is drawn (a handle, a kind
// the host follows, Pods the host reads) and what it says as the answers come and the host tells that the history changed: a Pod that comes, a Deployment that goes, a read that fails, a part that was not observed.

afterEach(cleanup);

const CONFIG = referenceOf(CONFIG_MAP, 'app-config');
const OWN = { id: 'facts', kind: 'kv', title: 'Facts', rows: [] } as const;
const OVERVIEW = { kind: 'overview', sections: [OWN] } as const;

const sourceOf = (view: DetailSource['view'] = { tabs: { overview: OVERVIEW } }): DetailSource => ({ state: { kind: 'ready' }, view, refreshing: false, refresh: async () => undefined });
const contextOf = (history: HistoryHostV1 | undefined): ContextV1 => ({ plugin: 'kubernetes', route: { page: 'configmap', connection: 'north', params: { namespace: 'shop', name: 'app-config' } }, ...(history === undefined ? {} : { history }) });

type Mounted = { readonly history: HistoryHostV1 | undefined; readonly reference: ResourceReference | undefined; readonly source: DetailSource; readonly usedBy: boolean; readonly plan?: UsedByPlan };

const planOf = (reference: ResourceReference): UsedByPlan => ({ up: 3, follows: [POD_TYPE], users: POD_USERS, scope: 'shop', subject: 'this ConfigMap', reference, qualified: false });

function mount(over: Partial<Mounted> = {}) {
  const props: Mounted = { history: undefined, reference: CONFIG, source: sourceOf(), usedBy: true, ...over };
  return renderHook(
    (input: Mounted) => useRelatedSections(input.source, { context: contextOf(input.history), reference: input.reference, usedBy: input.plan ?? (input.usedBy && input.reference !== undefined ? planOf(input.reference) : undefined), resolve: () => undefined }),
    { initialProps: props },
  );
}

const FOLLOWED = [recordedOf(CONFIG_MAP, { details: 'sensitive' }), recordedOf(POD)];
const UNAVAILABLE = { code: 'UNAVAILABLE', title: 'Unavailable', message: 'The history of this kind is not being read just now.' };

async function know(history: HistoryDouble, info: HistoryInfoV1 = infoOf(FOLLOWED)) {
  await act(async () => {
    history.readsOf('info')[0]?.answer(info);
    await Promise.resolve();
  });
}

const card = (source: DetailSource): DetailListSection | undefined => {
  const overview = source.view?.tabs.overview;
  return overview?.kind === 'overview' ? overview.sections.find((section): section is DetailListSection => section.id === 'usedby') : undefined;
};

/** What the host answers for the object: the Pods of a Deployment, and the Deployment's own template. */
const api = (pods: readonly string[]): GraphHistoryNeighbourhood =>
  neighbourhoodOf(
    [{ reference: CONFIG, depth: 0 }, { reference: referenceOf(DEPLOYMENT, 'api'), depth: -1 }, { reference: referenceOf(REPLICA_SET, 'api-7d9'), depth: -2 }, ...pods.map((id) => ({ reference: referenceOf(POD, id), depth: -1 }))],
    [
      { source: 1, target: 0, type: 'uses' },
      { source: 1, target: 2, type: 'owns' },
      ...pods.flatMap((_, index) => [
        { source: 3 + index, target: 0, type: 'uses' },
        { source: 2, target: 3 + index, type: 'owns' },
      ]),
    ],
  );

async function answer(history: HistoryDouble, index: number, value: GraphHistoryNeighbourhood) {
  await act(async () => {
    history.readsOf('neighbourhood')[index]?.answer(value);
    await Promise.resolve();
  });
}

describe('when the card is drawn', () => {
  it('is not, and nothing is read, where the window has no history for the connection', () => {
    const props = { source: sourceOf() };
    expect(mount(props).result.current).toBe(props.source);
  });

  it('is not until the host has said what it records, and then it is drawn last in the Overview, reading what uses the object', async () => {
    const history = createHistoryDouble();
    const props = { history: history.host, source: sourceOf() };
    const { result } = mount(props);
    expect(result.current).toBe(props.source);

    await know(history);

    expect(result.current.view?.tabs.overview).toMatchObject({ kind: 'overview', sections: [OWN, { id: 'usedby', kind: 'list', title: 'Used by', placement: 'aside' }] });
    expect(card(result.current)?.rows).toMatchObject([{ id: 'loading', title: 'Reading what uses this' }]);
    expect(history.readsOf('neighbourhood')).toHaveLength(1);
    expect(history.readsOf('neighbourhood')[0]?.request).toEqual({ reference: CONFIG, up: 3, down: 0, relationships: ['uses', 'owns'], maxNodes: 250 });
  });

  it('is not, and nothing is read, for a kind that has no such card, for a kind the host does not follow, and before the object is shown', async () => {
    const none = createHistoryDouble();
    const unfollowed = createHistoryDouble();
    const unshown = createHistoryDouble();
    const a = mount({ history: none.host, usedBy: false });
    const b = mount({ history: unfollowed.host });
    const c = mount({ history: unshown.host, source: { ...sourceOf(), view: undefined } });

    await know(none);
    await know(unfollowed, infoOf([recordedOf(POD)]));
    await know(unshown);

    for (const { result } of [a, b, c]) {
      expect(card(result.current)).toBeUndefined();
    }
    expect(none.readsOf('neighbourhood')).toHaveLength(0);
    expect(unfollowed.readsOf('neighbourhood')).toHaveLength(0);
    expect(unshown.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('is a can\'t tell, and nothing is read, when the host does not read Pods: it is never a zero', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });

    await know(history, infoOf([recordedOf(CONFIG_MAP, { details: 'sensitive' }), recordedOf(POD, { state: 'stopped' })]));

    expect(card(result.current)).toMatchObject({ rows: [{ id: 'cannot', title: "Can't tell what uses this ConfigMap" }] });
    expect(card(result.current)?.count).toBeUndefined();
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('says that the history is being cleared and reads nothing until it has finished', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });

    await know(history, infoOf(FOLLOWED, { recording: { connected: true, environment: false, clearing: true, types: FOLLOWED, unrecordedRelationships: [] } }));

    expect(card(result.current)?.rows).toMatchObject([{ id: 'clearing' }]);
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });
});

describe('what the card says as the answers come', () => {
  it('counts what uses the object once the answer is whole, as one row for the Deployment with its Pods', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });
    await know(history);

    await answer(history, 0, api(['api-7d9-a', 'api-7d9-b']));

    expect(card(result.current)).toMatchObject({ count: 1, rows: [{ title: 'Deployment api', meta: '2 Pods' }] });
  });

  it('follows the Pods that come and go: it reads again when the host says the history changed, and says the new number', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });
    await know(history);
    await answer(history, 0, api(['api-7d9-a']));
    expect(card(result.current)?.rows).toMatchObject([{ meta: '1 Pod' }]);

    await act(async () => {
      history.change({ data: true });
      await Promise.resolve();
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    // The second read has not answered: what is drawn stays drawn.
    expect(card(result.current)?.rows).toMatchObject([{ meta: '1 Pod' }]);

    await answer(history, 1, api(['api-7d9-a', 'api-7d9-b', 'api-7d9-c']));
    expect(card(result.current)?.rows).toMatchObject([{ meta: '3 Pods' }]);

    await act(async () => {
      history.change({ data: true });
      await Promise.resolve();
    });
    await answer(history, 2, neighbourhoodOf([{ reference: CONFIG, depth: 0 }]));
    expect(card(result.current)).toMatchObject({ count: 0, rows: [{ id: 'none', title: 'Not used by any Pod in shop' }] });
  });

  it('does not read again for a change that is not of the history\'s data or of what it records', async () => {
    const history = createHistoryDouble();
    mount({ history: history.host });
    await know(history);
    await answer(history, 0, api([]));

    await act(async () => {
      history.change({ data: false, recording: false, record: true });
      await Promise.resolve();
    });

    expect(history.readsOf('neighbourhood')).toHaveLength(1);
  });

  it('says that more may use the object, with no count, when a part of the namespace was not observed, and never that nothing does', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });
    await know(history);

    await answer(history, 0, neighbourhoodOf([{ reference: CONFIG, depth: 0 }], [], { coverage: { partial: true, unobserved: [], unobservedTotal: 1, historyStart: '', beforeHistoryStart: false, skipped: [] } }));

    expect(card(result.current)?.count).toBeUndefined();
    expect(card(result.current)?.rows).toMatchObject([{ id: 'incomplete', title: 'Nothing found so far' }]);
  });

  it('says the read failed with a Retry that reads again, and says not read yet for a kind the host is about to read', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history: history.host });
    await know(history);

    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail(UNAVAILABLE);
      await Promise.resolve();
    });
    expect(card(result.current)?.rows).toMatchObject([{ id: 'starting' }]);

    await act(async () => {
      history.change({ data: true });
      await Promise.resolve();
    });
    await act(async () => {
      history.readsOf('neighbourhood')[1]?.fail(new Error('The history could not be read.'));
      await Promise.resolve();
    });
    expect(card(result.current)).toMatchObject({ rows: [{ id: 'failed' }], action: { label: 'Retry' } });

    await act(async () => {
      card(result.current)?.action?.onSelect();
      await Promise.resolve();
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(3);
    await answer(history, 2, api(['api-7d9-a']));
    expect(card(result.current)?.rows).toMatchObject([{ title: 'Deployment api' }]);
  });

  it('shows the first rows, offers all of them and goes back, and begins closed again for another object', async () => {
    const history = createHistoryDouble();
    const many = neighbourhoodOf(
      [{ reference: CONFIG, depth: 0 }, ...Array.from({ length: SHOWN + 2 }, (_, index) => ({ reference: referenceOf(DEPLOYMENT, `w${String(index).padStart(2, '0')}`), depth: -1 }))],
      Array.from({ length: SHOWN + 2 }, (_, index) => ({ source: 1 + index, target: 0, type: 'uses' })),
    );
    const { result, rerender } = mount({ history: history.host });
    await know(history);
    await answer(history, 0, many);
    expect(card(result.current)?.rows).toHaveLength(SHOWN);

    act(() => {
      card(result.current)?.action?.onSelect();
    });
    expect(card(result.current)?.rows).toHaveLength(SHOWN + 2);
    expect(card(result.current)?.action?.label).toBe('Show fewer');

    act(() => {
      rerender({ history: history.host, reference: referenceOf(CONFIG_MAP, 'other'), source: sourceOf(), usedBy: true });
    });
    await answer(history, 1, many);
    expect(card(result.current)?.rows).toHaveLength(SHOWN);
  });

  it('keeps what the page added to its Overview and the host\'s outlets, and leaves the other tabs as they were', async () => {
    const history = createHistoryDouble();
    const outlet = { point: 'k8s.configmap.overview', context: {} };
    const source = sourceOf({ tabs: { overview: { ...OVERVIEW, outlets: [outlet] }, editor: { kind: 'custom', content: 'editor' } } });
    const { result } = mount({ history: history.host, source });
    await know(history);

    expect(result.current.view?.tabs.overview).toMatchObject({ outlets: [outlet], sections: [OWN, { id: 'usedby' }] });
    expect(result.current.view?.tabs.editor).toBe(source.view?.tabs.editor);
    expect(result.current.state).toBe(source.state);
  });

  it('stops listening when the page goes', async () => {
    const history = createHistoryDouble();
    const { unmount } = mount({ history: history.host });
    await know(history);

    unmount();

    expect(history.listening()).toEqual({ changes: 0, live: 0 });
  });
});

describe('the card of the object another is bound to, and of a class that claims and volumes use', () => {
  const PVC = 'k8s:/persistentvolumeclaims';
  const PV = 'k8s:/persistentvolumes';
  const CLAIM = referenceOf(PVC, 'data');

  it('reads the history for the claim, and not for the volume the page is of', async () => {
    const history = createHistoryDouble();
    const volume = referenceOf(PV, 'pv-1', '');
    const { result } = mount({ history: history.host, reference: volume, plan: { ...planOf(CLAIM), subject: 'claim shop/data' } });

    await know(history, infoOf([recordedOf(PVC), recordedOf(POD)]));

    expect(history.readsOf('neighbourhood')[0]?.request).toEqual({ reference: CLAIM, up: 3, down: 0, relationships: ['uses', 'owns'], maxNodes: 250 });
    expect(card(result.current)?.rows).toMatchObject([{ id: 'loading' }]);
    await answer(history, 0, neighbourhoodOf([{ reference: CLAIM, depth: 0 }], []));
    expect(card(result.current)).toMatchObject({ count: 0, rows: [{ title: 'Not used by any Pod in shop', detail: 'No Pod or workload in shop refers to claim shop/data.' }] });
  });

  it('reads as far up as the kind says, and says it cannot tell when the host reads one of the kinds of user and not the other', async () => {
    const history = createHistoryDouble();
    const storage: UsedByPlan = { ...planOf(referenceOf('k8s:storage.k8s.io/storageclasses', 'fast', '')), up: 1, follows: [PVC, PV], users: STORAGE_USERS, scope: 'this cluster', qualified: true };
    const reading = mount({ history: history.host, reference: storage.reference, plan: storage });
    const half = createHistoryDouble();
    const cannot = mount({ history: half.host, reference: storage.reference, plan: storage });

    await know(history, infoOf([recordedOf('k8s:storage.k8s.io/storageclasses'), recordedOf(PVC), recordedOf(PV)]));
    await know(half, infoOf([recordedOf('k8s:storage.k8s.io/storageclasses'), recordedOf(PVC), recordedOf(PV, { state: 'stopped' })]));

    expect(history.readsOf('neighbourhood')[0]?.request).toMatchObject({ up: 1 });
    expect(card(reading.result.current)?.rows).toMatchObject([{ id: 'loading', detail: 'Looking at the claims and volumes in this cluster.' }]);
    expect(half.readsOf('neighbourhood')).toHaveLength(0);
    expect(card(cannot.result.current)?.rows).toMatchObject([{ id: 'cannot', title: "Can't tell what uses this ConfigMap" }]);
  });
});
