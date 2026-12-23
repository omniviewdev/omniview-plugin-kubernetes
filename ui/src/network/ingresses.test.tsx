import { type GraphNeighbourhood, type GraphPageInfo } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPageGraph, type PageGraphDouble, targetOf } from '../history/testing';
import { infoOf, neighbourhoodOf, recordedOf, referenceOf } from '../history/testing';
import type { OverviewList } from '../kinds/detail/overview';

import { INGRESS_TYPE, ingressesSection, useIngresses, type IngressWords } from './ingresses';

// The Ingresses that route to a Service, from the host's history: the neighbourhood of the Service one step up the `uses` edges, drawn as rows, live. The history is the runtime's test double, which answers what the test says when it says it. What is under test is when
// the section is drawn (a handle, an Ingress kind the host follows), what it says as the answers come and the host tells that the history changed, and that it never says none for what it was not told.

afterEach(cleanup);

const SERVICE = 'k8s:/services';
const WEB = referenceOf(SERVICE, 'web');
const FOLLOWED = [recordedOf(SERVICE), recordedOf(INGRESS_TYPE)];
const words: IngressWords = { title: 'Ingresses', relation: 'this Service', none: 'No Ingress routes to this Service', noneDetail: 'No Ingress in shop names it as a backend.', where: 'in shop' };
const retry = vi.fn();

async function know(history: PageGraphDouble, info: GraphPageInfo = infoOf(FOLLOWED)) {
  await act(async () => {
    history.readsOf('info')[0]?.answer(info);
    await Promise.resolve();
  });
}

async function answer(history: PageGraphDouble, index: number, value: GraphNeighbourhood) {
  await act(async () => {
    history.readsOf('neighbourhood')[index]?.answer(value);
    await Promise.resolve();
  });
}

const routedBy = (names: readonly string[], namespace = 'shop'): GraphNeighbourhood =>
  neighbourhoodOf([{ reference: WEB, depth: 0 }, ...names.map((name) => ({ reference: referenceOf(INGRESS_TYPE, name, namespace), depth: -1 }))], names.map((_, index) => ({ source: 1 + index, target: 0, type: 'uses', label: 'routes to' })));

const titles = (section: OverviewList | undefined) => section?.rows.map((row) => (row.title.kind === 'text' || row.title.kind === 'ref' ? row.title.text : '?'));

describe('when the section is drawn', () => {
  it('cannot tell which Ingresses where the history of the connection is there and cannot be read', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));

    await act(async () => {
      history.readsOf('info')[0]?.answer(infoOf([], { available: false, reason: 'file', recording: undefined }));
      await Promise.resolve();
    });

    expect(result.current.state).toEqual({ kind: 'cannot' });
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('is not, and nothing is read, where the window has no history for the connection', () => {
    const { result } = renderHook(() => useIngresses(undefined, WEB));
    expect(result.current.state).toEqual({ kind: 'absent' });
    expect(ingressesSection(result.current.state, words, retry)).toBeUndefined();
  });

  it('reads the Ingresses that point at the object, one step up the uses edges, once the host says it follows them', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    expect(result.current.state).toEqual({ kind: 'absent' });

    await know(history);

    expect(history.readsOf('neighbourhood')).toHaveLength(1);
    expect(history.readsOf('neighbourhood')[0]?.request).toEqual({ target: targetOf(history, WEB), up: 1, down: 0, relationships: ['uses'], maxNodes: 250 });
    expect(titles(ingressesSection(result.current.state, words, retry))).toEqual(['Reading Ingresses']);
  });

  it("is a can't tell, and nothing is read, when the host does not follow Ingresses: never a zero", async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));

    await know(history, infoOf([recordedOf(SERVICE), recordedOf(INGRESS_TYPE, { state: 'stopped' })]));

    const section = ingressesSection(result.current.state, words, retry);
    expect(titles(section)).toEqual(["Can't tell which Ingresses"]);
    expect(section?.count).toBeUndefined();
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('says that the history is being cleared, and reads nothing until it has finished', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));

    await know(history, infoOf(FOLLOWED, { recording: { connected: true, environment: false, clearing: true, types: FOLLOWED, unrecordedRelationships: [] } }));

    expect(titles(ingressesSection(result.current.state, words, retry))).toEqual(['The history is being cleared']);
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });
});

describe('what the section says as the answers come', () => {
  it('lists each Ingress as a link, with what it does with the object, counted in the heading', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    await know(history);

    await answer(history, 0, routedBy(['web', 'bare']));

    const section = ingressesSection(result.current.state, words, retry);
    expect(section?.count).toBe(2);
    expect(section?.rows).toEqual([
      { id: expect.any(String), title: { kind: 'ref', text: 'bare' }, detail: 'Routes to this Service' },
      { id: expect.any(String), title: { kind: 'ref', text: 'web' }, detail: 'Routes to this Service' },
    ]);
  });

  it('says that none routes to the object only for an answer that is whole, as a count of zero', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    await know(history);

    await answer(history, 0, routedBy([]));

    const section = ingressesSection(result.current.state, words, retry);
    expect(section).toMatchObject({ count: 0, rows: [{ title: { text: 'No Ingress routes to this Service' }, detail: 'No Ingress in shop names it as a backend.' }] });
  });

  it('says that more may use the object, with no count, when a part of the connection was not observed or the answer was cut', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    await know(history);

    await answer(history, 0, { ...routedBy(['web']), coverage: { ...routedBy([]).coverage, partial: true } });
    let section = ingressesSection(result.current.state, words, retry);
    expect(section?.count).toBeUndefined();
    expect(titles(section)).toEqual(['More may use this', 'web']);

    await act(async () => {
      history.change({ data: true });
    });
    await answer(history, 1, { ...routedBy([]), truncation: { truncated: true, causes: ['nodes'] } });
    section = ingressesSection(result.current.state, words, retry);
    expect(titles(section)).toEqual(['Nothing found so far']);
    expect(section?.count).toBeUndefined();
  });

  it('is updated when the host tells that the history changed: an Ingress that comes and one that goes, one read at a time', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    await know(history);
    await answer(history, 0, routedBy(['web']));

    await act(async () => {
      history.change({ data: true });
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
    await answer(history, 1, routedBy(['web', 'late']));
    expect(ingressesSection(result.current.state, words, retry)?.count).toBe(2);

    await act(async () => {
      history.change({ data: true });
    });
    await answer(history, 2, routedBy(['late']));
    expect(titles(ingressesSection(result.current.state, words, retry))).toEqual(['late']);
  });

  it('says that the host is about to read the kind when it answers UNAVAILABLE, and that a read failed, with Retry', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useIngresses(history.page, WEB));
    await know(history);

    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail({ code: 'UNAVAILABLE', title: 'Unavailable', message: 'not just now' });
      await Promise.resolve();
    });
    expect(titles(ingressesSection(result.current.state, words, retry))).toEqual(['Not read yet']);

    await act(async () => {
      history.change({ data: true });
    });
    await act(async () => {
      history.readsOf('neighbourhood')[1]?.fail({ code: 'INTERNAL', title: 'Failed', message: 'no' });
      await Promise.resolve();
    });
    const section = ingressesSection(result.current.state, words, retry);
    expect(titles(section)).toEqual(["Couldn't read which Ingresses"]);
    section?.action?.onSelect();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
