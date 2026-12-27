import type { DetailListSection } from '@omniviewdev/runtime/ui/pages/v1';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../testing';

import { useIngressCertificates } from './certificates';
import { ingressDefinition } from './definition';

const CERTIFICATES = 'k8s:cert-manager.io/certificates';
const host = vi.hoisted(() => ({
  types: [] as ReadonlyArray<{ readonly type: string }> | undefined,
  bound: undefined as unknown,
  phase: 'ready',
  records: [] as readonly unknown[],
  refreshed: 0,
}));

const refresh = vi.hoisted(() => () => {
  host.refreshed += 1;
  return Promise.resolve();
});

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useResourceTypes: () => ({ resourceTypes: { data: host.types } }),
  useBinding: (binding: unknown) => {
    host.bound = binding;
    return { data: binding === undefined ? undefined : host.records, state: { phase: binding === undefined ? 'idle' : host.phase }, refresh };
  },
}));

const ingress = (tls: readonly object[]) =>
  hostRecord({ apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name: 'web', namespace: 'shop' }, spec: { tls } }, undefined, ingressDefinition.type);
const WEB = ingress([{ hosts: ['web.example.test'], secretName: 'web-tls' }, { hosts: ['plain.example.test'] }]);

const certificate = (secretName: string, status: object) =>
  hostRecord({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: `for-${secretName}`, namespace: 'shop' }, spec: { secretName }, status }, undefined, CERTIFICATES);
const ready = (notAfter: string, status = 'True') => ({ conditions: [{ type: 'Ready', status }], notBefore: '2027-01-01T00:00:00Z', notAfter });

const rows = (shown = WEB) => {
  const { result } = renderHook(() => useIngressCertificates({ pluginID: 'kubernetes', shown, record: shown, target: undefined, resolve: undefined } as never));
  return (result.current.sections[0] as DetailListSection | undefined)?.rows;
};

beforeEach(() => {
  host.types = [{ type: CERTIFICATES }];
  host.phase = 'ready';
  host.records = [];
  host.bound = undefined;
  host.refreshed = 0;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2027-03-01T00:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("an Ingress's certificates", () => {
  it.each([
    ['2027-06-01T12:00:00Z', 'True', 'Expires in 3 months', 'healthy'],
    ['2027-03-05T12:00:00Z', 'True', 'Expires in 4 days', 'attention'],
    // Over is over, whatever cert-manager last said of it.
    ['2027-02-20T12:00:00Z', 'True', 'Expired 8 days ago', 'error'],
    ['2027-02-20T12:00:00Z', 'False', 'Expired 8 days ago', 'error'],
    // A state and days do not fit the card: one that is not ready says only its state.
    ['2027-06-01T12:00:00Z', 'False', 'Not ready', 'error'],
  ])('says the days of the ready or expired Certificate that writes the Secret, else its state (ends %s, Ready %s)', (notAfter, status, word, role) => {
    host.records = [certificate('other-tls', ready('2027-03-02T00:00:00Z')), certificate('web-tls', ready(notAfter, status))];

    const [first, second] = rows()!;
    expect(first!.meta).toEqual({ kind: 'status', label: word, role });
    expect(first!.title).toMatchObject({ kind: 'ref', text: 'web-tls' });
    // The controller's own certificate has no Secret to name.
    expect(second!.meta).toBeUndefined();
  });

  it('says only that it is being issued, though the old certificate has days left', () => {
    host.records = [certificate('web-tls', { ...ready('2027-06-01T12:00:00Z', 'False'), conditions: [{ type: 'Ready', status: 'False' }, { type: 'Issuing', status: 'True' }] })];

    expect(rows()![0]!.meta).toEqual({ kind: 'status', label: 'Issuing', role: 'progress' });
  });

  it.each([
    ['not yet due', '2027-03-03T00:00:00Z', 'healthy'],
    ['due', '2027-02-28T00:00:00Z', 'attention'],
  ])('warns of a certificate by when cert-manager renews it, not by the days left (renewal %s)', (_name, renewalTime, role) => {
    host.records = [certificate('web-tls', { ...ready('2027-03-05T04:00:00Z'), renewalTime })];

    expect(rows()![0]!.meta).toEqual({ kind: 'status', label: 'Expires in 4 days', role });
  });

  // cert-manager marks the second Certificate of one Secret as not ready: the one that wrote it is the answer, in whatever order they are listed.
  it.each([[['False', 'True']], [['True', 'False']]])('takes the ready one of two Certificates of one Secret (listed %s)', (states) => {
    host.records = states.map((status) => certificate('web-tls', ready('2027-06-01T12:00:00Z', status)));

    expect(rows()![0]!.meta).toEqual({ kind: 'status', label: 'Expires in 3 months', role: 'healthy' });
  });

  it('reads the Certificates again at the page\'s Refresh, and no longer once the page is gone', () => {
    const listeners = new Set<() => void | Promise<void>>();
    const onRefresh = (listener: () => void | Promise<void>) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    const { unmount } = renderHook(() => useIngressCertificates({ pluginID: 'kubernetes', shown: WEB, record: WEB, target: undefined, resolve: undefined, onRefresh } as never));
    for (const listener of listeners) void listener();
    expect(host.refreshed).toBe(1);

    unmount();
    expect(listeners.size).toBe(0);
  });

  it('reads the Certificates of its namespace, and no Secret', () => {
    rows();

    expect(host.bound).toEqual({ source: 'resources', plugin: 'kubernetes', connection: 'kind-test', type: CERTIFICATES, scope: [{ dimension: 'namespace', match: 'oneOf', values: ['shop'] }] });
  });

  it.each([
    ['no Certificate writes the Secret', () => { host.records = [certificate('other-tls', ready('2027-06-01T00:00:00Z'))]; }],
    ['the cluster has no cert-manager', () => { host.types = []; }],
    ['the Certificates are not permitted', () => { host.phase = 'denied'; }],
    ['the read failed', () => { host.phase = 'failed'; }],
  ])('says that the certificate was not read where %s, with the Secret still linked', (_name, given) => {
    given();

    const [first] = rows()!;
    expect(first!.meta).toEqual({ kind: 'text', text: 'Not read' });
    expect(first!.title).toMatchObject({ kind: 'ref', text: 'web-tls' });
  });

  it('says nothing of the certificate while the Certificates are read', () => {
    host.phase = 'loading';

    expect(rows()![0]!.meta).toBeUndefined();
  });

  it('adds nothing and reads nothing where the Ingress names no Secret', () => {
    expect(rows(ingress([{ hosts: ['plain.example.test'] }]))).toBeUndefined();
    expect(host.bound).toBeUndefined();
  });
});
