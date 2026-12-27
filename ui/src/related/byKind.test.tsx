import type { DetailKvSection, DetailListSection, DetailSource } from '@omniviewdev/runtime/ui/pages/v1';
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

/** The card when all of it is asked for: the list of the users. */
const list = (source: DetailSource) => card(source) as unknown as DetailListSection;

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
  it('stands with its three rows from the first frame, and links each name to its page', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    expect(rows(result.current)).toEqual({ Ingresses: 'Reading…', Gateways: 'Reading…', Others: 'Reading…' });

    await know(history);
    expect(rows(result.current)).toEqual({ Ingresses: 'Reading…', Gateways: 'Reading…', Others: 'Reading…' });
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

    expect(rows(result.current)).toEqual({ Ingresses: ['More may exist', 'front'], Gateways: 'Not recorded', Others: 'None' });
  });

  it('says it is not recorded, and reads nothing, where the host does not record Secrets', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history, infoOf([recordedOf(INGRESS_TYPE)]));

    expect(rows(result.current)).toEqual({ Ingresses: 'Not recorded', Gateways: 'Not recorded', Others: 'Not recorded' });
    expect(history.readsOf('neighbourhood')).toHaveLength(0);
  });

  it('is not drawn where there is no history: none for the window, none in the build, or recording off', async () => {
    const built = createPageGraph();
    const off = createPageGraph();
    const a = mount(built);
    const b = mount(off);
    await know(built, { available: false, reason: 'notInBuild', historyStart: '', neighbourhoodDepth: 0 } as unknown as GraphPageInfo);
    await know(off, { ...infoOf([]), recording: undefined } as unknown as GraphPageInfo);

    for (const { result } of [a, b, mount(undefined)]) {
      expect(card(result.current)).toBeUndefined();
    }
  });

  it('does not come and go: a connection the host said has no history has no card from the first frame, and in a build with none no connection has one', async () => {
    const answered = async (info: GraphPageInfo) => {
      const history = createPageGraph();
      const mounted = mount(history);
      const first = card(mounted.result.current) !== undefined;
      await know(history, info);
      return { history, first };
    };
    const recorded = infoOf(EVERY);
    const off = { ...infoOf([]), recording: undefined } as unknown as GraphPageInfo;
    const notInBuild = { available: false, reason: 'notInBuild', historyStart: '', neighbourhoodDepth: 0 } as unknown as GraphPageInfo;
    await answered(recorded);

    // Recording off for one connection says nothing of another.
    const { history } = await answered(off);
    expect(card(mount(history).result.current)).toBeUndefined();
    expect((await answered(notInBuild)).first).toBe(true);
    // The build has none: the next connection does not show a card and take it back.
    expect((await answered(recorded)).first).toBe(false);
    expect((await answered(recorded)).first).toBe(true);
  });

  it('says what it could not ask where the host does not answer what it records', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await act(async () => {
      history.readsOf('info')[0]?.fail({ code: 'INTERNAL', title: 'Failed', message: 'no' });
      await Promise.resolve();
    });

    expect(rows(result.current)).toEqual({ Ingresses: 'Not read', Gateways: 'Not read', Others: 'Not read' });
  });

  it('says None of a Secret that does not exist yet and is named by nothing, and only where Secrets are observed whole', async () => {
    const absent = async (history: PageGraphDouble) => {
      await act(async () => {
        history.readsOf('neighbourhood')[0]?.fail({ code: 'NOT_FOUND', title: 'Not found', message: 'No such resource.' });
        await Promise.resolve();
      });
    };
    const whole = createPageGraph();
    const a = mount(whole);
    await know(whole);
    await absent(whole);
    expect(rows(a.result.current)).toEqual({ Ingresses: 'None', Gateways: 'None', Others: 'None' });
    expect(card(a.result.current)).toMatchObject({ count: 0 });
    expect(card(a.result.current).action).toBeUndefined();

    const partial = createPageGraph();
    const b = mount(partial);
    await know(partial, infoOf([recordedOf(SECRET, { state: 'interrupted' }), recordedOf(POD), recordedOf(INGRESS_TYPE), recordedOf(GATEWAY_TYPE)]));
    await absent(partial);
    expect(rows(b.result.current)).toEqual({ Ingresses: 'Not known', Gateways: 'Not known', Others: 'Not known' });

    // The empty answer names no type it could not read: a type the host stopped reading is one the person may not list, as on a certificate that is issued.
    const refused = createPageGraph();
    const c = mount(refused);
    await know(refused, infoOf([recordedOf(SECRET), recordedOf(POD), recordedOf(INGRESS_TYPE, { state: 'stopped' }), recordedOf(GATEWAY_TYPE)]));
    await absent(refused);
    expect(rows(c.result.current)).toEqual({ Ingresses: 'Not permitted', Gateways: 'None', Others: 'None' });
  });

  it('keeps an Ingress that something owns as the Ingress that names the Secret, and lists every user when asked, the count said once', async () => {
    const history = createPageGraph();
    const { result } = mount(history);
    await know(history);
    const names = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => referenceOf(INGRESS_TYPE, id));
    const owner = referenceOf(DEPLOYMENT, 'operator');
    await answer(
      history,
      neighbourhoodOf(
        [{ reference: TLS, depth: 0 }, ...names.map((reference) => ({ reference, depth: -1 })), { reference: owner, depth: -2 }],
        [...names.map((_, index) => ({ source: index + 1, target: 0, type: 'uses' })), { source: 7, target: 1, type: 'owns' }],
        { coverage: { ...COVERAGE, partial: true, unread: [{ connection: 'north', type: GATEWAY_TYPE, reason: 'refused' }] } },
      ),
    );

    // Every name goes to the row, which counts what it cannot fit: a count of the plugin's own would be counted as a name.
    expect(rows(result.current).Ingresses).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(card(result.current).action?.label).toBe('View all');

    act(() => card(result.current).action?.onSelect());
    expect(list(result.current)).toMatchObject({ kind: 'list', title: 'Used by', action: { label: 'Show fewer' } });
    expect(list(result.current).rows).toMatchObject([
      { title: { text: 'Gateways' }, detail: 'Not permitted' },
      ...names.map((reference) => ({ title: { text: reference.address.id }, detail: 'Ingress', to: { page: 'ingress', params: { name: reference.address.id } } })),
    ]);

    act(() => list(result.current).action?.onSelect());
    expect(card(result.current).kind).toBe('kv');
  });

  it('has no row for Gateways where the catalog is known and serves none, and keeps its place where that is not known', async () => {
    const history = createPageGraph();
    const without = mount(history, PLAN, { catalog: [{ type: INGRESS_TYPE }] });
    await know(history, infoOf([recordedOf(SECRET), recordedOf(POD), recordedOf(INGRESS_TYPE)]));
    expect(rows(without.result.current)).toEqual({ Ingresses: 'Reading…', Others: 'Reading…' });
    await answer(history, used([]));
    expect(rows(without.result.current)).toEqual({ Ingresses: 'None', Others: 'None' });
    expect(card(without.result.current).count).toBe(0);

    // Installed and not answering now: the catalog has no type of it, and the cluster has the group.
    const installed = createPageGraph();
    const unread = createPageGraph();
    const down = mount(installed, PLAN, { catalog: [{ type: INGRESS_TYPE }], capabilities: ['gateway-api'] });
    const unknown = mount(unread);
    await know(installed);
    await know(unread);
    for (const { result } of [down, unknown]) {
      expect(Object.keys(rows(result.current))).toEqual(['Ingresses', 'Gateways', 'Others']);
    }
  });

  it('stands before the certificate card on a TLS Secret, which comes later and would push it down, and last on a Certificate', async () => {
    const secretPlan = usedByPlan(secretDefinition.detail!.usedBy, recordOf(TLS, { type: 'kubernetes.io/tls' }), { kind: 'Secret', namespace: 'shop' })!;
    const onSecret = createPageGraph();
    const onCertificate = createPageGraph();
    const a = mount(onSecret, secretPlan);
    const b = mount(onCertificate);
    await know(onSecret);
    await know(onCertificate);

    // The certificate card of a Secret has priority 15 (`certs/cards.ts`).
    expect(card(a.result.current).priority).toBe(14);
    expect(card(b.result.current).priority).toBe(85);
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
