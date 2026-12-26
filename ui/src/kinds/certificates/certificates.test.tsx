import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { customResources } from '../../sidebar/customResources';
import { KIND_PALETTE } from '../index';
import { useRowActions } from '../rowActions';
import { hostRecord } from '../testing';

import { useCertificateDecision } from './approval';
import { certificateRequestDefinition, certificateSigningRequestDefinition } from './definitions';
import { requestState } from './status';

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  callAction: vi.fn(),
  runAction: vi.fn(),
}));

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);
const condition = (type: string, more: object = {}) => ({ type, status: 'True', ...more });

// Each test asks of a signer of its own: what the cluster said of one is kept for a while.
const signing = (signer: string, ...conditions: object[]) =>
  hostRecord({ metadata: { name: 'csr-1', resourceVersion: '7' }, spec: { signerName: `example.com/${signer}`, username: 'jane', usages: ['client auth'] }, status: { conditions } }, undefined, 'k8s:certificates.k8s.io/certificatesigningrequests');

const decision = (record: ReturnType<typeof signing>) => renderHook(() => useCertificateDecision({ plugin: 'kubernetes', name: 'csr-1', panel: undefined, settings: undefined, record, route: { page: 'certificatesigningrequest', connection: record.route.connection, params: {} }, namespace: undefined, scope: '' }));
const labels = (hook: ReturnType<typeof decision>) => hook.result.current.commands?.secondary?.map(({ label }) => label);
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  call.mockReset().mockResolvedValue(runtime.jsonToValue({ approve: true }));
  run.mockReset().mockResolvedValue({ status: 'ok' } as never);
});

describe('a certificate request', () => {
  it.each([
    ['Pending', {}],
    ['Approved', { conditions: [condition('Approved')] }],
    ['Issued', { conditions: [condition('Approved'), condition('Ready', { reason: 'Issued' })], certificate: 'LS0t' }],
    ['Denied', { conditions: [condition('Denied'), condition('Ready', { status: 'False', reason: 'Denied' })] }],
    ['Failed', { conditions: [condition('Approved'), condition('Ready', { status: 'False', reason: 'Failed' })] }],
  ])('is %s by what its status holds', (state, status) => {
    expect(requestState({ status })).toBe(state);
  });

  it('has its own page, the cluster\'s and cert-manager\'s, and cert-manager\'s stays listed among the custom resources', () => {
    const at = (type: string, namespace?: string) => KIND_PALETTE.resourceTarget({ provider: 'kubernetes', type, id: 'one', scope: namespace === undefined ? [] : [{ dimension: 'namespace', value: namespace }] } as never);

    expect(at('k8s:certificates.k8s.io/certificatesigningrequests')).toMatchObject({ page: 'certificatesigningrequest' });
    expect(at('k8s:cert-manager.io/certificaterequests', 'shop')).toMatchObject({ page: 'certificaterequest' });
    const listed = customResources([{ type: 'k8s:cert-manager.io/certificaterequests', displayName: 'CertificateRequest', presentation: { group: 'custom-resources' }, capabilities: [{ operation: 'enumerate' }] }] as never);
    expect(listed!.children![0]!.children![0]).toMatchObject({ page: 'certificaterequests' });
  });

  it('offers Approve and Deny on its page while it waits, and runs the one pressed on the version that was seen', async () => {
    const record = signing('press');
    const page = decision(record);
    await settle();

    expect(labels(page)).toEqual(['Approve', 'Deny']);
    expect(call.mock.calls[0]![0].request.action).toBe('kubernetes.certificate-request-access.v1');

    run.mockResolvedValueOnce({ status: 'error', message: 'Certificate request changed.' } as never);
    await act(async () => { page.result.current.commands!.secondary![1]!.onSelect(); });

    expect(run.mock.calls[0]![0].request).toMatchObject({ action: 'kubernetes.certificate-request-deny.v1', input: runtime.jsonToValue({ resourceVersion: '7' }) });
    expect(page.result.current.operation).toMatchObject({ state: 'failed', title: 'Deny', text: 'Not denied: Certificate request changed' });
  });

  it('offers neither once it is decided, or where the cluster says the person may not, and both where that is not known', async () => {
    const decided = decision(signing('decided', condition('Denied')));
    await settle();
    expect(labels(decided)).toBeUndefined();
    expect(call).not.toHaveBeenCalled();

    call.mockResolvedValue(runtime.jsonToValue({ approve: false }));
    const refused = decision(signing('refused'));
    await settle();
    expect(labels(refused)).toBeUndefined();

    call.mockRejectedValue(new Error('no answer'));
    const unknown = decision(signing('unknown'));
    await settle();
    expect(labels(unknown)).toEqual(['Approve', 'Deny']);
  });

  it('has the same two in its row\'s menu, and none for a decided one', async () => {
    const waiting = signing('menu');
    const denied = signing('menu-denied', condition('Denied'));
    const { model, list, type } = certificateSigningRequestDefinition;
    renderHook(() => useRowActions(type, { plugin: 'kubernetes', connection: waiting.route.connection, scope: '', panel: undefined, settings: undefined, current: () => undefined }));
    const items = (record: typeof waiting) => list.rowMenu!(model.row(record)).map((item) => ('label' in item ? item.label : item.kind));

    expect(items(denied)).toEqual([]);
    expect(items(waiting)).toEqual(['Approve', 'Deny']);
    expect(certificateRequestDefinition.list.rowActions!.map(({ label }) => label)).toEqual(['Approve', 'Deny']);
  });
});
