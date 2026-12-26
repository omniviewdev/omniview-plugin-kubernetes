import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { customResources } from '../../sidebar/customResources';
import { KIND_PALETTE } from '../index';
import { useRowActions } from '../rowActions';
import { statusOf } from '../status';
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

const decision = (first: ReturnType<typeof signing>) => renderHook((record: ReturnType<typeof signing>) => useCertificateDecision({ plugin: 'kubernetes', name: 'csr-1', panel: undefined, settings: undefined, record, route: { page: 'certificatesigningrequest', connection: record.route.connection, params: {} }, namespace: undefined, scope: '' }), { initialProps: first });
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

    act(() => { page.result.current.commands!.secondary![1]!.onSelect(); });

    expect(run.mock.calls.map(([asked]) => asked.request)).toMatchObject([{ action: 'kubernetes.certificate-request-deny.v1', input: runtime.jsonToValue({ resourceVersion: '7' }) }]);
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

  it('asks one question of a request at a time: a second press, of either button, queues nothing and says so', async () => {
    let answer: (outcome: unknown) => void = () => undefined;
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    const page = decision(signing('twice'));
    await settle();

    await act(async () => {
      page.result.current.commands!.secondary![0]!.onSelect();
      page.result.current.commands!.secondary![1]!.onSelect();
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(page.result.current.operation).toMatchObject({ state: 'failed', title: 'Deny', text: 'Omniview is already asking about this request. Answer that question first.' });

    await act(async () => { answer({ status: 'denied' }); });
    await act(async () => { page.result.current.commands!.secondary![1]!.onSelect(); });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('leaves a failure that the host says in its notice to that notice', async () => {
    run.mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'Certificate request changed' } as never);
    const page = decision(signing('noticed'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toBeUndefined();
  });

  it('says a decision that got no answer, on the page and after a press in the row menu', async () => {
    run.mockResolvedValue({ status: 'error', code: 'TIMEOUT', message: 'The operation exceeded its deadline.' } as never);
    const page = decision(signing('silent'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toMatchObject({ state: 'unknown', title: 'Approve', text: 'No answer: The operation exceeded its deadline' });
    page.rerender(signing('silent', condition('Approved')));
    expect(page.result.current.operation).toBeUndefined();

    const waiting = signing('silent-row');
    const { model, list, type } = certificateSigningRequestDefinition;
    const row = model.row(waiting);
    function List() {
      const { layer } = useRowActions(type, { plugin: 'kubernetes', connection: waiting.route.connection, scope: '', panel: undefined, settings: undefined, current: () => ({ record: waiting }) });
      return <>{layer}</>;
    }
    render(<List />);
    const deny = list.rowMenu!(row).find((item) => 'label' in item && item.label === 'Deny')!;
    await act(async () => { (deny as { onSelect: () => void }).onSelect(); });
    expect(screen.getByText('No answer: The operation exceeded its deadline')).toBeTruthy();
  });

  it('does not say "Not approved" of an answer that was cut, and says nothing more once the request shows its decision', async () => {
    run.mockResolvedValue({ status: 'error', code: 'UNAVAILABLE', message: 'It is not known whether this was done. Check before you try again.' } as never);
    const page = decision(signing('cut'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toMatchObject({ state: 'unknown', title: 'Approve', text: 'May have been approved' });

    page.rerender(signing('cut', condition('Approved')));
    expect(page.result.current.operation).toBeUndefined();
  });

  it('shows an approved request that has no certificate yet as a fact, with no spinner', () => {
    expect(statusOf('Approved')?.role).toBe('info');
  });
});
