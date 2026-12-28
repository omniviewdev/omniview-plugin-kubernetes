import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useRecording } from '../../history/useRecording';
import { customResources } from '../../sidebar/customResources';
import { rowsOf } from '../detail/testing';
import { KIND_PALETTE, detailTarget } from '../index';
import { createRowSorter } from '../sort';
import { hostRecord } from '../testing';

import { certificateDefinition, certificateState } from './certificate';
import { useCertificateIssuance } from './issuance';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));
vi.mock('../../history/useRecording', () => ({ useRecording: vi.fn() }));

const binding = vi.mocked(runtime.useBinding);
const recording = vi.mocked(useRecording);

const TYPE = 'k8s:cert-manager.io/certificates';
const REQUEST = 'k8s:cert-manager.io/certificaterequests';

/** A Certificate as cert-manager 1.19 serves one that is issued. */
const issued = (over: { readonly spec?: object; readonly status?: object; readonly name?: string } = {}) => ({
  apiVersion: 'cert-manager.io/v1',
  kind: 'Certificate',
  metadata: { name: over.name ?? 'web', namespace: 'shop', uid: 'c1', creationTimestamp: '2026-11-01T10:00:00Z' },
  spec: { secretName: 'web-tls', issuerRef: { name: 'ca', kind: 'ClusterIssuer', group: 'cert-manager.io' }, commonName: 'web.shop', dnsNames: ['web.shop', 'web.shop.svc'], privateKey: { rotationPolicy: 'Always' }, ...over.spec },
  status: { conditions: [{ type: 'Ready', status: 'True', reason: 'Ready', message: 'Certificate is up to date and has not expired' }], notBefore: '2026-11-01T10:00:00Z', notAfter: '2027-01-30T10:00:00Z', renewalTime: '2026-12-31T10:00:00Z', revision: 3, ...over.status },
});
const record = (object: object, key?: string) => hostRecord(object, key, TYPE);

describe("cert-manager's Certificate", () => {
  it('says what its certificate is for and how long it holds, and no raw field', () => {
    const overview = certificateDefinition.detail!.overview!(record(issued()));

    expect(overview.state).toEqual({ word: 'Ready', role: 'healthy' });
    expect(rowsOf(overview).map(([label]) => label)).toEqual(['Common name', 'DNS names', 'Valid from', 'Valid to', 'Renews', 'Revision']);
    expect(overview.details.find((row) => row.label === 'Valid to')?.cell).toEqual({ kind: 'time', at: Date.parse('2027-01-30T10:00:00Z') });
    expect(overview.conditions).toMatchObject([{ type: 'Ready', message: 'Certificate is up to date and has not expired' }]);
  });

  it.each([
    ['Ready', [{ type: 'Ready', status: 'True' }]],
    ['Issuing', [{ type: 'Ready', status: 'False' }, { type: 'Issuing', status: 'True' }]],
    ['NotReady', [{ type: 'Ready', status: 'False' }]],
    ['Unknown', [{ type: 'Ready', status: 'Unknown' }]],
    ['Issuing', [{ type: 'Issuing', status: 'True' }]],
    [undefined, []],
  ])('is %s by its conditions', (word, conditions) => {
    expect(certificateState({ status: { conditions } })).toBe(word);
  });

  it('is Expired past its end, whatever it last reported, on the list and on the page', () => {
    const past = record(issued({ status: { notAfter: '2020-01-01T00:00:00Z' } }));

    expect(certificateDefinition.model.row(past).status).toEqual({ word: 'Expired', role: 'error' });
    expect(certificateDefinition.detail!.overview!(past).state).toEqual({ word: 'Expired', role: 'error' });
  });

  it('turns Expired on an open page when the certificate ends', () => {
    vi.useFakeTimers({ now: Date.parse('2027-01-30T09:59:00Z') });
    try {
      recording.mockReturnValue({ kind: 'reading' });
      binding.mockReturnValue({ data: undefined, state: { phase: 'idle' }, generation: 0, refresh: vi.fn() } as never);
      const shown = record(issued());
      const overview = certificateDefinition.detail!.overview!(shown);
      let state: string | undefined;
      renderHook(() => {
        useCertificateIssuance({ graph: undefined, pluginID: 'kubernetes', shown, record: shown, target: undefined, resolve: detailTarget });
        state = overview.state?.word;
      });
      expect(state).toBe('Ready');

      act(() => { vi.advanceTimersByTime(61_000); });
      expect(state).toBe('Expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns Expired within a minute of the computer waking past the end', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00Z') });
    try {
      recording.mockReturnValue({ kind: 'reading' });
      binding.mockReturnValue({ data: undefined, state: { phase: 'idle' }, generation: 0, refresh: vi.fn() } as never);
      const shown = record(issued());
      const overview = certificateDefinition.detail!.overview!(shown);
      let state: string | undefined;
      renderHook(() => {
        useCertificateIssuance({ graph: undefined, pluginID: 'kubernetes', shown, record: shown, target: undefined, resolve: detailTarget });
        state = overview.state?.word;
      });

      // The clock is past the end, months on, and the timer has counted none of it.
      vi.setSystemTime(Date.parse('2027-03-01T00:00:00Z'));
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(state).toBe('Expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it("links an owner by its group: another project's Certificate is not this one", () => {
    const owner = (apiVersion: string) => certificateDefinition.detail!.overview!(record({ ...issued(), metadata: { name: 'web', namespace: 'shop', ownerReferences: [{ apiVersion, kind: 'Certificate', name: 'web', controller: true }] } }), detailTarget).details.find((row) => row.label === 'Owner')?.cell;

    expect(owner('cert-manager.io/v1')).toMatchObject({ to: { page: 'certificate' } });
    expect(owner('networking.internal.knative.dev/v1alpha1')).toEqual({ kind: 'ref', text: 'Certificate web' });
    expect(detailTarget({ kind: 'Certificate', name: 'web', namespace: 'shop' })).toBeUndefined();
    expect(detailTarget({ group: 'apps', kind: 'Deployment', name: 'web', namespace: 'shop' })).toMatchObject({ page: 'deployment' });
  });

  it('lists the certificate that ends soonest first, and the ones never issued last', () => {
    expect(certificateDefinition.list.defaultSort).toEqual({ id: 'expires', direction: 'asc' });
    const rows = certificateDefinition.model.rows([
      record(issued({ name: 'later' }), 'a'),
      record(issued({ name: 'never', status: { notAfter: null } }), 'b'),
      record(issued({ name: 'soon', status: { notAfter: '2026-12-28T00:00:00Z' } }), 'c'),
    ]);

    expect(createRowSorter(certificateDefinition.fields, certificateDefinition.list.defaultSort)(rows).map((row) => row.name)).toEqual(['soon', 'later', 'never']);
  });

  it("has its own pages, and stays listed among the custom resources", () => {
    expect(KIND_PALETTE.resourceTarget({ provider: 'kubernetes', type: TYPE, id: 'web', scope: [{ dimension: 'namespace', value: 'shop' }] })).toMatchObject({ page: 'certificate' });
    const listed = customResources([{ type: TYPE, displayName: 'Certificate', presentation: { group: 'custom-resources' }, capabilities: [{ operation: 'enumerate' }] }] as never);
    expect(listed!.children![0]!.children![0]).toMatchObject({ page: 'certificates' });
  });
});

type Answer = runtime.GraphAnswers['neighbourhood'];
const node = (type: string, id: string, depth: number, createdAt?: number) => ({ resource: { reference: { address: { type, id, scope: [{ dimension: 'namespace', value: 'shop' }] } } }, depth, ...(createdAt === undefined ? {} : { attributes: { createdAt } }) });
const answer = (requests: readonly string[], partial = false): Answer =>
  ({ nodes: [node(TYPE, 'web', 0), ...requests.map((name) => node(REQUEST, name, 1))], edges: [], coverage: { partial, unobserved: [], unobservedTotal: 0 }, truncation: { truncated: false, causes: [] } }) as unknown as Answer;
const ready = { phase: 'ready', freshness: 'live', coverage: 'complete', source: { owner: 'graph', key: 'k' } } as runtime.DataState;
const bound = (data: Answer | undefined, state: runtime.DataState = ready) => {
  binding.mockReturnValue({ data, state, generation: 1, refresh: vi.fn(async () => undefined) } as never);
};
const followed = (types: readonly string[]) => {
  recording.mockReturnValue({ kind: 'ready', info: { available: true, recording: { connected: true, types: types.map((type) => ({ type, state: 'recording', partial: false })) } } } as never);
};

const graph = { host: {}, pluginID: 'kubernetes', route: { connection: 'kind-test' } } as never;
const card = (object: object = issued(), page: { readonly graph?: never } = { graph }) => {
  const shown = record(object);
  const { result } = renderHook(() => useCertificateIssuance({ graph: page.graph, pluginID: 'kubernetes', shown, record: shown, target: undefined, resolve: detailTarget }));
  const section = result.current.sections[0]!;
  return Object.fromEntries(section.kind === 'kv' ? section.rows.map((row) => [row.label, row.cell]) : []);
};

describe('the Issuance card of a Certificate', () => {
  beforeEach(() => {
    followed([REQUEST]);
    bound(answer(['web-2', 'web-10']));
  });

  it('links its Secret, its issuer in the same connection, and its requests, the latest first', () => {
    const rows = card();

    expect(rows.Secret).toEqual({ kind: 'ref', text: 'web-tls', to: { page: 'secret', params: { namespace: 'shop', name: 'web-tls' } } });
    expect(rows.Issuer).toEqual({ kind: 'ref', text: 'ClusterIssuer ca', to: { resource: { plugin: 'kubernetes', connection: 'kind-test', reference: { address: { provider: 'kubernetes', type: 'k8s:cert-manager.io/clusterissuers', scope: [], id: 'ca' } } } } });
    expect(rows.Requests).toMatchObject({ kind: 'tags', items: [{ text: 'web-10', to: { page: 'certificaterequest', params: { namespace: 'shop', name: 'web-10' } } }, { text: 'web-2' }] });
    expect(binding.mock.lastCall?.[0]).toMatchObject({ source: 'graph', read: 'neighbourhood', request: { up: 0, down: 1, relationships: ['owns'] } });
  });

  it("names an Issuer of its own namespace, and another project's issuer without a link", () => {
    expect(card(issued({ spec: { issuerRef: { name: 'local' } } })).Issuer).toMatchObject({ text: 'Issuer local', to: { resource: { reference: { address: { type: 'k8s:cert-manager.io/issuers', scope: [{ dimension: 'namespace', value: 'shop' }] } } } } });
    expect(card(issued({ spec: { issuerRef: { name: 'pca', kind: 'AWSPCAClusterIssuer', group: 'awspca.cert-manager.io' } } })).Issuer).toEqual({ kind: 'text', text: 'AWSPCAClusterIssuer pca' });
  });

  it('orders the requests by when they were made, and says that there may be more of an answer that is not whole', () => {
    bound({ ...answer([]), nodes: [node(TYPE, 'web', 0), node(REQUEST, 'web-zzz', 1, 1_000), node(REQUEST, 'web-aaa', 1, 2_000)] } as never);
    expect(card().Requests).toMatchObject({ items: [{ text: 'web-aaa' }, { text: 'web-zzz' }] });

    bound(answer(['web-1'], true));
    expect(card().Requests).toMatchObject({ items: [{ text: 'web-1' }, { text: 'More may exist' }] });
  });

  it('says there is no request only where the history read all of them', () => {
    bound(answer([]));
    expect(card().Requests).toEqual({ kind: 'text', text: 'None' });
    bound(answer([], true));
    expect(card().Requests).toEqual({ kind: 'text', text: 'Not known' });
    bound(answer([]), { ...ready, coverage: 'partial' });
    expect(card().Requests).toEqual({ kind: 'text', text: 'Not known' });
    followed([]);
    expect(card().Requests).toEqual({ kind: 'text', text: 'Not known' });
    expect(card(issued(), {}).Requests).toEqual({ kind: 'text', text: 'Not known' });
  });

  it('keeps its three rows while the requests are read or cannot be', () => {
    bound(undefined, { ...ready, phase: 'loading' });
    expect(Object.keys(card())).toEqual(['Secret', 'Issuer', 'Requests']);
    expect(card().Requests).toEqual({ kind: 'text', text: 'Reading…' });
    bound(undefined, { ...ready, phase: 'denied' });
    expect(card().Requests).toEqual({ kind: 'text', text: 'Not permitted' });
    bound(undefined, { ...ready, phase: 'failed' });
    expect(card().Requests).toEqual({ kind: 'text', text: 'Not read' });
  });
});
