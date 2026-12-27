import type { DetailKvSection, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
import type { GraphNeighbourhood, GraphPageInfo, HostRecord, ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { COVERAGE, createPageGraph, type PageGraphDouble, DEPLOYMENT, POD, infoOf, neighbourhoodOf, recordedOf, referenceOf } from '../history/testing';
import { certificateDefinition } from '../kinds/certificates/certificate';
import { secretDefinition } from '../kinds/secrets/definition';

import { usedByPlan, type UsedByPlan } from './plan';
import { GATEWAY_TYPE, INGRESS_TYPE } from './usedBy';
import { useRelatedSections } from './useRelatedSections';

// The "Used by" card of a certificate (a TLS Secret, a Certificate): a row for each kind that names the Secret, standing from the start, and "None" only when the kind was observed whole.

afterEach(cleanup);

const SECRET = 'k8s:/secrets';
const CERTIFICATE = referenceOf('k8s:cert-manager.io/certificates', 'web');
const TLS = referenceOf(SECRET, 'web-tls');
const EDGE = referenceOf(GATEWAY_TYPE, 'edge', 'infra');
const FRONT = referenceOf(INGRESS_TYPE, 'front');

const recordOf = (reference: ResourceReference, body: unknown) => ({ record: { reference, body }, route: { connection: 'north' } }) as unknown as HostRecord;
const certificate = recordOf(CERTIFICATE, { spec: { secretName: 'web-tls' } });
const PLAN = usedByPlan(certificateDefinition.detail!.usedBy, certificate, { kind: 'Certificate', namespace: 'shop' })!;

const EVERY = [recordedOf(SECRET), recordedOf(POD), recordedOf(INGRESS_TYPE), recordedOf(GATEWAY_TYPE), recordedOf(DEPLOYMENT)];
const OVERVIEW = { kind: 'overview', sections: [] } as const;
const SOURCE: DetailSource = { state: { kind: 'ready' }, view: { tabs: { overview: OVERVIEW } }, refreshing: false, refresh: async () => undefined };

type Cluster = { readonly catalog?: ReadonlyArray<{ readonly type: string }> | undefined; readonly capabilities?: readonly string[] | undefined };

function mount(history: PageGraphDouble | undefined, plan: UsedByPlan = PLAN, cluster: Cluster = {}) {
  return renderHook(() =>
    useRelatedSections(SOURCE, {
      ...cluster,
      graph: history?.page,
      reference: CERTIFICATE,
      usedBy: plan,
      resolve: ({ kind, name }) => (kind === 'Gateway' || kind === 'Gateways' ? undefined : { page: kind.toLowerCase(), params: { name } }),
    }),
  );
}

async function know(history: PageGraphDouble, info: GraphPageInfo = infoOf(EVERY)) {
  await act(async () => {
    history.readsOf('info')[0]?.answer(info);
    await Promise.resolve();
  });
}

async function answer(history: PageGraphDouble, value: GraphNeighbourhood) {
  await act(async () => {
    history.readsOf('neighbourhood')[0]?.answer(value);
    await Promise.resolve();
  });
}

const card = (source: DetailSource): DetailKvSection => {
  const overview = source.view?.tabs.overview;
  const found = overview?.kind === 'overview' ? overview.sections.find((section) => section.id === 'usedby') : undefined;
  return found as DetailKvSection;
};

/** Each row by its label: its words, or the words of its tags. */
const rows = (source: DetailSource) =>
  Object.fromEntries(card(source).rows.map(({ label, cell }) => [label, cell.kind === 'tags' ? cell.items.map((item) => item.text) : cell.kind === 'text' ? cell.text : cell]));

const used = (users: readonly ResourceReference[], coverage: Partial<GraphNeighbourhood['coverage']> = {}) =>
  neighbourhoodOf(
    [{ reference: TLS, depth: 0 }, ...users.map((reference) => ({ reference, depth: -1 }))],
    users.map((_, index) => ({ source: index + 1, target: 0, type: 'uses' })),
    { coverage: { ...COVERAGE, ...coverage } },
  );

describe('the card of a certificate', () => {
  it('stands with its three rows before anything is read, reads what uses the Secret, and links each name to its page', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    expect(rows(result.current)).toEqual({ Ingresses: 'Reading…', Gateways: 'Reading…', Others: 'Reading…' });

    await know(history);
    expect(history.readsOf('neighbourhood')[0]?.request).toMatchObject({ target: { reference: { address: { type: SECRET, id: 'web-tls', scope: [{ dimension: 'namespace', value: 'shop' }] } } }, up: 3, down: 0 });
    await answer(history, used([FRONT, EDGE, referenceOf(DEPLOYMENT, 'hook')]));

    expect(rows(result.current)).toEqual({ Ingresses: ['front'], Gateways: ['infra/edge'], Others: ['Deployment hook'] });
    expect(card(result.current)).toMatchObject({ kind: 'kv', title: 'Used by', count: 3 });
    const links = card(result.current).rows.map(({ cell }) => (cell.kind === 'tags' ? cell.items[0]?.to : undefined));
    expect(links).toMatchObject([
      { page: 'ingress', params: { name: 'front' } },
      { resource: { plugin: 'kubernetes', connection: history.page.route.connection, reference: { address: { type: GATEWAY_TYPE, id: 'edge', scope: [{ dimension: 'namespace', value: 'infra' }] } } } },
      { page: 'deployment' },
    ]);
  });

  it('says None for each kind only when the answer is whole, a type that names no Secret taking nothing from it', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history);
    await answer(history, used([], { partial: true, unread: [{ connection: 'north', type: 'k8s:/nodes', reason: 'refused' }] }));

    expect(rows(result.current)).toEqual({ Ingresses: 'None', Gateways: 'None', Others: 'None' });
    expect(card(result.current).count).toBe(0);
  });

  it('says a kind that is refused is not permitted, and beside what it names that there may be more', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history);
    await answer(history, used([FRONT], { partial: true, unread: [{ connection: 'north', type: GATEWAY_TYPE, reason: 'refused' }, { connection: 'north', type: POD, reason: 'pending' }] }));

    expect(rows(result.current)).toEqual({ Ingresses: ['front'], Gateways: 'Not permitted', Others: 'Not read yet' });
    expect(card(result.current).count).toBeUndefined();
  });

  it('says what the host does not record, and more may exist of a kind it lists only in part', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history, infoOf([recordedOf(SECRET), recordedOf(POD), recordedOf(INGRESS_TYPE, { partial: true })]));
    await answer(history, used([FRONT]));

    expect(rows(result.current)).toEqual({ Ingresses: ['front', 'More may exist'], Gateways: 'Not recorded', Others: 'None' });
  });

  it('says it is not recorded, and reads nothing, where the host does not record Secrets and where the window has no history', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history, infoOf([recordedOf(INGRESS_TYPE)]));
    const none = mount(undefined);

    for (const source of [result.current, none.result.current]) {
      expect(rows(source)).toEqual({ Ingresses: 'Not recorded', Gateways: 'Not recorded', Others: 'Not recorded' });
    }
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('has no row for Gateways where the catalog is known and serves none, and keeps its place where that is not known', async () => {
    const history = createPageGraph();
    const without = mount(history, PLAN, { catalog: [{ type: INGRESS_TYPE }] });
    expect(rows(without.result.current)).toEqual({ Ingresses: 'Reading…', Others: 'Reading…' });
    await know(history, infoOf([recordedOf(SECRET), recordedOf(POD), recordedOf(INGRESS_TYPE)]));
    await answer(history, used([]));
    expect(rows(without.result.current)).toEqual({ Ingresses: 'None', Others: 'None' });
    expect(card(without.result.current).count).toBe(0);

    // Installed and not answering now: the catalog has no type of it, and the cluster has the group.
    const down = mount(undefined, PLAN, { catalog: [{ type: INGRESS_TYPE }], capabilities: ['gateway-api'] });
    const unknown = mount(undefined);
    for (const { result } of [down, unknown]) {
      expect(Object.keys(rows(result.current))).toEqual(['Ingresses', 'Gateways', 'Others']);
    }
  });

  it('keeps an Ingress that something owns as the Ingress that names the Secret, and shows four until asked for all', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history);
    const names = ['a', 'b', 'c', 'd', 'e'].map((id) => referenceOf(INGRESS_TYPE, id));
    const owner = referenceOf(DEPLOYMENT, 'operator');
    await answer(
      history,
      neighbourhoodOf(
        [{ reference: TLS, depth: 0 }, ...names.map((reference) => ({ reference, depth: -1 })), { reference: owner, depth: -2 }],
        [...names.map((_, index) => ({ source: index + 1, target: 0, type: 'uses' })), { source: 6, target: 1, type: 'owns' }],
      ),
    );

    expect(rows(result.current).Ingresses).toEqual(['a', 'b', 'c', 'd', '+1']);
    act(() => card(result.current).action?.onSelect());
    expect(rows(result.current).Ingresses).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('offers to read again when the read fails', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history);
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.fail({ code: 'INTERNAL', title: 'Failed', message: 'no' });
      await Promise.resolve();
    });

    expect(rows(result.current)).toEqual({ Ingresses: 'Not read', Gateways: 'Not read', Others: 'Not read' });
    await act(async () => {
      card(result.current).action?.onSelect();
      await Promise.resolve();
    });
    expect(history.readsOf('neighbourhood')).toHaveLength(2);
  });

  it('is the card of a TLS Secret, and not of another Secret, and of no Certificate that names none', () => {
    const own = { kind: 'Secret', namespace: 'shop' };
    const { usedBy } = secretDefinition.detail!;
    expect(usedByPlan(usedBy, recordOf(TLS, { type: 'kubernetes.io/tls' }), own)?.byKind).toBe(true);
    expect(usedByPlan(usedBy, recordOf(TLS, { type: 'Opaque' }), own)?.byKind).toBeUndefined();
    expect(usedByPlan(certificateDefinition.detail!.usedBy, recordOf(CERTIFICATE, { spec: {} }), { kind: 'Certificate', namespace: 'shop' })).toBeUndefined();
  });
});
